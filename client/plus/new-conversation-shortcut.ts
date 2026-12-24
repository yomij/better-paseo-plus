import { createElement, useEffect, useSyncExternalStore, type RefObject } from "react";
import { Platform, type View } from "react-native";
import * as plugin from "@getpaseo/plugin/client";
import type { TasksLanguage } from "../tasks/i18n";
import { hostOwnsNavigation } from "../tasks/board/navigation-shortcuts";

export const NEW_CONVERSATION_ACTION_ID = "tasks.new-conversation";
export const NEW_CONVERSATION_SHORTCUT_COMBO = "Shift+N";
export const NEW_CONVERSATION_SHORTCUT_HINT = "⇧N";

// 使用独立作用域，避免干扰社区 `tasks.board` 对 H/J/K/L 快捷键数量的断言。
const SCOPE = "tasks.board.new-conversation";

interface ActionHooks {
  useActionScope(name: string, options: { active: boolean }): object | null;
  useActionHandler(id: string, handler: () => void | { handled: false }, options: { scope: object | null }): void;
}

const hooks = "useActionScope" in plugin && typeof plugin.useActionScope === "function"
  && "useActionHandler" in plugin && typeof plugin.useActionHandler === "function"
  ? plugin as unknown as ActionHooks
  : null;

let registered = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setRegistered(value: boolean) {
  registered = value;
  for (const listener of listeners) listener();
}

export function useNewConversationShortcutReady(): boolean {
  return useSyncExternalStore(subscribe, () => registered);
}

/**
 * 在支持插件快捷键的 Paseo 宿主中注册「新建对话」动作（默认 Shift+N），
 * 用户也可以在 Paseo 的「设置 -> 快捷键」里自由改键。
 */
export function registerNewConversationShortcut(client: {
  addAction?(item: { id: string; title: string; icon?: string; context: "global" }): () => void;
  addKeybinding?(item: { action: string; combo: string; when: { scope: string } }): () => void;
}, language: TasksLanguage): (() => void) | undefined {
  if (!hostOwnsNavigation() || typeof client.addAction !== "function" || typeof client.addKeybinding !== "function") return;
  const removeAction = client.addAction({
    id: NEW_CONVERSATION_ACTION_ID,
    title: language === "zh" ? "新建对话" : "New conversation",
    icon: "Plus",
    context: "global",
  });
  const removeBinding = client.addKeybinding({
    action: NEW_CONVERSATION_ACTION_ID,
    combo: NEW_CONVERSATION_SHORTCUT_COMBO,
    when: { scope: SCOPE },
  });
  setRegistered(true);
  return () => {
    setRegistered(false);
    removeBinding();
    removeAction();
  };
}

function isEditableElement(node: Element | null): boolean {
  if (!node) return false;
  const element = node as HTMLElement;
  return element.tagName === "INPUT"
    || element.tagName === "TEXTAREA"
    || element.tagName === "SELECT"
    || element.isContentEditable
    || Boolean(element.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'));
}

/** 判断当前焦点状态是否允许触发看板的「新建对话」快捷键。 */
export function canTriggerNewConversationShortcut(rootNode: unknown): boolean {
  if (Platform.OS !== "web" || typeof document === "undefined") return false;
  const root = rootNode as HTMLElement | null;
  const active = document.activeElement;
  if (root?.querySelector?.('[data-testid="task-card-menu"]')) return false;
  if (active && active !== document.body && root && !root.contains(active)) return false;
  if (isEditableElement(active)) return false;
  return true;
}

function HostNewConversationShortcut({ active, rootRef, onTrigger }: {
  active: boolean;
  rootRef: RefObject<View | null>;
  onTrigger(): void;
}) {
  const scope = hooks!.useActionScope(SCOPE, { active });
  hooks!.useActionHandler(NEW_CONVERSATION_ACTION_ID, () => {
    if (!canTriggerNewConversationShortcut(rootRef.current)) return { handled: false as const };
    onTrigger();
  }, { scope });
  return null;
}

/**
 * 看板内监听「新建对话」快捷键（默认 Shift+N）：
 * - 新版宿主优先走宿主可改键的 action/keybinding；
 * - 旧版宿主或无宿主动作注册时自动降级到 document 键盘监听。
 */
export function NewConversationShortcutHandler({ active, rootRef, onTrigger }: {
  active: boolean;
  rootRef: RefObject<View | null>;
  onTrigger(): void;
}) {
  const hostReady = useNewConversationShortcutReady() && hooks !== null;

  useEffect(() => {
    if (hostReady || !active || Platform.OS !== "web" || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || !event.shiftKey) return;
      if (event.code !== "KeyN" && event.key.toLowerCase() !== "n") return;
      if (!canTriggerNewConversationShortcut(rootRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onTrigger();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [hostReady, active, rootRef, onTrigger]);

  return hostReady ? createElement(HostNewConversationShortcut, { active, rootRef, onTrigger }) : null;
}
