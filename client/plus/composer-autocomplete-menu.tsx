import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  plusComposerCommandsRpc,
  plusComposerFilesRpc,
  type ComposerCommandItem,
  type ComposerFileItem,
} from "../../shared/plus/composer-autocomplete-rpc";
import { floatEdge } from "../ui/edge";
import { MENU, type MenuChrome } from "../ui/menu/menu-model";
import { SpinnerRing } from "../tasks/cards/status-icon";
import { HOST_FONT as F, TASK_MONO, TaskText as Text, taskControlHeight, useTasksFontScale } from "../tasks/typography";
import {
  applyComposerCompletion,
  computeNearestScrollOffset,
  detectComposerTrigger,
  filterComposerCommands,
  splitRelativePath,
  type AutocompleteEntry,
  type ComposerTrigger,
} from "./composer-autocomplete";

export interface UseComposerAutocompleteInput {
  api: PaseoApi;
  text: string;
  cursor: number;
  workspaceId?: string;
  projectId?: string;
  cwd?: string;
  agentId?: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  disabled?: boolean;
  onApply(nextText: string, nextCursor: number): void;
}

/**
 * 统一管理悬浮输入框中的 `@` 文件补全与 `/` 命令技能补全：
 * - 识别光标前的触发词，按需调用插件 RPC 或宿主 `agent.commands()`；
 * - 提供键盘上下切换、Tab/Enter 接受补全、Esc 关闭当前触发的完整状态机。
 */
export function useComposerAutocomplete(input: UseComposerAutocompleteInput) {
  const searchFiles = useRpc(plusComposerFilesRpc);
  const fetchCommandsRpc = useRpc(plusComposerCommandsRpc);

  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [files, setFiles] = useState<ComposerFileItem[]>([]);
  const [commands, setCommands] = useState<ComposerCommandItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [scrollSeq, setScrollSeq] = useState(0);

  const fileSeq = useRef(0);
  const commandCache = useRef(new Map<string, ComposerCommandItem[]>());

  const rawTrigger = useMemo(
    () => (input.disabled ? null : detectComposerTrigger(input.text, input.cursor)),
    [input.disabled, input.text, input.cursor],
  );
  const triggerKey = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}` : null;
  const trigger: ComposerTrigger | null = rawTrigger && dismissedAt !== triggerKey ? rawTrigger : null;

  // 触发位置离开后自动清除手动关闭标记，下次再输入 `@` 或 `/` 正常弹出。
  useEffect(() => {
    if (dismissedAt && dismissedAt !== triggerKey) setDismissedAt(null);
  }, [dismissedAt, triggerKey]);

  // `@` 文件搜索：首次 `@` 立即检索，后续字符 70ms 轻防抖。
  useEffect(() => {
    if (trigger?.kind !== "mention") return;
    if (!input.workspaceId && !input.projectId && !input.cwd) {
      setFiles([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const seq = ++fileSeq.current;
    setLoading(true);
    const delay = trigger.query ? 70 : 0;
    const timer = setTimeout(() => {
      void Promise.resolve()
        .then(() => searchFiles({
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : null),
          ...(input.projectId ? { projectId: input.projectId } : null),
          ...(input.cwd ? { cwd: input.cwd } : null),
          query: trigger.query,
          limit: 16,
        }))
        .then((result) => {
          if (cancelled || fileSeq.current !== seq) return;
          setFiles(result?.files ?? []);
          setLoading(false);
        })
        .catch(() => {
          if (cancelled || fileSeq.current !== seq) return;
          setFiles([]);
          setLoading(false);
        });
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trigger?.kind, trigger?.query, input.workspaceId, input.projectId, input.cwd, searchFiles]);

  // `/` 命令与技能拉取：按会话/服务商/目录缓存，二次键入 0ms 过滤。
  const commandScopeKey = `${input.agentId ?? ""}|${input.provider}|${input.model ?? ""}|${input.workspaceId ?? ""}|${input.projectId ?? ""}|${input.cwd ?? ""}`;
  useEffect(() => {
    if (trigger?.kind !== "slash") return;
    const cached = commandCache.current.get(commandScopeKey);
    if (cached) {
      setCommands(cached);
      setLoading(false);
      return;
    }
    if (!input.provider && !input.agentId) {
      setCommands([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);

    async function load(): Promise<ComposerCommandItem[]> {
      const merged = new Map<string, ComposerCommandItem>();
      if (input.agentId && typeof input.api.agents?.ref === "function") {
        try {
          const handle = input.api.agents.ref(input.agentId);
          if (typeof handle?.commands === "function") {
            const live = await handle.commands();
            for (const item of live?.commands ?? []) {
              const name = item.name.replace(/^\/+/, "");
              if (!name) continue;
              merged.set(name, {
                name,
                description: item.description ?? "",
                argumentHint: item.argumentHint ?? "",
                kind: item.kind === "skill" ? "skill" : "command",
              });
            }
          }
        } catch {
          // 单个会话命令接口失败时回退到服务端聚合查询。
        }
      }
      if (!merged.size && input.provider) {
        try {
          const rpcResult = await fetchCommandsRpc({
            ...(input.agentId ? { agentId: input.agentId } : null),
            ...(input.workspaceId ? { workspaceId: input.workspaceId } : null),
            ...(input.projectId ? { projectId: input.projectId } : null),
            ...(input.cwd ? { cwd: input.cwd } : null),
            provider: input.provider,
            ...(input.model ? { model: input.model } : null),
            ...(input.modeId ? { modeId: input.modeId } : null),
            ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : null),
          });
          for (const item of rpcResult?.commands ?? []) {
            if (!merged.has(item.name)) merged.set(item.name, item);
          }
        } catch {
          // 服务端未注册或超时时静默降级为空列表。
        }
      }
      return [...merged.values()];
    }

    void load().then((list) => {
      if (cancelled) return;
      if (list.length > 0) commandCache.current.set(commandScopeKey, list);
      setCommands(list);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [
    trigger?.kind, commandScopeKey, input.agentId, input.api, input.provider, input.model,
    input.modeId, input.thinkingOptionId, input.workspaceId, input.projectId, input.cwd, fetchCommandsRpc,
  ]);

  const entries = useMemo<AutocompleteEntry[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === "mention") {
      return files.map((item) => ({ kind: "file" as const, key: `file:${item.path}`, item }));
    }
    return filterComposerCommands(commands, trigger.query, 16)
      .map((item) => ({ kind: "command" as const, key: `cmd:${item.name}`, item }));
  }, [trigger, files, commands]);

  useEffect(() => {
    setActiveIndex(0);
    setScrollSeq((n) => n + 1);
  }, [trigger?.kind, trigger?.query]);

  useEffect(() => {
    setActiveIndex((current) => (entries.length === 0 ? 0 : Math.min(Math.max(0, current), entries.length - 1)));
  }, [entries.length]);

  const selectEntry = useCallback((entry: AutocompleteEntry) => {
    if (!trigger) return;
    const insertion = entry.kind === "file" ? entry.item.path : entry.item.name;
    const applied = applyComposerCompletion(input.text, trigger, insertion);
    setDismissedAt(null);
    input.onApply(applied.text, applied.cursor);
  }, [trigger, input]);

  const dismiss = useCallback(() => {
    if (triggerKey) setDismissedAt(triggerKey);
  }, [triggerKey]);

  const open = Boolean(trigger) && (loading || entries.length > 0);

  const handleKeyDown = useCallback((event: KeyboardEvent): boolean => {
    if (!trigger) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return true;
    }
    if (!entries.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => (current + delta + entries.length) % entries.length);
      setScrollSeq((n) => n + 1);
      return true;
    }
    if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
      const picked = entries[activeIndex] ?? entries[0];
      if (!picked) return false;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) selectEntry(picked);
      return true;
    }
    return false;
  }, [trigger, entries, activeIndex, dismiss, selectEntry]);

  return {
    open,
    trigger,
    entries,
    loading,
    activeIndex,
    scrollSeq,
    setActiveIndex,
    selectEntry,
    dismiss,
    handleKeyDown,
  };
}

interface ScrollViewLike {
  scrollTo?(options: { y: number; animated?: boolean }): void;
}

function isVerticallyScrollable(el: HTMLElement): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false;
  const view = el.ownerDocument?.defaultView;
  if (typeof view?.getComputedStyle === "function") {
    const overflowY = view.getComputedStyle(el).overflowY;
    return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
  }
  return true;
}

/** 向上查找菜单内部真正发生纵向滚动的 DOM 容器，避免 `scrollIntoView` 牵动外层页面。 */
function findInnerScroller(node: HTMLElement, boundary: HTMLElement | null): HTMLElement | null {
  let current = node.parentElement;
  while (current && current !== boundary) {
    if (isVerticallyScrollable(current)) return current;
    current = current.parentElement;
  }
  return null;
}

/** 紧贴输入框下方的 `@` 文件 / `/` 命令补全菜单。 */
export function ComposerAutocompleteMenu({
  open, trigger, entries, loading, activeIndex, scrollSeq = 0, onHover, onSelect, zh, theme, chrome,
}: {
  open: boolean;
  trigger: ComposerTrigger | null;
  entries: readonly AutocompleteEntry[];
  loading: boolean;
  activeIndex: number;
  scrollSeq?: number;
  onHover(index: number): void;
  onSelect(entry: AutocompleteEntry): void;
  zh: boolean;
  theme: PluginTheme;
  chrome: MenuChrome;
}) {
  const colors = theme.colors;
  const scale = useTasksFontScale();
  const menuRef = useRef<View>(null);
  const scrollRef = useRef<ScrollViewLike | null>(null);
  const rowRefs = useRef(new Map<number, unknown>());
  const rowLayouts = useRef(new Map<number, { y: number; height: number }>());
  const viewportHeightRef = useRef(224);
  const scrollOffsetRef = useRef(0);
  const ignoreHoverUntilRef = useRef(0);

  // 仅响应键盘切换或搜索重置触发的滚动，鼠标悬停时不抢夺滚动条位置。
  useEffect(() => {
    if (!open || entries.length === 0 || scrollSeq === 0) return;
    ignoreHoverUntilRef.current = Date.now() + 120;

    const scrollIntoView = (): boolean => {
      if (Platform.OS === "web") {
        const row = rowRefs.current.get(activeIndex) as HTMLElement | undefined;
        if (row) {
          const boundary = menuRef.current as unknown as HTMLElement | null;
          const scroller = findInnerScroller(row, boundary);
          if (
            scroller
            && typeof row.getBoundingClientRect === "function"
            && typeof scroller.getBoundingClientRect === "function"
          ) {
            const rowRect = row.getBoundingClientRect();
            const scrollerRect = scroller.getBoundingClientRect();
            if (rowRect.height <= 0 || scroller.clientHeight <= 0) return false;
            const itemTop = rowRect.top - scrollerRect.top + scroller.scrollTop;
            const nextTop = computeNearestScrollOffset(
              scroller.scrollTop,
              scroller.clientHeight,
              itemTop,
              rowRect.height,
              MENU.padV,
            );
            if (nextTop !== null) scroller.scrollTop = nextTop;
            return true;
          }
          if (typeof row.scrollIntoView === "function") {
            row.scrollIntoView({ block: "nearest" });
            return true;
          }
        }
      }

      const layout = rowLayouts.current.get(activeIndex);
      if (!layout) return false;
      const nextY = computeNearestScrollOffset(
        scrollOffsetRef.current,
        viewportHeightRef.current,
        layout.y,
        layout.height,
        MENU.padV,
      );
      if (nextY !== null) {
        scrollOffsetRef.current = nextY;
        scrollRef.current?.scrollTo?.({ y: nextY, animated: false });
      }
      return true;
    };

    if (!scrollIntoView() && typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(() => { scrollIntoView(); });
      return () => {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      };
    }
  }, [open, activeIndex, scrollSeq, entries.length]);

  const handleHover = useCallback((index: number) => {
    if (Date.now() < ignoreHoverUntilRef.current) return;
    onHover(index);
  }, [onHover]);

  const bindRowRef = useCallback((index: number) => (node: unknown) => {
    if (node) rowRefs.current.set(index, node);
    else rowRefs.current.delete(index);
  }, []);

  if (!open || !trigger) return null;

  return (
    <View
      ref={menuRef}
      collapsable={false}
      testID={`composer-autocomplete-${trigger.kind}`}
      style={{
        position: "absolute",
        top: "100%",
        left: 0,
        right: 0,
        marginTop: 4,
        zIndex: 70,
        borderRadius: MENU.radius,
        backgroundColor: chrome.background,
        ...floatEdge(chrome.edge, chrome.shadow),
        elevation: 14,
        overflow: "hidden",
      }}
    >
      <ScrollView
        ref={scrollRef as never}
        style={{ maxHeight: 224 }}
        contentContainerStyle={{ paddingVertical: MENU.padV }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        scrollEventThrottle={16}
        onLayout={(event) => {
          const height = event.nativeEvent?.layout?.height;
          if (typeof height === "number" && height > 0) viewportHeightRef.current = height;
        }}
        onScroll={(event) => {
          const y = event.nativeEvent?.contentOffset?.y;
          if (typeof y === "number") scrollOffsetRef.current = y;
        }}
      >
        {loading && entries.length === 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 14 }}>
            <SpinnerRing size={13} color={colors.foregroundMuted} />
            <Text style={{ fontSize: F.sm, color: colors.foregroundMuted }}>
              {trigger.kind === "mention"
                ? (zh ? "正在搜索文件…" : "Searching files…")
                : (zh ? "正在加载命令与技能…" : "Loading commands and skills…")}
            </Text>
          </View>
        ) : (
          entries.map((entry, index) => {
            const active = index === activeIndex;
            if (entry.kind === "file") {
              const { name, dir } = splitRelativePath(entry.item.path);
              return (
                <Pressable
                  key={entry.key}
                  ref={bindRowRef(index) as never}
                  testID={`autocomplete-file-${entry.item.path}`}
                  accessibilityRole="menuitem"
                  onLayout={(event) => {
                    const layout = event.nativeEvent?.layout;
                    if (layout) rowLayouts.current.set(index, { y: layout.y, height: layout.height });
                  }}
                  onHoverIn={() => handleHover(index)}
                  onPress={() => onSelect(entry)}
                  style={{
                    minHeight: taskControlHeight(32, scale),
                    marginHorizontal: MENU.inset,
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    borderRadius: MENU.rowRadius,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    backgroundColor: active ? chrome.hover : "transparent",
                  }}
                >
                  <Icon
                    name={entry.item.kind === "dir" ? "Folder" : "FileText"}
                    size={13}
                    color={active ? colors.foreground : colors.foregroundMuted}
                  />
                  <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 6 }}>
                    <Text numberOfLines={1} style={{ fontSize: MENU.fontSize, fontWeight: "500", color: colors.foreground, flexShrink: 0 }}>
                      {name}
                    </Text>
                    {dir ? (
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: F.sm - 1, color: colors.foregroundMuted }}>
                        {dir}
                      </Text>
                    ) : null}
                  </View>
                  {active && Platform.OS === "web" ? (
                    <Text style={{ fontSize: F.sm, color: chrome.subtle }}>↵</Text>
                  ) : null}
                </Pressable>
              );
            }

            const cmd = entry.item;
            return (
              <Pressable
                key={entry.key}
                ref={bindRowRef(index) as never}
                testID={`autocomplete-cmd-${cmd.name}`}
                accessibilityRole="menuitem"
                onLayout={(event) => {
                  const layout = event.nativeEvent?.layout;
                  if (layout) rowLayouts.current.set(index, { y: layout.y, height: layout.height });
                }}
                onHoverIn={() => handleHover(index)}
                onPress={() => onSelect(entry)}
                style={{
                  minHeight: taskControlHeight(cmd.description ? 42 : 32, scale),
                  marginHorizontal: MENU.inset,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: MENU.rowRadius,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  backgroundColor: active ? chrome.hover : "transparent",
                }}
              >
                <Icon
                  name={cmd.kind === "skill" ? "Sparkles" : "Terminal"}
                  size={13}
                  color={active ? colors.accent : colors.foregroundMuted}
                />
                <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text numberOfLines={1} style={{ fontFamily: TASK_MONO, fontSize: MENU.fontSize, fontWeight: "500", color: colors.foreground }}>
                      /{cmd.name}
                    </Text>
                    {cmd.argumentHint ? (
                      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: F.sm - 1, color: colors.foregroundMuted }}>
                        {cmd.argumentHint}
                      </Text>
                    ) : null}
                  </View>
                  {cmd.description ? (
                    <Text numberOfLines={1} style={{ fontSize: F.sm - 1, color: colors.foregroundMuted }}>
                      {cmd.description}
                    </Text>
                  ) : null}
                </View>
                <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
                  <Text style={{ fontSize: F.sm - 2, color: colors.foregroundMuted }}>
                    {cmd.kind === "skill" ? (zh ? "技能" : "Skill") : (zh ? "命令" : "Cmd")}
                  </Text>
                </View>
                {active && Platform.OS === "web" ? (
                  <Text style={{ fontSize: F.sm, color: chrome.subtle }}>↵</Text>
                ) : null}
              </Pressable>
            );
          })
        )}
      </ScrollView>
      <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: chrome.border, backgroundColor: colors.surface1 }}>
        <Text style={{ fontSize: F.sm - 2, color: colors.foregroundMuted }}>
          {zh ? "↑↓ 选择 · Tab / Enter 插入 · Esc 关闭" : "↑↓ navigate · Tab / Enter insert · Esc dismiss"}
        </Text>
      </View>
    </View>
  );
}
