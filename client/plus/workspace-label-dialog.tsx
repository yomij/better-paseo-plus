import React, { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { pluginRoot } from "../components/focus-ring";
import { useRpc } from "../debug/use-rpc";
import { SHEET_SURFACE_INSET, SHEET_SURFACE_PADDING, sheetButtonStyle, sheetFooterStyle } from "../ui/tokens/sheet";
import { tasksLabelsRpc } from "../../shared/tasks-rpc";
import {
  WORKSPACE_LABEL_COLORS,
  WORKSPACE_LABEL_COLOR_HEX,
  WORKSPACE_LABEL_MAX_LENGTH,
  plusWorkspaceLabelDeleteRpc,
  plusWorkspaceLabelInspectDeleteRpc,
  plusWorkspaceLabelSetRpc,
  plusWorkspaceLabelUpdateRpc,
  workspaceLabelKey,
  type WorkspaceLabelColor,
} from "../../shared/plus/workspace-labels-rpc";
import { syncTasksWorkspaceLabels, workspaceLabelsOf } from "../tasks/data";
import { TagMark } from "../tasks/cards/tag-mark";
import { SpinnerRing } from "../tasks/cards/status-icon";
import { tipProps } from "../tasks/cards/card-hints";
import type { TaskLabel } from "../tasks/model";
import { HOST_FONT as F, HOST_LINE, TaskText as Text, TasksTypography, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import {
  LABEL_COLOR_NAMES,
  assignedLabelKeySet,
  buildLabelCatalog,
  creatableLabelName,
  filterLabelCatalog,
  pickDefaultNewLabelColor,
  validateRenamedLabel,
  type LabelCatalogItem,
} from "./workspace-labels-logic";

export interface WorkspaceLabelDialogProps {
  workspaceId: string;
  workspaceName?: string | null;
  /** 同工作区下的卡片数量（>1 时提示用户标签会在这些卡片间同步）。 */
  sharedCardCount?: number;
  /** 已知的初始标签名列表（通常来自卡片或工作区缓存）。 */
  initialLabels: readonly string[];
  /** 看板当前已加载的标签目录，用作 daemon 返回前的即时展示。 */
  boardLabels?: readonly TaskLabel[];
  language: "en" | "zh";
  theme: PluginTheme;
  onClose(): void;
}

/** 10 色圆点选择器：新建标签与编辑标签颜色共用。 */
export function LabelColorPalette(props: {
  value: WorkspaceLabelColor;
  onChange(color: WorkspaceLabelColor): void;
  language: "en" | "zh";
  theme: PluginTheme;
  disabled?: boolean;
  size?: number;
  testIDPrefix?: string;
}) {
  const { value, onChange, language, theme, disabled = false, size = 22, testIDPrefix = "label-color" } = props;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
      {WORKSPACE_LABEL_COLORS.map((color) => {
        const selected = color === value;
        const hex = WORKSPACE_LABEL_COLOR_HEX[color];
        const title = LABEL_COLOR_NAMES[color][language];
        return (
          <Pressable
            key={color}
            testID={`${testIDPrefix}-${color}`}
            accessibilityRole="button"
            accessibilityLabel={title}
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            {...tipProps(title)}
            onPress={() => onChange(color)}
            style={{
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: hex,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: selected ? 2 : 0,
              borderColor: theme.colors.foreground,
              opacity: disabled ? 0.45 : 1,
              ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : null),
            }}
          >
            {selected ? <Icon name="Check" size={Math.max(10, Math.round(size * 0.55))} color="#ffffff" /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * 原生工作区标签管理弹窗：
 * - 一键勾选 / 取消勾选已有标签（立即同步到 Paseo daemon 与本地任务存储）
 * - 搜索框直接输入不存在的标签名，选色后一键新建并贴到当前工作区
 * - 点击任意标签右侧的编辑图标，可改名、改颜色或预检后删除该标签（全局同步）
 */
export function WorkspaceLabelDialog(props: WorkspaceLabelDialogProps) {
  const { workspaceId, workspaceName, sharedCardCount = 1, language, theme, onClose } = props;
  const zh = language === "zh";
  const paseo = usePaseo();
  const colors = theme.colors;
  const scale = useTasksFontScale();
  const mobile = Platform.OS !== "web";

  const listLabelsRpc = useRpc(tasksLabelsRpc);
  const setLabelRpc = useRpc(plusWorkspaceLabelSetRpc);
  const updateLabelRpc = useRpc(plusWorkspaceLabelUpdateRpc);
  const inspectDeleteRpc = useRpc(plusWorkspaceLabelInspectDeleteRpc);
  const deleteLabelRpc = useRpc(plusWorkspaceLabelDeleteRpc);

  // 打开时从本地缓存补齐最新标签，避免卡片刚变更时拿到旧数组。
  const [assigned, setAssigned] = useState<string[]>(() => {
    const cached = workspaceLabelsOf(paseo, workspaceId);
    return cached.length > 0 || props.initialLabels.length === 0 ? cached : [...props.initialLabels];
  });
  const [daemonLabels, setDaemonLabels] = useState<Array<{ name: string; color: string }> | null>(null);
  const [query, setQuery] = useState("");
  const [newColor, setNewColor] = useState<WorkspaceLabelColor>("violet");
  const [newColorTouched, setNewColorTouched] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 标签管理子视图状态：编辑某条已有标签的名称、颜色或执行删除。
  const [managing, setManaging] = useState<LabelCatalogItem | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState<WorkspaceLabelColor>("violet");
  const [deleteConfirm, setDeleteConfirm] = useState<{ count: number | null; loading: boolean } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    void listLabelsRpc({}).then((result) => {
      if (!mounted.current || !result.labels) return;
      setDaemonLabels(result.labels);
    }).catch(() => {});
    return () => { mounted.current = false; };
  }, [listLabelsRpc]);

  const catalog = useMemo(
    () => buildLabelCatalog({ daemonLabels, boardLabels: props.boardLabels, assignedNames: assigned }),
    [daemonLabels, props.boardLabels, assigned],
  );

  // 用户未手动点选新建颜色时，自动挑一个尚未饱和的颜色。
  useEffect(() => {
    if (!newColorTouched) setNewColor(pickDefaultNewLabelColor(catalog));
  }, [catalog, newColorTouched]);

  const assignedKeys = useMemo(() => assignedLabelKeySet(assigned), [assigned]);
  const filtered = useMemo(() => filterLabelCatalog(catalog, query, assignedKeys), [catalog, query, assignedKeys]);
  const creatable = useMemo(() => creatableLabelName(query, catalog), [query, catalog]);

  const upsertCatalogItem = (next: { name: string; color: string }, previousName?: string) => {
    setDaemonLabels((current) => {
      const base = current ?? catalog.map((item) => ({ name: item.name, color: item.color }));
      const prevKey = previousName ? workspaceLabelKey(previousName) : null;
      const nextKey = workspaceLabelKey(next.name);
      const kept = base.filter((item) => {
        const key = workspaceLabelKey(item.name);
        return key !== nextKey && (prevKey === null || key !== prevKey);
      });
      return [...kept, { name: next.name, color: next.color }];
    });
  };

  const removeCatalogItem = (name: string) => {
    const targetKey = workspaceLabelKey(name);
    setDaemonLabels((current) => {
      const base = current ?? catalog.map((item) => ({ name: item.name, color: item.color }));
      return base.filter((item) => workspaceLabelKey(item.name) !== targetKey);
    });
  };

  const toggleLabel = async (item: { name: string; color?: WorkspaceLabelColor }, assign: boolean) => {
    const key = workspaceLabelKey(item.name);
    if (busyKey !== null || !key) return;
    setBusyKey(key);
    setError(null);
    try {
      const result = await setLabelRpc({
        workspaceId,
        name: item.name,
        ...(item.color ? { color: item.color } : {}),
        assigned: assign,
      });
      if (!mounted.current) return;
      if (!result.ok) {
        setError(result.error ?? (zh ? "更新标签失败" : "Failed to update label."));
        return;
      }
      setAssigned(result.workspaceLabels);
      if (result.label) upsertCatalogItem(result.label);
      syncTasksWorkspaceLabels(paseo, {
        kind: "set",
        workspaceId,
        workspaceLabels: result.workspaceLabels,
        label: result.label,
      });
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mounted.current) setBusyKey(null);
    }
  };

  const createAndAssign = async () => {
    if (!creatable || busyKey !== null) return;
    await toggleLabel({ name: creatable, color: newColor }, true);
    if (mounted.current) {
      setQuery("");
      setNewColorTouched(false);
    }
  };

  const openManage = (item: LabelCatalogItem) => {
    setError(null);
    setManaging(item);
    setEditName(item.name);
    setEditColor(item.color);
    setDeleteConfirm(null);
  };

  const saveEdit = async () => {
    if (!managing || busyKey !== null) return;
    const check = validateRenamedLabel(managing.name, editName, catalog);
    if (!check.ok) {
      setError(
        check.reason === "empty"
          ? (zh ? "标签名称不能为空" : "Label name cannot be empty.")
          : check.reason === "too-long"
            ? (zh ? `标签名不能超过 ${WORKSPACE_LABEL_MAX_LENGTH} 个字符` : `Label name must be at most ${WORKSPACE_LABEL_MAX_LENGTH} characters.`)
            : (zh ? "已存在同名标签" : "A label with that name already exists."),
      );
      return;
    }
    const nameChanged = check.normalized !== managing.name;
    const colorChanged = editColor !== managing.color;
    if (!nameChanged && !colorChanged) {
      setManaging(null);
      return;
    }
    setBusyKey("__edit__");
    setError(null);
    try {
      const result = await updateLabelRpc({
        name: managing.name,
        ...(nameChanged ? { newName: check.normalized } : {}),
        ...(colorChanged ? { color: editColor } : {}),
      });
      if (!mounted.current) return;
      if (!result.ok || !result.label) {
        setError(result.error ?? (zh ? "保存标签修改失败" : "Failed to save label changes."));
        return;
      }
      const prevKey = workspaceLabelKey(managing.name);
      upsertCatalogItem(result.label, managing.name);
      if (nameChanged) {
        setAssigned((current) => current.map((n) => (workspaceLabelKey(n) === prevKey ? result.label!.name : n)));
      }
      syncTasksWorkspaceLabels(paseo, {
        kind: "update",
        previousName: managing.name,
        label: result.label,
      });
      setManaging(null);
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mounted.current) setBusyKey(null);
    }
  };

  const requestDelete = async () => {
    if (!managing || busyKey !== null) return;
    setError(null);
    setDeleteConfirm({ count: null, loading: true });
    try {
      const inspected = await inspectDeleteRpc({ name: managing.name });
      if (!mounted.current) return;
      if (!inspected.ok) {
        setDeleteConfirm(null);
        setError(inspected.error ?? (zh ? "无法检查标签使用情况" : "Could not inspect label usage."));
        return;
      }
      setDeleteConfirm({ count: inspected.affectedWorkspaceCount, loading: false });
    } catch (caught) {
      if (mounted.current) {
        setDeleteConfirm(null);
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  };

  const confirmDelete = async () => {
    if (!managing || busyKey !== null) return;
    setBusyKey("__delete__");
    setError(null);
    try {
      const result = await deleteLabelRpc({ name: managing.name });
      if (!mounted.current) return;
      if (!result.ok) {
        setError(result.error ?? (zh ? "删除标签失败" : "Failed to delete label."));
        return;
      }
      const delKey = workspaceLabelKey(managing.name);
      removeCatalogItem(managing.name);
      setAssigned((current) => current.filter((n) => workspaceLabelKey(n) !== delKey));
      syncTasksWorkspaceLabels(paseo, { kind: "delete", name: managing.name });
      setManaging(null);
      setDeleteConfirm(null);
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mounted.current) setBusyKey(null);
    }
  };

  const modalTitle = managing
    ? (zh ? "管理标签" : "Edit label")
    : (zh ? "工作区标签" : "Workspace labels");

  return (
    <Modal title={modalTitle} open onOpenChange={(open) => { if (!open && busyKey === null) onClose(); }}>
      <Modal.Content
        scrollable={false}
        contentContainerStyle={mobile ? { flex: 1, minHeight: 0, paddingHorizontal: 0, paddingTop: 0, paddingBottom: 16, gap: 0 } : undefined}
      >
        <TasksTypography theme={theme}>
          <View
            {...pluginRoot}
            testID="workspace-label-dialog"
            style={mobile ? { flex: 1, minHeight: 0, gap: 12, paddingHorizontal: SHEET_SURFACE_INSET, paddingTop: 12 } : { gap: 12 }}
          >
            {managing ? (
              <View testID="workspace-label-editor" style={{ gap: 12 }}>
                <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
                  {zh ? "修改名称或颜色会同步到所有使用该标签的工作区。" : "Renaming or recoloring applies to every workspace using this label."}
                </Text>
                <TextInput
                  testID="workspace-label-edit-name"
                  accessibilityLabel={zh ? "标签名称" : "Label name"}
                  value={editName}
                  onChangeText={(value) => { setEditName(value); setError(null); }}
                  editable={busyKey === null}
                  autoFocus
                  maxLength={WORKSPACE_LABEL_MAX_LENGTH}
                  returnKeyType="done"
                  onSubmitEditing={() => void saveEdit()}
                  style={{
                    minHeight: taskControlHeight(38, scale),
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderWidth: 1,
                    borderRadius: 8,
                    borderColor: colors.border,
                    color: colors.foreground,
                    backgroundColor: colors.surface0,
                    fontSize: Math.round(F.base * scale),
                  }}
                />
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
                    {zh ? "标签颜色" : "Color"}
                  </Text>
                  <LabelColorPalette
                    value={editColor}
                    onChange={setEditColor}
                    language={language}
                    theme={theme}
                    disabled={busyKey !== null}
                    size={24}
                    testIDPrefix="edit-label-color"
                  />
                </View>

                {deleteConfirm ? (
                  <View
                    testID="workspace-label-delete-confirm"
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: colors.statusDanger,
                      backgroundColor: colors.surface1,
                      gap: 8,
                    }}
                  >
                    <Text style={{ fontSize: F.sm, color: colors.foreground }}>
                      {deleteConfirm.loading
                        ? (zh ? "正在检查受影响的工作区…" : "Checking affected workspaces…")
                        : (zh
                          ? `确认删除「${managing.name}」？该标签将从 ${deleteConfirm.count ?? 0} 个工作区中移除。`
                          : `Delete "${managing.name}"? It will be removed from ${deleteConfirm.count ?? 0} workspace(s).`)}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                      <Pressable
                        testID="workspace-label-delete-cancel"
                        accessibilityRole="button"
                        disabled={busyKey !== null}
                        onPress={() => setDeleteConfirm(null)}
                        style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.surface2 }}
                      >
                        <Text style={{ fontSize: F.sm, color: colors.foreground }}>{zh ? "取消" : "Cancel"}</Text>
                      </Pressable>
                      <Pressable
                        testID="workspace-label-delete-yes"
                        accessibilityRole="button"
                        disabled={deleteConfirm.loading || busyKey !== null}
                        onPress={() => void confirmDelete()}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: 8,
                          backgroundColor: colors.statusDanger,
                          opacity: deleteConfirm.loading || busyKey !== null ? 0.5 : 1,
                        }}
                      >
                        <Text style={{ fontSize: F.sm, fontWeight: "600", color: "#ffffff" }}>
                          {busyKey === "__delete__" ? (zh ? "删除中…" : "Deleting…") : (zh ? "确认删除" : "Delete")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}

                {error ? (
                  <Text accessibilityRole="alert" style={{ fontSize: F.sm, color: colors.statusDanger }}>
                    {error}
                  </Text>
                ) : null}

                <View style={mobile ? sheetFooterStyle(colors.surface2) : { flexDirection: "row", gap: 8, alignItems: "center" }}>
                  <Pressable
                    testID="workspace-label-delete-btn"
                    accessibilityRole="button"
                    accessibilityLabel={zh ? "删除标签" : "Delete label"}
                    disabled={busyKey !== null}
                    onPress={() => void requestDelete()}
                    style={{
                      minHeight: taskControlHeight(34, scale),
                      paddingHorizontal: 10,
                      borderRadius: 10,
                      backgroundColor: colors.surface2,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      opacity: busyKey !== null ? 0.5 : 1,
                    }}
                  >
                    <Icon name="Trash2" size={14} color={colors.statusDanger} />
                    <Text style={{ fontSize: F.sm, color: colors.statusDanger }}>{zh ? "删除" : "Delete"}</Text>
                  </Pressable>
                  <View style={{ flex: 1 }} />
                  <Pressable
                    testID="workspace-label-edit-back"
                    accessibilityRole="button"
                    disabled={busyKey !== null}
                    onPress={() => { setManaging(null); setDeleteConfirm(null); setError(null); }}
                    style={{
                      minHeight: taskControlHeight(34, scale),
                      paddingHorizontal: 12,
                      borderRadius: 10,
                      backgroundColor: colors.surface2,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ fontSize: F.sm, color: colors.foreground }}>{zh ? "返回" : "Back"}</Text>
                  </Pressable>
                  <Pressable
                    testID="workspace-label-edit-save"
                    accessibilityRole="button"
                    disabled={busyKey !== null}
                    onPress={() => void saveEdit()}
                    style={{
                      minHeight: taskControlHeight(34, scale),
                      paddingHorizontal: 14,
                      borderRadius: 10,
                      backgroundColor: colors.accent,
                      justifyContent: "center",
                      alignItems: "center",
                      opacity: busyKey !== null ? 0.5 : 1,
                    }}
                  >
                    <Text style={{ fontSize: F.sm, fontWeight: "600", color: colors.accentForeground }}>
                      {busyKey === "__edit__" ? (zh ? "保存中…" : "Saving…") : (zh ? "保存" : "Save")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <>
                <View style={{ gap: 4 }}>
                  {workspaceName ? (
                    <Text numberOfLines={1} style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
                      {zh ? `工作区：${workspaceName}` : `Workspace: ${workspaceName}`}
                    </Text>
                  ) : null}
                  {sharedCardCount > 1 ? (
                    <Text style={{ fontSize: F.sm - 1, color: colors.foregroundMuted }}>
                      {zh
                        ? `该工作区下有 ${sharedCardCount} 张任务卡片，贴/撕标签会同步生效。`
                        : `${sharedCardCount} cards share this workspace; changes apply to all of them.`}
                    </Text>
                  ) : null}
                </View>

                <TextInput
                  testID="workspace-label-search"
                  accessibilityLabel={zh ? "搜索或输入新标签名" : "Search or create label"}
                  placeholder={zh ? "搜索标签，或输入新名称回车创建…" : "Search labels, or type a new name…"}
                  placeholderTextColor={colors.foregroundMuted}
                  value={query}
                  onChangeText={(value) => { setQuery(value); setError(null); }}
                  autoFocus={!mobile}
                  maxLength={WORKSPACE_LABEL_MAX_LENGTH}
                  returnKeyType={creatable ? "done" : "search"}
                  onSubmitEditing={() => { if (creatable) void createAndAssign(); }}
                  style={{
                    minHeight: taskControlHeight(38, scale),
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderWidth: 1,
                    borderRadius: 8,
                    borderColor: colors.border,
                    color: colors.foreground,
                    backgroundColor: colors.surface0,
                    fontSize: Math.round(F.base * scale),
                  }}
                />

                {creatable ? (
                  <View
                    testID="workspace-label-create-box"
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      gap: 8,
                    }}
                  >
                    <LabelColorPalette
                      value={newColor}
                      onChange={(color) => { setNewColor(color); setNewColorTouched(true); }}
                      language={language}
                      theme={theme}
                      disabled={busyKey !== null}
                      size={20}
                      testIDPrefix="new-label-color"
                    />
                    <Pressable
                      testID="workspace-label-create-btn"
                      accessibilityRole="button"
                      disabled={busyKey !== null}
                      onPress={() => void createAndAssign()}
                      style={{
                        minHeight: taskControlHeight(34, scale),
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        backgroundColor: colors.accent,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        opacity: busyKey !== null ? 0.55 : 1,
                      }}
                    >
                      <TagMark size={13} color="#ffffff" hole={colors.accent} />
                      <Text numberOfLines={1} style={{ fontSize: F.sm, fontWeight: "600", color: colors.accentForeground }}>
                        {zh ? `新建并添加「${creatable}」` : `Create & add "${creatable}"`}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                <ScrollView
                  style={mobile ? { flex: 1 } : { maxHeight: 280 }}
                  contentContainerStyle={{ gap: 2, paddingVertical: 2 }}
                  keyboardShouldPersistTaps="handled"
                >
                  {filtered.length === 0 ? (
                    <Text style={{ fontSize: F.sm, color: colors.foregroundMuted, paddingVertical: 14, textAlign: "center" }}>
                      {query.trim()
                        ? (zh ? "没有匹配的已有标签，可以直接在上方新建。" : "No matching labels. Create one above.")
                        : (zh ? "还没有任何标签，在上方输入名称即可创建第一个。" : "No labels yet. Type a name above to create one.")}
                    </Text>
                  ) : (
                    filtered.map((item) => {
                      const key = workspaceLabelKey(item.name);
                      const checked = assignedKeys.has(key);
                      const rowBusy = busyKey === key;
                      return (
                        <View
                          key={key}
                          testID={`workspace-label-row-${item.name}`}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            minHeight: taskControlHeight(mobile ? 44 : 34, scale),
                            borderRadius: 8,
                            paddingHorizontal: 8,
                            gap: 8,
                            backgroundColor: checked ? colors.surface1 : "transparent",
                          }}
                        >
                          <Pressable
                            testID={`workspace-label-toggle-${item.name}`}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked, disabled: busyKey !== null }}
                            disabled={busyKey !== null}
                            onPress={() => void toggleLabel(item, !checked)}
                            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 }}
                          >
                            <View
                              style={{
                                width: 16,
                                height: 16,
                                borderRadius: 4,
                                borderWidth: 1,
                                borderColor: checked ? colors.accent : colors.border,
                                backgroundColor: checked ? colors.accent : "transparent",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {rowBusy ? (
                                <SpinnerRing size={10} color={checked ? colors.accentForeground : colors.foregroundMuted} />
                              ) : checked ? (
                                <Icon name="Check" size={11} color={colors.accentForeground} />
                              ) : null}
                            </View>
                            <TagMark size={13} color={item.hex} hole={checked ? colors.surface1 : colors.surface0} />
                            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: F.base, lineHeight: HOST_LINE.base, color: colors.foreground }}>
                              {item.name}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID={`workspace-label-manage-${item.name}`}
                            accessibilityRole="button"
                            accessibilityLabel={zh ? `编辑标签 ${item.name}` : `Edit label ${item.name}`}
                            {...tipProps(zh ? "重命名 / 改色 / 删除" : "Rename / color / delete")}
                            disabled={busyKey !== null}
                            onPress={() => openManage(item)}
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: 6,
                              alignItems: "center",
                              justifyContent: "center",
                              opacity: busyKey !== null ? 0.4 : 0.8,
                            }}
                          >
                            <Icon name="Pencil" size={13} color={colors.foregroundMuted} />
                          </Pressable>
                        </View>
                      );
                    })
                  )}
                </ScrollView>

                {error ? (
                  <Text accessibilityRole="alert" style={{ fontSize: F.sm, color: colors.statusDanger }}>
                    {error}
                  </Text>
                ) : null}

                <View style={mobile ? sheetFooterStyle(colors.surface2) : { flexDirection: "row", justifyContent: "flex-end" }}>
                  <Pressable
                    testID="workspace-label-done"
                    accessibilityRole="button"
                    disabled={busyKey !== null}
                    onPress={onClose}
                    style={mobile
                      ? { ...sheetButtonStyle({ primary: true, minHeight: taskControlHeight(44, scale), accent: colors.accent, surface2: colors.surface2 }), opacity: busyKey !== null ? 0.5 : 1 }
                      : { minHeight: taskControlHeight(32, scale), paddingHorizontal: 16, justifyContent: "center", alignItems: "center", borderRadius: 10, backgroundColor: colors.surface2, opacity: busyKey !== null ? 0.5 : 1 }}
                  >
                    <Text style={{ fontSize: F.base, lineHeight: HOST_LINE.base, color: mobile ? colors.accentForeground : colors.foreground }}>
                      {zh ? "完成" : "Done"}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        </TasksTypography>
      </Modal.Content>
    </Modal>
  );
}
