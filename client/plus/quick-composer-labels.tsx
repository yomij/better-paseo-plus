import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PaseoApi } from "@getpaseo/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc } from "../debug/use-rpc";
import { floatEdge } from "../ui/edge";
import { MENU, type MenuChrome } from "../ui/menu/menu-model";
import { tasksLabelsRpc } from "../../shared/tasks-rpc";
import {
  WORKSPACE_LABEL_MAX_LENGTH,
  plusWorkspaceLabelSetRpc,
  workspaceLabelKey,
  type WorkspaceLabelColor,
} from "../../shared/plus/workspace-labels-rpc";
import { syncTasksWorkspaceLabels, workspaceLabelsOf } from "../tasks/data";
import { TagMark } from "../tasks/cards/tag-mark";
import type { TaskLabel } from "../tasks/model";
import { HOST_FONT as F, TaskText as Text, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import { BannerPill } from "./quick-composer-popovers";
import { LabelColorPalette } from "./workspace-label-dialog";
import {
  assignedLabelKeySet,
  buildLabelCatalog,
  creatableLabelName,
  diffWorkspaceLabelAssignments,
  filterLabelCatalog,
  makePendingLabel,
  pickDefaultNewLabelColor,
  type LabelCatalogItem,
  type PendingLabelSelection,
} from "./workspace-labels-logic";

/**
 * 管理快速新建对话（Quick Composer）中的标签选择状态：
 * - 选中已有工作区时，自动载入该工作区已有标签，允许增删并在提交时按 diff 同步；
 * - 选择「新建工作区 / 新建 Worktree」时，从空标签开始预选，创建工作区后自动贴上；
 * - 每次切换目标工作区时，重新初始化对应工作区的初始标签状态。
 */
export function useQuickComposerLabels(options: {
  paseo: PaseoApi;
  boardLabels: readonly TaskLabel[];
  /** 当前指向的已有工作区 ID；若处于新建工作区模式则为 null。 */
  existingWorkspaceId: string | null;
}) {
  const { paseo, boardLabels, existingWorkspaceId } = options;
  const listLabelsRpc = useRpc(tasksLabelsRpc);
  const setLabelRpc = useRpc(plusWorkspaceLabelSetRpc);
  const [daemonLabels, setDaemonLabels] = useState<Array<{ name: string; color: string }> | null>(null);
  const [createdDrafts, setCreatedDrafts] = useState<PendingLabelSelection[]>([]);
  const [selected, setSelected] = useState<PendingLabelSelection[]>([]);
  const baselineRef = useRef<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    void listLabelsRpc({}).then((result) => {
      if (!cancelled && result.labels) setDaemonLabels(result.labels);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [listLabelsRpc]);

  const catalog = useMemo(
    () => buildLabelCatalog({ daemonLabels, boardLabels, extraItems: createdDrafts }),
    [daemonLabels, boardLabels, createdDrafts],
  );

  // 目标工作区切换时，同步该工作区已有标签作为基线与初始选中项。
  useEffect(() => {
    if (!existingWorkspaceId) {
      baselineRef.current = [];
      setSelected([]);
      return;
    }
    const existingNames = workspaceLabelsOf(paseo, existingWorkspaceId);
    baselineRef.current = existingNames;
    const byKey = new Map(catalog.map((item) => [workspaceLabelKey(item.name), item]));
    setSelected(
      existingNames.map((name) => {
        const hit = byKey.get(workspaceLabelKey(name));
        return hit
          ? { name: hit.name, color: hit.color, hex: hit.hex }
          : makePendingLabel(name, "violet");
      }),
    );
    // 仅在切换工作区时重置，不覆盖用户手动勾选中的状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingWorkspaceId, paseo]);

  const toggle = useCallback((item: LabelCatalogItem) => {
    const key = workspaceLabelKey(item.name);
    setSelected((current) => {
      const exists = current.some((entry) => workspaceLabelKey(entry.name) === key);
      if (exists) return current.filter((entry) => workspaceLabelKey(entry.name) !== key);
      return [...current, { name: item.name, color: item.color, hex: item.hex }];
    });
  }, []);

  const createAndSelect = useCallback((name: string, color: WorkspaceLabelColor) => {
    const draft = makePendingLabel(name, color);
    const key = workspaceLabelKey(draft.name);
    if (!key) return;
    setCreatedDrafts((current) => (current.some((item) => workspaceLabelKey(item.name) === key) ? current : [...current, draft]));
    setSelected((current) => (current.some((item) => workspaceLabelKey(item.name) === key) ? current : [...current, draft]));
  }, []);

  /** 对话/工作区创建完成后，把选中的标签 diff 同步到目标工作区（失败不阻断对话打开）。 */
  const applyToWorkspace = useCallback(async (workspaceId: string, isNewWorkspace: boolean) => {
    const ops = diffWorkspaceLabelAssignments(isNewWorkspace ? [] : baselineRef.current, selected);
    if (ops.length === 0) return;
    for (const op of ops) {
      try {
        const result = await setLabelRpc({
          workspaceId,
          name: op.name,
          ...(op.color ? { color: op.color } : {}),
          assigned: op.assigned,
        });
        if (result.ok) {
          syncTasksWorkspaceLabels(paseo, {
            kind: "set",
            workspaceId,
            workspaceLabels: result.workspaceLabels,
            label: result.label,
          });
        }
      } catch {
        // 标签写入失败不中断已创建的对话，用户仍可在卡片上重新编辑标签。
      }
    }
  }, [paseo, selected, setLabelRpc]);

  return {
    catalog,
    selected,
    toggle,
    createAndSelect,
    applyToWorkspace,
  };
}

/** 锚定在 Quick Composer 底部 Banner「标签」胶囊下方的多选/新建弹层。 */
export function QuickComposerLabelPopover(props: {
  catalog: readonly LabelCatalogItem[];
  selected: readonly PendingLabelSelection[];
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  onToggle(item: LabelCatalogItem): void;
  onCreateAndSelect(name: string, color: WorkspaceLabelColor): void;
}) {
  const { catalog, selected, zh, theme, chrome, onToggle, onCreateAndSelect } = props;
  const colors = theme.colors;
  const scale = useTasksFontScale();
  const [query, setQuery] = useState("");
  const [newColor, setNewColor] = useState<WorkspaceLabelColor>(() => pickDefaultNewLabelColor(catalog));
  const [touchedColor, setTouchedColor] = useState(false);
  const frameRef = useRef<View>(null);
  const [shiftX, setShiftX] = useState(0);

  useEffect(() => {
    if (!touchedColor) setNewColor(pickDefaultNewLabelColor(catalog));
  }, [catalog, touchedColor]);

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
  }, []);

  const selectedKeys = useMemo(() => assignedLabelKeySet(selected.map((item) => item.name)), [selected]);
  const filtered = useMemo(() => filterLabelCatalog(catalog, query, selectedKeys), [catalog, query, selectedKeys]);
  const creatable = useMemo(() => creatableLabelName(query, catalog), [query, catalog]);

  const handleCreate = () => {
    if (!creatable) return;
    onCreateAndSelect(creatable, newColor);
    setQuery("");
    setTouchedColor(false);
  };

  const boxStyle: ViewStyle = {
    position: "absolute",
    top: 32,
    left: 0,
    width: 280,
    zIndex: 60,
    ...(shiftX ? { transform: [{ translateX: shiftX }] } : null),
    borderRadius: MENU.radius,
    backgroundColor: chrome.background,
    ...floatEdge(chrome.edge, chrome.shadow),
    elevation: 12,
    overflow: "hidden",
  };

  return (
    <View ref={frameRef} collapsable={false} testID="popover-labels" style={boxStyle}>
      <View style={{ padding: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chrome.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, height: 28, borderRadius: 6, backgroundColor: colors.surface1 }}>
          <Icon name="Search" size={12} color={colors.foregroundMuted} />
          <TextInput
            testID="popover-labels-search"
            value={query}
            onChangeText={setQuery}
            autoFocus={Platform.OS === "web"}
            maxLength={WORKSPACE_LABEL_MAX_LENGTH}
            placeholder={zh ? "搜索或输入新标签…" : "Search or create label…"}
            placeholderTextColor={colors.foregroundMuted}
            returnKeyType={creatable ? "done" : "search"}
            onSubmitEditing={handleCreate}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: F.sm,
              color: colors.foreground,
              padding: 0,
              ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
            }}
          />
        </View>
      </View>

      {creatable ? (
        <View style={{ padding: 8, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chrome.border, backgroundColor: colors.surface1 }}>
          <LabelColorPalette
            value={newColor}
            onChange={(color) => { setNewColor(color); setTouchedColor(true); }}
            language={zh ? "zh" : "en"}
            theme={theme}
            size={18}
            testIDPrefix="composer-new-label-color"
          />
          <Pressable
            testID="popover-labels-create"
            accessibilityRole="button"
            onPress={handleCreate}
            style={{
              minHeight: 28,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: colors.accent,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
            }}
          >
            <TagMark size={12} color="#ffffff" hole={colors.accent} />
            <Text numberOfLines={1} style={{ fontSize: F.sm, fontWeight: "600", color: colors.accentForeground }}>
              {zh ? `新建并选中「${creatable}」` : `Create "${creatable}"`}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ paddingVertical: 4 }} keyboardShouldPersistTaps="handled">
        {filtered.length === 0 ? (
          <Text style={{ fontSize: F.sm, color: colors.foregroundMuted, paddingHorizontal: 12, paddingVertical: 10 }}>
            {query.trim()
              ? (zh ? "无匹配标签，可在上方直接新建" : "No match; create it above")
              : (zh ? "输入名称创建第一个标签" : "Type a name to create a label")}
          </Text>
        ) : (
          filtered.map((item) => {
            const key = workspaceLabelKey(item.name);
            const checked = selectedKeys.has(key);
            return (
              <Pressable
                key={key}
                testID={`popover-label-item-${item.name}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked }}
                onPress={() => onToggle(item)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: taskControlHeight(30, scale),
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  backgroundColor: checked ? colors.surface1 : "transparent",
                }}
              >
                <TagMark size={13} color={item.hex} hole={checked ? colors.surface1 : chrome.background} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: F.sm, color: colors.foreground }}>
                  {item.name}
                </Text>
                {checked ? <Icon name="Check" size={13} color={colors.accent} /> : null}
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}

/** Quick Composer 底部 Banner 的「标签」胶囊 + 弹层封装。 */
export function QuickComposerLabelsPill(props: {
  catalog: readonly LabelCatalogItem[];
  selected: readonly PendingLabelSelection[];
  open: boolean;
  disabled?: boolean;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
  onPress(): void;
  onToggle(item: LabelCatalogItem): void;
  onCreateAndSelect(name: string, color: WorkspaceLabelColor): void;
}) {
  const { catalog, selected, open, disabled, zh, theme, chrome, onPress, onToggle, onCreateAndSelect } = props;
  const colors = theme.colors;
  const label = selected.length === 0
    ? (zh ? "标签" : "Labels")
    : selected.length === 1
      ? selected[0]!.name
      : (zh ? `标签 (${selected.length})` : `Labels (${selected.length})`);
  const leading = selected.length > 0
    ? <TagMark size={13} color={selected[0]!.hex} hole={colors.surface1} />
    : <Icon name="Tag" size={13} color={colors.foregroundMuted} />;
  return (
    <BannerPill
      testID="banner-labels-pill"
      leading={leading}
      label={label}
      active={open}
      disabled={disabled}
      tip={zh ? "为当前或新建的工作区添加标签" : "Assign labels to this workspace"}
      onPress={onPress}
      colors={colors}
      popover={open ? (
        <QuickComposerLabelPopover
          catalog={catalog}
          selected={selected}
          zh={zh}
          theme={theme}
          chrome={chrome}
          onToggle={onToggle}
          onCreateAndSelect={onCreateAndSelect}
        />
      ) : null}
    />
  );
}
