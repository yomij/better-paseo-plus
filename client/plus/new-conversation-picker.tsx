import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View, useWindowDimensions, type TextInput as NativeTextInput, type ViewStyle } from "react-native";
import type { PaseoProject } from "@getpaseo/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { floatEdge } from "../ui/edge";
import { MENU, MENU_EDGE, menuChrome, menuWidth } from "../ui/menu/menu-model";
import { DROPDOWN_REVEAL } from "../ui/tokens/motion";
import { useReducedMotion } from "../ui/use-reduced-motion";
import { BrandMark, ProjectIcon, taskTokens } from "../tasks/cards";
import { tipProps } from "../tasks/cards/card-hints";
import { SpinnerRing } from "../tasks/cards/status-icon";
import type { WorkspaceOption } from "../tasks/data";
import { cardApi } from "../tasks/data/route-owner";
import type { TaskCard } from "../tasks/model";
import { HOST_FONT as F, TASK_MONO, TaskText as Text, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import { LANES } from "../tasks/board/navigation";
import { useRequestProjectIcons } from "../tasks/board/project-icons";
import type { BoardController } from "../tasks/board/use-board";
import {
  buildPickerData,
  buildWorkspaceSource,
  collectLocalActivity,
  loadReadyProviders,
  nextRequestKey,
  pickDefaultProvider,
  readSavedSelection,
  resolveAgentConfig,
  writeSavedSelection,
  type CreatableProject,
  type CreationAttempt,
  type PickerRow,
  type ReadyProvider,
  type SavedNewConversationSelection,
} from "./new-conversation-logic";
import { NEW_CONVERSATION_SHORTCUT_HINT } from "./new-conversation-shortcut";
import { NewWorkspaceForm } from "./new-workspace-form";

export type PickerAnchor = "toolbar" | "lane" | "shortcut";

export interface NewConversationPickerProps {
  board: BoardController;
  theme: PluginTheme;
  anchor: PickerAnchor;
  topOffset: number;
  selected?: TaskCard;
  onClose(): void;
  onCreated(agentId: string): void;
}

const entranceStyle = StyleSheet.create({
  panel: {
    animationKeyframes: [{
      from: { opacity: DROPDOWN_REVEAL.opacity, transform: `translateY(-${DROPDOWN_REVEAL.shift}px) scale(${DROPDOWN_REVEAL.scale})` },
      to: { opacity: 1, transform: "translateY(0px) scale(1)" },
    }],
    animationDuration: `${DROPDOWN_REVEAL.ms}ms`,
    animationTimingFunction: DROPDOWN_REVEAL.cssEase,
    animationFillMode: "both",
  } as ViewStyle,
}).panel;

const NOOP_ICON_REQUEST = () => {};

/**
 * 极简「新建对话」悬浮入口：
 * - 默认只展示本机工作区（按最近使用排前）+ 实时搜索，单击或回车立即用上次/默认 Agent 创建并在侧栏开聊；
 * - 底部保留轻量的「+ 新建工作区」和可选 Agent 切换芯片，不打扰主流程。
 */
export function NewConversationPicker({ board, theme, anchor, topOffset, selected, onClose, onCreated }: NewConversationPickerProps) {
  const zh = board.language === "zh";
  const colors = theme.colors;
  const chrome = menuChrome(theme);
  const tokens = taskTokens(theme);
  const scale = useTasksFontScale();
  const window = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  // 多主机看板的工作区和创建均绑定当前安装主机。
  const api = cardApi(board.paseo, undefined);

  const [mode, setMode] = useState<"pick" | "new-workspace">("pick");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [catalog, setCatalog] = useState<PaseoProject[] | null>(null);
  const [readyProviders, setReadyProviders] = useState<ReadyProvider[]>([]);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [providerOverride, setProviderOverride] = useState<string | undefined>(undefined);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [saved, setSaved] = useState<SavedNewConversationSelection | null>(null);
  const [createdWorkspace, setCreatedWorkspace] = useState<WorkspaceOption | null>(null);
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [error, setError] = useState("");

  // 新建工作区子视图状态（按需切换，默认不打扰主列表）。
  const [newProjectId, setNewProjectId] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [worktree, setWorktree] = useState(false);

  const searchRef = useRef<NativeTextInput>(null);
  const submitting = useRef(false);
  const workspaceAttempt = useRef<CreationAttempt | null>(null);
  const agentAttempt = useRef<CreationAttempt | null>(null);
  const mounted = useRef(true);
  const readyLoadRef = useRef<Promise<{ ready: ReadyProvider[]; saved: SavedNewConversationSelection | null }> | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // 打开瞬间并行预热项目目录与可用 Agent，不阻塞工作区列表的首帧渲染。
  useEffect(() => {
    let cancelled = false;
    void api.projects.list().then(({ projects }) => {
      if (!cancelled) setCatalog(projects);
    }).catch(() => {
      // 目录读取失败时仍可直接使用已有本机工作区。
    });

    const load = Promise.all([
      loadReadyProviders(api).catch(() => [] as ReadyProvider[]),
      readSavedSelection(board.hostId),
    ]).then(([ready, stored]) => ({ ready, saved: stored }));
    readyLoadRef.current = load;

    void load.then(({ ready, saved: stored }) => {
      if (cancelled) return;
      setReadyProviders(ready);
      setSaved(stored);
      setProvidersLoading(false);
    });

    return () => { cancelled = true; };
  }, [api, board.hostId]);

  const localWorkspaces = useMemo(() => {
    const list = board.tasks.workspaces.filter((item) => !item.foreign);
    // 工作区订阅可能晚于创建响应，创建对话失败重试时保留刚建好的工作区。
    if (createdWorkspace && !list.some((item) => item.id === createdWorkspace.id)) {
      return [...list, createdWorkspace];
    }
    return list;
  }, [board.tasks.workspaces, createdWorkspace]);

  const activity = useMemo(() => collectLocalActivity(board.tasks.lanes), [board.tasks.lanes]);

  const currentWorkspaceId = useMemo(() => {
    const filtered = board.params.workspaceIds.length === 1 ? board.params.workspaceIds[0] : undefined;
    const candidate = selected?.location.workspaceId ?? filtered;
    return candidate && localWorkspaces.some((item) => item.id === candidate) ? candidate : undefined;
  }, [selected, board.params.workspaceIds, localWorkspaces]);

  const lastWorkspaceId = useMemo(() => {
    const id = saved?.workspaceId;
    return id && id !== currentWorkspaceId && localWorkspaces.some((item) => item.id === id) ? id : undefined;
  }, [saved?.workspaceId, currentWorkspaceId, localWorkspaces]);

  const picker = useMemo(() => buildPickerData({
    workspaces: localWorkspaces,
    catalog,
    workspaceLatestAt: activity.workspaceLatestAt,
    currentWorkspaceId,
    lastWorkspaceId,
    query,
  }), [localWorkspaces, catalog, activity.workspaceLatestAt, currentWorkspaceId, lastWorkspaceId, query]);

  const missingIcons = useMemo(
    () => (typeof board.tasks.requestProjectIcon === "function"
      ? [...new Set(picker.groups.flatMap((group) => (group.projectId && group.projectIcon === null ? [group.projectId] : [])))]
      : []),
    [picker.groups, board.tasks.requestProjectIcon],
  );
  useRequestProjectIcons(missingIcons, board.tasks.requestProjectIcon ?? NOOP_ICON_REQUEST);

  const filterProvider = board.params.providers.length === 1 ? board.params.providers[0] : undefined;
  const activeProvider = useMemo(() => pickDefaultProvider({
    ready: readyProviders,
    override: providerOverride,
    saved,
    selectedCard: selected,
    filterProvider,
    hostLatestCard: activity.hostLatestCard,
  }), [readyProviders, providerOverride, saved, selected, filterProvider, activity.hostLatestCard]);

  const activeProviderEntry = readyProviders.find((item) => item.provider === activeProvider);

  // 搜索或列表变化后保持高亮行始终有效，默认选中最靠前的一项以便直接回车开聊。
  useEffect(() => {
    setActiveIndex((current) => (picker.flatRows.length === 0 ? -1 : Math.min(Math.max(0, current), picker.flatRows.length - 1)));
  }, [picker.flatRows.length]);

  const changeQuery = useCallback((text: string) => {
    setQuery(text);
    setActiveIndex(0);
    setError("");
  }, []);

  const tryClose = useCallback(() => {
    if (!submitting.current) onClose();
  }, [onClose]);

  const openNewWorkspaceMode = useCallback((projectId?: string) => {
    const targetId = projectId
      ?? picker.creatableProjects.find((item) => item.projectId === newProjectId)?.projectId
      ?? picker.creatableProjects[0]?.projectId
      ?? "";
    setNewProjectId(targetId);
    setWorkspaceName("");
    setWorktree(false);
    setError("");
    setProviderMenuOpen(false);
    setMode("new-workspace");
  }, [picker.creatableProjects, newProjectId]);

  /** 解析当前主机默认/上次 Agent 配置并在目标工作区中创建对话（不预发首条消息）。 */
  const createAgentInWorkspace = useCallback(async (workspaceId: string) => {
    let ready = readyProviders;
    let stored = saved;
    if (providersLoading && readyLoadRef.current) {
      const loaded = await readyLoadRef.current;
      ready = loaded.ready;
      stored = loaded.saved;
    }
    if (!ready.length) {
      ready = await loadReadyProviders(api);
    }
    if (!ready.length) {
      throw new Error(zh ? "当前主机没有可用的 Agent 服务" : "No available providers on this host");
    }
    const chosenProvider = pickDefaultProvider({
      ready,
      override: providerOverride,
      saved: stored,
      selectedCard: selected,
      filterProvider,
      hostLatestCard: activity.hostLatestCard,
    });
    const readyEntry = ready.find((item) => item.provider === chosenProvider);
    const resolved = await resolveAgentConfig({
      api,
      provider: chosenProvider,
      readyEntry,
      workspaceCard: activity.workspaceLatestCard.get(workspaceId),
      selectedCard: selected,
      providerCard: activity.providerLatestCard.get(chosenProvider),
      saved: stored,
      zh,
    });
    const config = {
      provider: `${resolved.provider}/${resolved.model}`,
      ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : null),
    };
    // 首条消息交给右侧栏的原生 AgentChat 输入，完整保留附件、图片粘贴与模型切换。
    const agent = await api.workspaces.ref(workspaceId).agents.create({
      config,
      idempotencyKey: nextRequestKey(agentAttempt, [workspaceId, config]),
    });
    agentAttempt.current = null;
    await writeSavedSelection(board.hostId, {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.thinkingOptionId ? { thinking: resolved.thinkingOptionId } : null),
      workspaceId,
    });
    return agent.id;
  }, [api, board.hostId, readyProviders, saved, providersLoading, providerOverride, selected, filterProvider, activity, zh]);

  /** 在指定本机工作区中直接用默认/上次 Agent 创建新对话并打开侧栏聊天。 */
  const startInWorkspace = useCallback(async (workspaceId: string, rowKey: string) => {
    if (submitting.current) return;
    submitting.current = true;
    setCreatingKey(rowKey);
    setError("");
    try {
      const agentId = await createAgentInWorkspace(workspaceId);
      if (mounted.current) onCreated(agentId);
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
        setCreatingKey(null);
      }
      submitting.current = false;
    }
  }, [createAgentInWorkspace, onCreated]);

  const selectedCreatableProject: CreatableProject | undefined = useMemo(
    () => picker.creatableProjects.find((item) => item.projectId === newProjectId) ?? picker.creatableProjects[0],
    [picker.creatableProjects, newProjectId],
  );

  /** 先在所选项目建工作区，再自动创建默认对话并在侧栏打开。 */
  const submitNewWorkspace = useCallback(async () => {
    const title = workspaceName.trim();
    if (submitting.current || !selectedCreatableProject || !title) return;
    submitting.current = true;
    setCreatingKey("new-workspace");
    setError("");
    try {
      let targetId = createdWorkspace?.projectId === selectedCreatableProject.projectId && createdWorkspace.name === title
        ? createdWorkspace.id
        : "";
      if (!targetId) {
        const source = buildWorkspaceSource(selectedCreatableProject, worktree);
        const created = await api.workspaces.create({
          source,
          title,
          idempotencyKey: nextRequestKey(workspaceAttempt, [source, title]),
        });
        workspaceAttempt.current = null;
        targetId = created.id;
        if (mounted.current) {
          setCreatedWorkspace({
            id: created.id,
            name: title,
            projectId: selectedCreatableProject.projectId,
            projectName: selectedCreatableProject.projectName,
            projectKey: selectedCreatableProject.projectKey,
            projectIcon: selectedCreatableProject.projectIcon,
            projectPath: selectedCreatableProject.projectPath,
          });
        }
      }
      const agentId = await createAgentInWorkspace(targetId);
      if (mounted.current) onCreated(agentId);
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
        setCreatingKey(null);
      }
      submitting.current = false;
    }
  }, [api, workspaceName, selectedCreatableProject, worktree, createdWorkspace, createAgentInWorkspace, onCreated]);

  const activateRow = useCallback((row: PickerRow) => {
    if (row.kind === "workspace") {
      void startInWorkspace(row.workspaceId, row.key);
    } else {
      openNewWorkspaceMode(row.projectId);
    }
  }, [startInWorkspace, openNewWorkspaceMode]);

  const latestKeyState = useRef({ mode, flatRows: picker.flatRows, activeIndex, query, providerMenuOpen, activateRow, tryClose, submitNewWorkspace });
  latestKeyState.current = { mode, flatRows: picker.flatRows, activeIndex, query, providerMenuOpen, activateRow, tryClose, submitNewWorkspace };

  // 键盘全流程操控：↑/↓ 选工作区，Enter 直接开聊，Esc 逐级返回并关闭。
  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const now = latestKeyState.current;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (submitting.current) return;
        if (now.mode === "new-workspace") {
          setMode("pick");
          setError("");
          return;
        }
        if (now.providerMenuOpen) {
          setProviderMenuOpen(false);
          return;
        }
        if (now.query) {
          changeQuery("");
          searchRef.current?.focus();
          return;
        }
        now.tryClose();
        return;
      }
      if (now.mode !== "pick") return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (now.flatRows.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((current) => {
          const base = current < 0 ? 0 : current;
          return (base + delta + now.flatRows.length) % now.flatRows.length;
        });
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        const target = event.target as HTMLElement | null;
        // Tab 聚焦到底部按钮时保留按钮本身的回车点击，不被工作区行抢占。
        if (target?.getAttribute?.("role") === "button" && !target.closest?.('[data-testid="new-conversation-search"]')) return;
        const row = now.flatRows[now.activeIndex];
        if (!row) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) now.activateRow(row);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [changeQuery]);

  const panelWidth = menuWidth(320, scale, Math.max(240, window.width - MENU_EDGE * 2));
  const rowHeight = taskControlHeight(32, scale);
  const sectionHeaderHeight = taskControlHeight(24, scale);
  const busy = creatingKey !== null;

  const anchorBoxStyle: ViewStyle = anchor === "shortcut"
    ? { position: "absolute", top: topOffset, left: MENU_EDGE, right: MENU_EDGE, alignItems: "center" }
    : anchor === "lane"
      ? { position: "absolute", top: topOffset, left: LANES.edge }
      : { position: "absolute", top: topOffset, right: LANES.edge };

  const panelOrigin = anchor === "shortcut" ? "center top" : anchor === "lane" ? "left top" : "right top";
  const entrance = Platform.OS === "web" && !reducedMotion
    ? [entranceStyle, { transformOrigin: panelOrigin } as ViewStyle]
    : null;

  let flatIndex = -1;

  return (
    <View testID="new-conversation-overlay" pointerEvents="box-none" style={[StyleSheet.absoluteFill, { zIndex: 40 }]}>
      <Pressable
        testID="new-conversation-backdrop"
        accessibilityLabel={zh ? "关闭新建对话菜单" : "Close new conversation menu"}
        onPress={tryClose}
        style={StyleSheet.absoluteFill}
      />
      <View pointerEvents="box-none" style={anchorBoxStyle}>
        <View
          testID="new-conversation-picker"
          style={[
            {
              width: panelWidth,
              borderRadius: MENU.radius,
              backgroundColor: chrome.background,
              ...floatEdge(chrome.edge, chrome.shadow),
              elevation: 8,
              overflow: "hidden",
            },
            entrance,
          ]}
        >
          {mode === "pick" ? (
            <>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: taskControlHeight(38, scale), paddingHorizontal: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chrome.border }}>
                <Icon name="Search" size={14} color={colors.foregroundMuted} />
                <TextInput
                  ref={searchRef}
                  testID="new-conversation-search"
                  value={query}
                  onChangeText={changeQuery}
                  editable={!busy}
                  autoFocus={Platform.OS === "web"}
                  autoCorrect={false}
                  autoCapitalize="none"
                  placeholder={zh ? "选择工作区，回车开聊…" : "Pick a workspace, Enter to chat…"}
                  placeholderTextColor={colors.foregroundMuted}
                  accessibilityLabel={zh ? "搜索工作区" : "Search workspaces"}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: 0,
                    fontSize: Math.round(F.base * scale),
                    color: colors.foreground,
                    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
                  }}
                />
                {query ? (
                  <Pressable
                    testID="new-conversation-search-clear"
                    accessibilityRole="button"
                    accessibilityLabel={zh ? "清空搜索" : "Clear search"}
                    hitSlop={6}
                    onPress={() => { changeQuery(""); searchRef.current?.focus(); }}
                  >
                    <Icon name="X" size={13} color={colors.foregroundMuted} />
                  </Pressable>
                ) : Platform.OS === "web" ? (
                  <View style={{ paddingHorizontal: 4, paddingVertical: 1, borderRadius: 4, borderWidth: StyleSheet.hairlineWidth, borderColor: chrome.border }}>
                    <Text style={{ fontFamily: TASK_MONO, fontSize: F.sm - 1, color: colors.foregroundMuted }}>{NEW_CONVERSATION_SHORTCUT_HINT}</Text>
                  </View>
                ) : null}
              </View>

              <ScrollView
                style={{ maxHeight: 300 }}
                contentContainerStyle={{ paddingVertical: MENU.padV }}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                {picker.groups.map((group, groupIndex) => (
                  <View key={group.key}>
                    {groupIndex > 0 ? <View style={{ height: StyleSheet.hairlineWidth, marginVertical: MENU.separatorGap, backgroundColor: chrome.border }} /> : null}
                    <View style={{ height: sectionHeaderHeight, flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: MENU.inset + 8, paddingRight: MENU.inset + 4 }}>
                      {group.projectId ? <ProjectIcon location={group} size={13} hostId={board.hostId} /> : <Icon name="Folder" size={13} color={colors.foregroundMuted} />}
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: F.sm, fontWeight: "500", color: colors.foregroundMuted }}>
                        {group.projectName}
                      </Text>
                      {group.projectId && group.projectPath ? (
                        <Pressable
                          testID={`new-chat-add-ws-${group.projectId}`}
                          accessibilityRole="button"
                          accessibilityLabel={zh ? `在 ${group.projectName} 新建工作区` : `New workspace in ${group.projectName}`}
                          {...tipProps(zh ? `在 ${group.projectName} 新建工作区` : `New workspace in ${group.projectName}`)}
                          disabled={busy}
                          onPress={() => openNewWorkspaceMode(group.projectId!)}
                          style={{ width: 22, height: 22, borderRadius: 4, alignItems: "center", justifyContent: "center", opacity: busy ? 0.4 : 0.75 }}
                        >
                          <Icon name="Plus" size={12} color={colors.foregroundMuted} />
                        </Pressable>
                      ) : null}
                    </View>
                    {group.items.map((item) => {
                      const rowIndex = ++flatIndex;
                      const active = rowIndex === activeIndex;
                      const creatingThis = creatingKey === item.key;
                      return (
                        <Pressable
                          key={item.key}
                          testID={`new-chat-ws-${item.workspaceId}`}
                          accessibilityRole="menuitem"
                          accessibilityLabel={`${item.projectName} / ${item.name}`}
                          disabled={busy}
                          onHoverIn={() => setActiveIndex(rowIndex)}
                          onPress={() => activateRow(item)}
                          style={{
                            height: rowHeight,
                            marginHorizontal: MENU.inset,
                            paddingHorizontal: 8,
                            borderRadius: MENU.rowRadius,
                            flexDirection: "row",
                            alignItems: "center",
                            gap: MENU.gap,
                            backgroundColor: active || creatingThis ? chrome.hover : "transparent",
                            opacity: busy && !creatingThis ? 0.45 : 1,
                          }}
                        >
                          {creatingThis ? (
                            <SpinnerRing size={13} color={colors.accent} />
                          ) : (
                            <Icon name="FolderGit2" size={13} color={active ? colors.foreground : colors.foregroundMuted} />
                          )}
                          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: MENU.fontSize, color: colors.foreground }}>
                            {item.name}
                          </Text>
                          {creatingThis ? (
                            <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{zh ? "创建中…" : "Creating…"}</Text>
                          ) : (
                            <>
                              {item.badge ? (
                                <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
                                  <Text style={{ fontSize: F.sm - 1, color: colors.foregroundMuted }}>
                                    {item.badge === "current" ? (zh ? "当前" : "Current") : (zh ? "上次" : "Recent")}
                                  </Text>
                                </View>
                              ) : null}
                              {active && Platform.OS === "web" ? (
                                <Text style={{ fontSize: F.sm, color: chrome.subtle }}>↵</Text>
                              ) : null}
                            </>
                          )}
                        </Pressable>
                      );
                    })}
                  </View>
                ))}

                {picker.emptyProjects.length > 0 ? (
                  <View>
                    {picker.groups.length > 0 ? <View style={{ height: StyleSheet.hairlineWidth, marginVertical: MENU.separatorGap, backgroundColor: chrome.border }} /> : null}
                    <View style={{ height: sectionHeaderHeight, flexDirection: "row", alignItems: "center", paddingHorizontal: MENU.inset + 8 }}>
                      <Text numberOfLines={1} style={{ fontSize: F.sm, fontWeight: "500", color: colors.foregroundMuted }}>
                        {zh ? "新建工作区并开始" : "Start in a new workspace"}
                      </Text>
                    </View>
                    {picker.emptyProjects.map((item) => {
                      const rowIndex = ++flatIndex;
                      const active = rowIndex === activeIndex;
                      return (
                        <Pressable
                          key={item.key}
                          testID={`new-chat-prj-${item.projectId}`}
                          accessibilityRole="menuitem"
                          accessibilityLabel={item.projectName}
                          disabled={busy}
                          onHoverIn={() => setActiveIndex(rowIndex)}
                          onPress={() => activateRow(item)}
                          style={{
                            height: rowHeight,
                            marginHorizontal: MENU.inset,
                            paddingHorizontal: 8,
                            borderRadius: MENU.rowRadius,
                            flexDirection: "row",
                            alignItems: "center",
                            gap: MENU.gap,
                            backgroundColor: active ? chrome.hover : "transparent",
                            opacity: busy ? 0.45 : 1,
                          }}
                        >
                          <Icon name="FolderPlus" size={13} color={active ? colors.foreground : colors.foregroundMuted} />
                          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: MENU.fontSize, color: colors.foreground }}>
                            {item.projectName}
                          </Text>
                          <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
                            {zh ? "+ 工作区" : "+ Workspace"}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {picker.flatRows.length === 0 ? (
                  <View style={{ paddingHorizontal: 14, paddingVertical: 18, alignItems: "center" }}>
                    <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
                      {query.trim()
                        ? (zh ? "没有匹配的工作区" : "No matching workspaces")
                        : (zh ? "请先在当前主机添加项目或工作区" : "Add a project or workspace on this host first")}
                    </Text>
                  </View>
                ) : null}
              </ScrollView>

              {providerMenuOpen && readyProviders.length > 1 ? (
                <View
                  testID="new-conversation-provider-list"
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 10, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: chrome.border, backgroundColor: colors.surface1 }}
                >
                  {readyProviders.map((item) => {
                    const chosen = item.provider === activeProvider;
                    return (
                      <Pressable
                        key={item.provider}
                        testID={`new-chat-provider-${item.provider}`}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: chosen }}
                        onPress={() => {
                          setProviderOverride(item.provider);
                          setProviderMenuOpen(false);
                          setError("");
                        }}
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
                        <BrandMark provider={item.provider} hostId={board.hostId} size={13} tokens={tokens} />
                        <Text style={{ fontSize: F.sm, color: colors.foreground, fontWeight: chosen ? "600" : "400" }}>{item.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {error ? (
                <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: chrome.border }}>
                  <Text accessibilityRole="alert" style={{ fontSize: F.sm, color: tokens.danger }}>{error}</Text>
                </View>
              ) : null}

              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 8, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: chrome.border }}>
                {picker.creatableProjects.length > 0 ? (
                  <Pressable
                    testID="new-conversation-new-workspace"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => openNewWorkspaceMode()}
                    style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6, paddingVertical: 4, borderRadius: 5, opacity: busy ? 0.45 : 1 }}
                  >
                    <Icon name="FolderPlus" size={13} color={colors.foregroundMuted} />
                    <Text style={{ fontSize: F.sm, color: colors.foregroundMuted, fontWeight: "500" }}>
                      {zh ? "新建工作区" : "New workspace"}
                    </Text>
                  </Pressable>
                ) : <View />}

                {providersLoading ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 6 }}>
                    <SpinnerRing size={11} color={colors.foregroundMuted} />
                    <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>{zh ? "加载中…" : "Loading…"}</Text>
                  </View>
                ) : activeProviderEntry ? (
                  <Pressable
                    testID="new-conversation-provider-toggle"
                    accessibilityRole="button"
                    disabled={busy || readyProviders.length <= 1}
                    {...tipProps(readyProviders.length > 1
                      ? (zh ? "默认使用此 Agent，点击可切换；模型在聊天输入框里随时切" : "Default Agent (click to switch); change models in the chat composer")
                      : (zh ? "模型可在聊天输入框里随时切换" : "Change models anytime in the chat composer"))}
                    onPress={() => setProviderMenuOpen((open) => !open)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 7,
                      paddingVertical: 3,
                      borderRadius: 5,
                      backgroundColor: providerMenuOpen ? colors.surface2 : "transparent",
                    }}
                  >
                    <BrandMark provider={activeProviderEntry.provider} hostId={board.hostId} size={13} tokens={tokens} />
                    <Text numberOfLines={1} style={{ fontSize: F.sm, color: colors.foregroundMuted, maxWidth: 110 }}>
                      {activeProviderEntry.label}
                    </Text>
                    {readyProviders.length > 1 ? <Icon name="ChevronDown" size={11} color={colors.foregroundMuted} /> : null}
                  </Pressable>
                ) : null}
              </View>
            </>
          ) : (
            <NewWorkspaceForm
              hostId={board.hostId}
              zh={zh}
              theme={theme}
              chrome={chrome}
              tokens={tokens}
              projects={picker.creatableProjects}
              selectedProject={selectedCreatableProject}
              workspaceName={workspaceName}
              worktree={worktree}
              busy={busy}
              error={error}
              onSelectProject={(projectId) => { setNewProjectId(projectId); setWorktree(false); }}
              onChangeName={(value) => { setWorkspaceName(value); setError(""); }}
              onToggleWorktree={() => setWorktree((current) => !current)}
              onBack={() => { setMode("pick"); setError(""); }}
              onSubmit={() => { void submitNewWorkspace(); }}
            />
          )}
        </View>
      </View>
    </View>
  );
}
