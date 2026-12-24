import { useEffect, useRef, type RefObject } from "react";
import { Platform, type View } from "react-native";
import type { TasksLanguage } from "../tasks/i18n";

/** 与 macOS Launcher 保持一致：单次按住时长、连续两次松开间隔的上限（毫秒）。 */
export const DOUBLE_OPTION_MS = 350;

export function newConversationShortcutHint(language: TasksLanguage): string {
  return language === "zh" ? "双击 Option" : "Double Option";
}

export function newConversationShortcutBadge(): string {
  return "⌥⌥";
}

function isEditableOrControl(node: Element | null): boolean {
  if (!node) return false;
  const element = node as HTMLElement;
  // 卡片本身有 data-bctaskcard，允许在选中卡片时双击 Option 呼出快速入口。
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

/** 判断当前焦点状态是否允许通过双击 Option 呼出「新建对话」悬浮框。 */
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
 * macOS 将左右 Option 映射为 AltLeft / AltRight。只在第二次松开时触发，
 * 从而可在任一按住期间取消 Option + 字母、快捷键或鼠标组合，不拦截普通输入。
 */
export function NewConversationShortcutHandler({ active, rootRef, onTrigger }: {
  active: boolean;
  rootRef: RefObject<View | null>;
  onTrigger(): void;
}) {
  const triggerRef = useRef(onTrigger);
  triggerRef.current = onTrigger;

  useEffect(() => {
    if (!active || Platform.OS !== "web") return;
    const target: EventTarget | undefined = typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? window
      : (typeof document !== "undefined" ? document : undefined);
    if (!target) return;

    let pressed: { code: string; at: number } | undefined;
    let lastRelease: number | undefined;
    let delayed: ReturnType<typeof setTimeout> | undefined;
    const reset = () => {
      if (delayed !== undefined) clearTimeout(delayed);
      delayed = undefined;
      pressed = undefined;
      lastRelease = undefined;
    };
    const onKey = (raw: Event) => {
      const event = raw as KeyboardEvent;
      const option = event.code === "AltLeft" || event.code === "AltRight" || event.key === "Alt";
      if (!option || event.isComposing || event.repeat || event.defaultPrevented
        || event.ctrlKey || event.shiftKey || event.metaKey || !canTriggerNewConversationShortcut(rootRef.current)) {
        return reset();
      }

      const now = Date.now();
      if (event.type === "keydown") {
        if (pressed) return reset(); // 左右键重叠或重复按下不算一次敲击。
        pressed = { code: event.code, at: now };
        return;
      }
      if (!pressed || pressed.code !== event.code || event.altKey || now - pressed.at > DOUBLE_OPTION_MS) {
        return reset();
      }
      pressed = undefined;
      if (lastRelease !== undefined && now - lastRelease <= DOUBLE_OPTION_MS) {
        reset();
        event.preventDefault();
        event.stopImmediatePropagation();
        // 浏览器里打开的看板也可能收到系统手势。给原生面板一个接管焦点的机会；
        // 页面失焦、用户继续打字或组件卸载时取消，避免同时打开两份输入框。
        const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
        if (/Macintosh/.test(ua) && !/Electron\//.test(ua) && typeof document.hasFocus === "function") {
          delayed = setTimeout(() => {
            delayed = undefined;
            if (document.hasFocus() && canTriggerNewConversationShortcut(rootRef.current)) triggerRef.current();
          }, 120);
        } else {
          triggerRef.current();
        }
      } else {
        lastRelease = now;
      }
    };

    // 失焦时可能根本收不到 keyup。重新激活看板必须从第一次按下算起。
    const interrupts = ["blur", "pointerdown", "wheel", "compositionstart", "visibilitychange"];
    target.addEventListener("keydown", onKey, true);
    target.addEventListener("keyup", onKey, true);
    for (const type of interrupts) target.addEventListener(type, reset, true);
    return () => {
      reset();
      target.removeEventListener("keydown", onKey, true);
      target.removeEventListener("keyup", onKey, true);
      for (const type of interrupts) target.removeEventListener(type, reset, true);
    };
  }, [active, rootRef]);

  return null;
}
