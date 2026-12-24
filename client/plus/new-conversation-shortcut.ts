import { useEffect, useRef, type RefObject } from "react";
import { Platform, type View } from "react-native";
import type { TasksLanguage } from "../tasks/i18n";

/** 两次空格敲击的最大间隔（毫秒）：快速连按两下触发，长按重复或慢速单击均不误触。 */
export const DOUBLE_SPACE_MS = 350;

export function newConversationShortcutHint(language: TasksLanguage): string {
  return language === "zh" ? "双击空格" : "Double Space";
}

export function newConversationShortcutBadge(): string {
  return "␣␣";
}

function isEditableOrControl(node: Element | null): boolean {
  if (!node) return false;
  const element = node as HTMLElement;
  // 卡片本身有 data-bctaskcard，允许在选中卡片时双击空格呼出快速入口。
  if (element.hasAttribute?.("data-bctaskcard")) return false;
  if (
    element.tagName === "INPUT"
    || element.tagName === "TEXTAREA"
    || element.tagName === "SELECT"
    || element.tagName === "BUTTON"
    || element.isContentEditable
  ) {
    return true;
  }
  const role = element.getAttribute?.("role");
  if (role === "textbox" || role === "button" || role === "menuitem" || role === "switch") {
    return true;
  }
  return Boolean(element.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'));
}

/** 判断当前焦点状态是否允许通过双击空格呼出「新建对话」悬浮框。 */
export function canTriggerNewConversationShortcut(rootNode: unknown): boolean {
  if (Platform.OS !== "web" || typeof document === "undefined") return false;
  const root = rootNode as HTMLElement | null;
  const active = document.activeElement;
  if (root?.querySelector?.('[data-testid="task-card-menu"]')) return false;
  if (active && active !== document.body && root && !root.contains(active)) return false;
  if (isEditableOrControl(active)) return false;
  return true;
}

/**
 * 看板内监听「双击空格」快捷键：
 * - 在 capture 阶段监听，确保快速连按两次空格时抢在卡片单次空格预览前呼出悬浮框；
 * - 输入框打字、长按空格重复、携带修饰键、或中间夹杂其他按键时自动重置，绝不误触。
 */
export function NewConversationShortcutHandler({ active, rootRef, onTrigger }: {
  active: boolean;
  rootRef: RefObject<View | null>;
  onTrigger(): void;
}) {
  const lastSpaceAt = useRef(0);
  const triggerRef = useRef(onTrigger);
  triggerRef.current = onTrigger;

  useEffect(() => {
    lastSpaceAt.current = 0;
    if (!active || Platform.OS !== "web") return;
    const target: EventTarget | undefined = typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? window
      : (typeof document !== "undefined" ? document : undefined);
    if (!target) return;

    const onKeyDown = (rawEvent: Event) => {
      const event = rawEvent as KeyboardEvent;
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        lastSpaceAt.current = 0;
        return;
      }
      const isSpace = event.code === "Space" || event.key === " ";
      if (!isSpace) {
        lastSpaceAt.current = 0;
        return;
      }
      if (event.repeat || !canTriggerNewConversationShortcut(rootRef.current)) {
        lastSpaceAt.current = 0;
        return;
      }
      const now = Date.now();
      if (lastSpaceAt.current > 0 && now - lastSpaceAt.current <= DOUBLE_SPACE_MS) {
        lastSpaceAt.current = 0;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        triggerRef.current();
        return;
      }
      lastSpaceAt.current = now;
    };

    target.addEventListener("keydown", onKeyDown, true);
    return () => {
      lastSpaceAt.current = 0;
      target.removeEventListener("keydown", onKeyDown, true);
    };
  }, [active, rootRef]);

  return null;
}
