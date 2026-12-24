import React, { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, StyleSheet, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { ComposerImageAttachment } from "./composer-images";
import { floatEdge } from "../ui/edge";
import { MENU, type MenuChrome } from "../ui/menu/menu-model";
import { BrandMark, ProjectIcon, StatusIcon, type TaskTokens } from "../tasks/cards";
import { tipProps } from "../tasks/cards/card-hints";
import { SpinnerRing } from "../tasks/cards/status-icon";
import { LANE_STATUS } from "../tasks/model";
import { HOST_FONT as F, TaskText as Text, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import { matchesSearch, searchWords } from "../tasks/board/search";
import {
  NEW_DIR_WORKSPACE,
  NEW_WORKTREE_WORKSPACE,
  filterContinuableConversations,
  type LocalProjectEntry,
  type ProviderModeOption,
  type ReadyProvider,
  type ReadyProviderModel,
  type RecentConversationEntry,
} from "./new-conversation-logic";
import { shouldDismissPopoverOnFocus, shouldDismissPopoverOnPointer } from "./workspace-labels-logic";

export type ComposerMenu = "project" | "workspace" | "labels" | "model" | "thinking" | "mode" | "continue";

/** 由 Quick Composer 提供的关闭当前弹层回调，供所有 BannerPill 在失焦或点击外部时自动收起。 */
export const BannerDismissContext = createContext<(() => void) | null>(null);

/** 胶囊按钮及其锚定弹层：弹层直接挂在胶囊容器下，始终精准对齐对应按钮。 */
export function BannerPill({ testID, leading, label, active, disabled, tip, onPress, colors, popover }: {
  testID: string;
  leading?: React.ReactNode;
  label: string;
  active?: boolean;
  disabled?: boolean;
  tip?: string;
  onPress(): void;
  colors: PluginTheme["colors"];
  popover?: React.ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const anchorRef = useRef<View>(null);
  const dismiss = useContext(BannerDismissContext);

  useEffect(() => {
    if (!active || !dismiss || Platform.OS !== "web" || typeof document === "undefined") return;
    const onPointerDown = (event: PointerEvent) => {
      const anchor = anchorRef.current as unknown as { contains(node: unknown): boolean } | null;
      if (shouldDismissPopoverOnPointer(anchor, event.target)) dismiss();
    };
    const onFocusIn = (event: FocusEvent) => {
      const anchor = anchorRef.current as unknown as { contains(node: unknown): boolean } | null;
      if (shouldDismissPopoverOnFocus(anchor, event.target)) dismiss();
    };
    const onWindowBlur = () => dismiss();
    const win = typeof window !== "undefined" ? window : null;
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    win?.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      win?.removeEventListener("blur", onWindowBlur);
    };
  }, [active, dismiss]);

  return (
    <View ref={anchorRef} collapsable={false} testID={`${testID}-anchor`} style={{ position: "relative", zIndex: active ? 50 : 1 }}>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityState={{ expanded: active, disabled }}
        disabled={disabled}
        {...tipProps(active ? undefined : tip)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={onPress}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          height: 26,
          paddingHorizontal: 8,
          borderRadius: 6,
          backgroundColor: active || hovered ? colors.surface2 : "transparent",
          opacity: disabled ? 0.5 : 1,
          maxWidth: 210,
          ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
        }}
      >
        {leading}
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: F.sm, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "500" : "400" }}>
          {label}
        </Text>
        <Icon name="ChevronDown" size={11} color={colors.foregroundMuted} />
      </Pressable>
      {popover}
    </View>
  );
}

interface PopoverFrameProps {
  chrome: MenuChrome;
  width: number;
  align?: "left" | "right";
  testID: string;
  children: React.ReactNode;
}

function PopoverFrame({ chrome, width, align = "left", testID, children }: PopoverFrameProps) {
  const frameRef = useRef<View>(null);
  const [shiftX, setShiftX] = useState(0);

  // 紧贴触发胶囊正下方展开；若靠近窗口左右边缘，自动微调水平偏移避免裁切。
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const node = frameRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.getBoundingClientRect !== "function") return;
    const rect = node.getBoundingClientRect();
    const pad = 12;
    let delta = 0;
    if (rect.right > window.innerWidth - pad) delta = window.innerWidth - pad - rect.right;
    if (rect.left + delta < pad) delta += pad - (rect.left + delta);
    if (delta !== 0) setShiftX(Math.round(delta));
  }, [width, align]);

  const boxStyle: ViewStyle = {
    position: "absolute",
    top: 32,
    ...(align === "right" ? { right: 0 } : { left: 0 }),
    width,
    zIndex: 60,
    ...(shiftX ? { transform: [{ translateX: shiftX }] } : null),
    borderRadius: MENU.radius,
    backgroundColor: chrome.background,
    ...floatEdge(chrome.edge, chrome.shadow),
    elevation: 12,
    overflow: "hidden",
  };
  return <View ref={frameRef} collapsable={false} testID={testID} style={boxStyle}>{children}</View>;
}

function PopoverSearch({ value, onChange, placeholder, colors, chrome, testID }: {
  value: string;
  onChange(value: string): void;
  placeholder: string;
  colors: PluginTheme["colors"];
  chrome: MenuChrome;
  testID: string;
}) {
  const scale = useTasksFontScale();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, height: taskControlHeight(34, scale), paddingHorizontal: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chrome.border }}>
      <Icon name="Search" size={13} color={colors.foregroundMuted} />
      <TextInput
        testID={testID}
        value={value}
        onChangeText={onChange}
        autoFocus={Platform.OS === "web"}
        autoCorrect={false}
        autoCapitalize="none"
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        accessibilityLabel={placeholder}
        style={{
          flex: 1,
          minWidth: 0,
          padding: 0,
          fontSize: Math.round(F.sm * scale),
          color: colors.foreground,
          ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
        }}
      />
      {value ? (
        <Pressable accessibilityRole="button" hitSlop={6} onPress={() => onChange("")}>
          <Icon name="X" size={12} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

function SelectRow({ testID, label, detail, leading, checked, trailing, onPress, chrome, colors }: {
  testID?: string;
  label: string;
  detail?: string;
  leading?: React.ReactNode;
  checked?: boolean;
  trailing?: React.ReactNode;
  onPress(): void;
  chrome: MenuChrome;
  colors: PluginTheme["colors"];
}) {
  const scale = useTasksFontScale();
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="menuitem"
      accessibilityState={{ checked }}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={{
        minHeight: taskControlHeight(detail ? 42 : 31, scale),
        marginHorizontal: MENU.inset,
        paddingHorizontal: 8,
        paddingVertical: detail ? 5 : 4,
        borderRadius: MENU.rowRadius,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        backgroundColor: hovered ? chrome.hover : "transparent",
      }}
    >
      {leading}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: MENU.fontSize, color: colors.foreground, fontWeight: checked ? "500" : "400" }}>
          {label}
        </Text>
        {detail ? (
          <Text numberOfLines={1} style={{ fontSize: F.sm - 1, color: colors.foregroundMuted }}>
            {detail}
          </Text>
        ) : null}
      </View>
      {trailing}
      {checked ? <Icon name="Check" size={13} color={colors.accent} /> : null}
    </Pressable>
  );
}

export function ProjectPopover({ projects, selectedKey, hostId, zh, theme, chrome, onSelect }: {
  projects: readonly LocalProjectEntry[];
  selectedKey: string;
  hostId: string;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  onSelect(projectKey: string): void;
}) {
  const [query, setQuery] = useState("");
  const words = searchWords(query);
  const items = useMemo(
    () => (words.length ? projects.filter((item) => matchesSearch([item.projectName, item.projectPath ?? undefined], words)) : projects),
    [projects, words],
  );
  return (
    <PopoverFrame chrome={chrome} width={300} testID="popover-project">
      {projects.length > 5 ? (
        <PopoverSearch value={query} onChange={setQuery} placeholder={zh ? "搜索项目…" : "Search projects…"} colors={theme.colors} chrome={chrome} testID="popover-project-search" />
      ) : null}
      <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ paddingVertical: MENU.padV }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {items.map((project) => (
          <SelectRow
            key={project.key}
            testID={`pick-project-${project.key}`}
            label={project.projectName}
            detail={project.workspaces.length ? (zh ? `${project.workspaces.length} 个工作区` : `${project.workspaces.length} workspaces`) : (zh ? "使用项目目录" : "Project directory")}
            leading={project.projectId ? <ProjectIcon location={project} size={14} hostId={hostId} /> : <Icon name="Folder" size={14} color={theme.colors.foregroundMuted} />}
            checked={project.key === selectedKey}
            onPress={() => onSelect(project.key)}
            chrome={chrome}
            colors={theme.colors}
          />
        ))}
        {!items.length ? (
          <Text style={{ padding: 12, fontSize: F.sm, color: theme.colors.foregroundMuted, textAlign: "center" }}>
            {zh ? "没有匹配的项目" : "No matching projects"}
          </Text>
        ) : null}
      </ScrollView>
    </PopoverFrame>
  );
}

export function WorkspacePopover({ project, projects, selectedTarget, newWorkspaceName, zh, theme, chrome, onChangeNewName, onSelectWorkspace, onSelectMode }: {
  project?: LocalProjectEntry;
  projects: readonly LocalProjectEntry[];
  selectedTarget: string;
  newWorkspaceName: string;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  onChangeNewName(name: string): void;
  onSelectWorkspace(projectKey: string, workspaceId: string): void;
  onSelectMode(mode: typeof NEW_DIR_WORKSPACE | typeof NEW_WORKTREE_WORKSPACE): void;
}) {
  const [query, setQuery] = useState("");
  const words = searchWords(query);
  const colors = theme.colors;
  const scale = useTasksFontScale();
  // 有搜索词时支持跨项目快搜所有本机工作区；否则聚焦当前项目的工作区与新建选项。
  const workspaceMatches = useMemo(() => {
    if (words.length) {
      return projects.flatMap((entry) => entry.workspaces
        .filter((ws) => matchesSearch([entry.projectName, ws.name, ws.folder ?? undefined], words))
        .map((ws) => ({ projectKey: entry.key, projectName: entry.projectName, ws })));
    }
    return (project?.workspaces ?? []).map((ws) => ({ projectKey: project!.key, projectName: project!.projectName, ws }));
  }, [project, projects, words]);
  const creatingNew = selectedTarget === NEW_DIR_WORKSPACE || selectedTarget === NEW_WORKTREE_WORKSPACE;
  const totalWorkspaces = projects.reduce((sum, entry) => sum + entry.workspaces.length, 0);

  return (
    <PopoverFrame chrome={chrome} width={310} testID="popover-workspace">
      {totalWorkspaces > 3 ? (
        <PopoverSearch value={query} onChange={setQuery} placeholder={zh ? "搜索工作区…" : "Search workspaces…"} colors={colors} chrome={chrome} testID="popover-workspace-search" />
      ) : null}
      <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ paddingVertical: MENU.padV }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {workspaceMatches.map(({ projectKey, projectName, ws }) => (
          <SelectRow
            key={ws.id}
            testID={`pick-workspace-${ws.id}`}
            label={ws.name}
            detail={words.length ? projectName : undefined}
            leading={<Icon name="FolderGit2" size={13} color={colors.foregroundMuted} />}
            checked={selectedTarget === ws.id}
            onPress={() => onSelectWorkspace(projectKey, ws.id)}
            chrome={chrome}
            colors={colors}
          />
        ))}
        {!words.length && project?.projectId && project.projectPath ? (
          <>
            {workspaceMatches.length > 0 ? <View style={{ height: StyleSheet.hairlineWidth, marginVertical: MENU.separatorGap, backgroundColor: chrome.border }} /> : null}
            <SelectRow
              testID="pick-workspace-new-dir"
              label={zh ? "项目目录（新建工作区）" : "Project directory (new workspace)"}
              leading={<Icon name="FolderPlus" size={13} color={colors.foregroundMuted} />}
              checked={selectedTarget === NEW_DIR_WORKSPACE}
              onPress={() => onSelectMode(NEW_DIR_WORKSPACE)}
              chrome={chrome}
              colors={colors}
            />
            {project.isGit ? (
              <SelectRow
                testID="pick-workspace-new-worktree"
                label={zh ? "新建独立 Git Worktree" : "New Git worktree"}
                leading={<Icon name="GitBranch" size={13} color={colors.foregroundMuted} />}
                checked={selectedTarget === NEW_WORKTREE_WORKSPACE}
                onPress={() => onSelectMode(NEW_WORKTREE_WORKSPACE)}
                chrome={chrome}
                colors={colors}
              />
            ) : null}
            {creatingNew ? (
              <View style={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4 }}>
                <TextInput
                  testID="new-workspace-name"
                  value={newWorkspaceName}
                  onChangeText={onChangeNewName}
                  placeholder={zh ? "工作区名称（可选，留空自动命名）" : "Workspace name (optional)"}
                  placeholderTextColor={colors.foregroundMuted}
                  accessibilityLabel={zh ? "工作区名称" : "Workspace name"}
                  style={{
                    height: taskControlHeight(30, scale),
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: chrome.border,
                    backgroundColor: colors.surface0,
                    color: colors.foreground,
                    fontSize: Math.round(F.sm * scale),
                    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
                  }}
                />
              </View>
            ) : null}
          </>
        ) : null}
        {words.length && !workspaceMatches.length ? (
          <Text style={{ padding: 12, fontSize: F.sm, color: colors.foregroundMuted, textAlign: "center" }}>
            {zh ? "没有匹配的工作区" : "No matching workspaces"}
          </Text>
        ) : null}
      </ScrollView>
    </PopoverFrame>
  );
}

export function ModelPopover({ providers, activeProvider, models, activeModelId, loading, hostId, zh, theme, chrome, tokens, onSelectProvider, onSelectModel }: {
  providers: readonly ReadyProvider[];
  activeProvider: string;
  models: readonly ReadyProviderModel[];
  activeModelId: string;
  loading: boolean;
  hostId: string;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  tokens: TaskTokens;
  onSelectProvider(provider: string): void;
  onSelectModel(modelId: string): void;
}) {
  const colors = theme.colors;
  return (
    <PopoverFrame chrome={chrome} width={310} testID="popover-model">
      {providers.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, padding: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chrome.border, backgroundColor: colors.surface1 }}>
          {providers.map((item) => {
            const chosen = item.provider === activeProvider;
            return (
              <Pressable
                key={item.provider}
                testID={`pick-provider-${item.provider}`}
                accessibilityRole="radio"
                accessibilityState={{ selected: chosen }}
                onPress={() => onSelectProvider(item.provider)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: chosen ? colors.accent : chrome.border,
                  backgroundColor: chosen ? colors.surface2 : chrome.background,
                }}
              >
                <BrandMark provider={item.provider} hostId={hostId} size={13} tokens={tokens} />
                <Text style={{ fontSize: F.sm, color: colors.foreground, fontWeight: chosen ? "600" : "400" }}>{item.label}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      <ScrollView style={{ maxHeight: 240 }} contentContainerStyle={{ paddingVertical: MENU.padV }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {loading ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, padding: 14 }}>
            <SpinnerRing size={13} color={colors.foregroundMuted} />
            <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{zh ? "加载模型…" : "Loading models…"}</Text>
          </View>
        ) : models.length ? (
          models.map((item) => (
            <SelectRow
              key={item.id}
              testID={`pick-model-${item.id}`}
              label={item.label || item.id}
              checked={item.id === activeModelId}
              onPress={() => onSelectModel(item.id)}
              chrome={chrome}
              colors={colors}
            />
          ))
        ) : (
          <Text style={{ padding: 12, fontSize: F.sm, color: colors.foregroundMuted, textAlign: "center" }}>
            {zh ? "该 Agent 暂无可选模型" : "No selectable models"}
          </Text>
        )}
      </ScrollView>
    </PopoverFrame>
  );
}

export function SimpleOptionPopover({ testID, options, value, theme, chrome, onSelect }: {
  testID: string;
  options: readonly ProviderModeOption[];
  value: string;
  theme: PluginTheme;
  chrome: MenuChrome;
  onSelect(value: string): void;
}) {
  return (
    <PopoverFrame chrome={chrome} width={220} testID={testID}>
      <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ paddingVertical: MENU.padV }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {options.map((option) => (
          <SelectRow
            key={option.id || "__default"}
            testID={`${testID}-opt-${option.id || "default"}`}
            label={option.label}
            checked={option.id === value}
            onPress={() => onSelect(option.id)}
            chrome={chrome}
            colors={theme.colors}
          />
        ))}
      </ScrollView>
    </PopoverFrame>
  );
}

/** 悬浮框内待发送图片的紧凑缩略图条，每张支持单点移除。 */
export function ComposerImageStrip({ images, saving, zh, colors, chrome, onRemove }: {
  images: readonly ComposerImageAttachment[];
  saving: boolean;
  zh: boolean;
  colors: PluginTheme["colors"];
  chrome: MenuChrome;
  onRemove(id: string): void;
}) {
  return (
    <ScrollView
      testID="quick-composer-images"
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexDirection: "row", gap: 8, paddingTop: 2 }}
    >
      {images.map((item) => (
        <View key={item.id} testID={`composer-image-${item.id}`} style={{ position: "relative" }}>
          <Image
            source={{ uri: item.previewUri }}
            accessibilityLabel={item.name}
            style={{
              width: 56,
              height: 56,
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: chrome.border,
              backgroundColor: colors.surface1,
            }}
          />
          <Pressable
            testID={`composer-image-remove-${item.id}`}
            accessibilityRole="button"
            accessibilityLabel={zh ? `移除图片 ${item.name}` : `Remove ${item.name}`}
            disabled={saving}
            onPress={() => onRemove(item.id)}
            style={{
              position: "absolute",
              top: -5,
              right: -5,
              width: 18,
              height: 18,
              borderRadius: 9,
              backgroundColor: colors.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: chrome.border,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={11} color={colors.foreground} />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

export function ContinuePopover({ items, selectedId, preferProjectId, zh, theme, chrome, onPick, onOpenDirect }: {
  items: readonly RecentConversationEntry[];
  selectedId?: string;
  preferProjectId?: string | null;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  onPick(item: RecentConversationEntry): void;
  onOpenDirect(item: RecentConversationEntry): void;
}) {
  const [query, setQuery] = useState("");
  const colors = theme.colors;
  const visible = useMemo(
    () => filterContinuableConversations(items, query, preferProjectId).slice(0, 30),
    [items, query, preferProjectId],
  );

  return (
    <PopoverFrame chrome={chrome} width={340} align="right" testID="popover-continue">
      <PopoverSearch
        value={query}
        onChange={setQuery}
        placeholder={zh ? "搜索之前对话，选中后可直接发消息接续…" : "Search recent chats to continue…"}
        colors={colors}
        chrome={chrome}
        testID="popover-continue-search"
      />
      <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ paddingVertical: MENU.padV }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {visible.map((item) => {
          const meta = [item.projectName, item.workspaceName].filter(Boolean).join(" / ");
          return (
            <SelectRow
              key={item.id}
              testID={`continue-chat-${item.id}`}
              label={item.title}
              detail={meta || undefined}
              leading={<StatusIcon kind={LANE_STATUS[item.lane]} size={13} theme={theme} />}
              checked={item.id === selectedId}
              trailing={(
                <Pressable
                  testID={`continue-open-${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={zh ? "直接打开该对话" : "Open conversation"}
                  hitSlop={4}
                  onPress={(event) => {
                    event.stopPropagation?.();
                    onOpenDirect(item);
                  }}
                  style={{ width: 24, height: 24, borderRadius: 5, alignItems: "center", justifyContent: "center" }}
                >
                  <Icon name="ArrowUpRight" size={13} color={colors.foregroundMuted} />
                </Pressable>
              )}
              onPress={() => onPick(item)}
              chrome={chrome}
              colors={colors}
            />
          );
        })}
        {!visible.length ? (
          <Text style={{ padding: 12, fontSize: F.sm, color: colors.foregroundMuted, textAlign: "center" }}>
            {query.trim() ? (zh ? "没有匹配的对话" : "No matching conversations") : (zh ? "暂无可接续的对话" : "No recent conversations")}
          </Text>
        ) : null}
      </ScrollView>
    </PopoverFrame>
  );
}
