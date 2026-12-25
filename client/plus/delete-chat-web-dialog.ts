import { Platform } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { DeleteChatScope } from "../../shared/plus/delete-chat-rpc";

export interface DeleteScopeDialogInput {
  title: string;
  message: string;
  cancelLabel: string;
  onlyLabel: string;
  treeLabel: string;
  theme?: PluginTheme;
}

interface Palette {
  surface: string;
  foreground: string;
  muted: string;
  border: string;
  control: string;
  danger: string;
  dangerText: string;
}

function resolvePalette(theme: PluginTheme | undefined, doc: Document): Palette {
  if (theme) {
    return {
      surface: theme.colors.surface1 || theme.colors.surface0,
      foreground: theme.colors.foreground,
      muted: theme.colors.foregroundMuted,
      border: theme.colors.border,
      control: theme.colors.surface2 || theme.colors.surface0,
      danger: theme.colors.statusDanger,
      dangerText: "#ffffff",
    };
  }
  const win = globalThis as {
    matchMedia?: (query: string) => { matches: boolean };
    getComputedStyle?: (el: Element) => { backgroundColor?: string };
  };
  let dark = false;
  try {
    const bg = doc.body && win.getComputedStyle ? win.getComputedStyle(doc.body).backgroundColor : "";
    const rgb = bg?.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (rgb) {
      const lum = (Number(rgb[1]) * 299 + Number(rgb[2]) * 587 + Number(rgb[3]) * 114) / 1000;
      dark = lum < 128;
    } else if (typeof win.matchMedia === "function") {
      dark = win.matchMedia("(prefers-color-scheme: dark)").matches;
    }
  } catch {
    dark = false;
  }
  return dark
    ? {
        surface: "#1c1c1e",
        foreground: "#f5f5f7",
        muted: "#a1a1aa",
        border: "#38383a",
        control: "#2c2c2e",
        danger: "#ef4444",
        dangerText: "#ffffff",
      }
    : {
        surface: "#ffffff",
        foreground: "#18181b",
        muted: "#71717a",
        border: "#e4e4e7",
        control: "#f4f4f5",
        danger: "#dc2626",
        dangerText: "#ffffff",
      };
}

/**
 * 在 Web / Electron 端弹出原生 top-layer `<dialog>`，让用户在一屏内选择
 * 「仅删除当前对话」「连同子任务一起删除」或「取消」。
 * 严格限定 `Platform.OS === "web"`，非 Web 端直接返回 `null`（由调用方走 `Alert.alert`）。
 */
export function askDeleteScopeOnWeb(input: DeleteScopeDialogInput): Promise<DeleteChatScope | null> {
  if (Platform.OS !== "web") return Promise.resolve(null);
  const doc = (globalThis as { document?: Document }).document;
  if (!doc || typeof doc.createElement !== "function" || !doc.body) {
    return Promise.resolve(null);
  }
  (doc.activeElement as HTMLElement | null | undefined)?.blur?.();

  const palette = resolvePalette(input.theme, doc);
  const dialog = doc.createElement("dialog") as HTMLDialogElement;
  const useNativeDialog = typeof dialog.showModal === "function";

  let hostContainer: HTMLElement;
  let cardElement: HTMLElement;
  if (useNativeDialog) {
    dialog.setAttribute("data-testid", "plus-delete-scope-dialog");
    Object.assign(dialog.style, {
      padding: "0",
      border: `1px solid ${palette.border}`,
      borderRadius: "12px",
      backgroundColor: palette.surface,
      color: palette.foreground,
      maxWidth: "420px",
      width: "calc(100vw - 32px)",
      boxShadow: "0 20px 50px rgba(0, 0, 0, 0.35)",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    });
    hostContainer = dialog;
    cardElement = dialog;
  } else {
    // 兼容不支持 HTMLDialogElement.showModal 的内嵌 WebView，回退为全屏遮罩层。
    const overlay = doc.createElement("div");
    overlay.setAttribute("data-testid", "plus-delete-scope-dialog");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483647",
      backgroundColor: "rgba(0, 0, 0, 0.45)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "16px",
    });
    const panel = doc.createElement("div");
    Object.assign(panel.style, {
      border: `1px solid ${palette.border}`,
      borderRadius: "12px",
      backgroundColor: palette.surface,
      color: palette.foreground,
      maxWidth: "420px",
      width: "100%",
      boxShadow: "0 20px 50px rgba(0, 0, 0, 0.35)",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    });
    overlay.appendChild(panel);
    hostContainer = overlay;
    cardElement = panel;
  }

  const body = doc.createElement("div");
  Object.assign(body.style, {
    padding: "20px 20px 16px",
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  });

  const heading = doc.createElement("div");
  heading.textContent = input.title;
  Object.assign(heading.style, {
    fontSize: "16px",
    fontWeight: "600",
    lineHeight: "1.35",
    color: palette.foreground,
  });

  const desc = doc.createElement("div");
  desc.textContent = input.message;
  Object.assign(desc.style, {
    fontSize: "13px",
    lineHeight: "1.5",
    color: palette.muted,
  });

  const footer = doc.createElement("div");
  Object.assign(footer.style, {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    marginTop: "8px",
  });

  const makeButton = (label: string, variant: "cancel" | "only" | "tree", testId: string): HTMLButtonElement => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.setAttribute("data-testid", testId);
    Object.assign(btn.style, {
      height: "36px",
      padding: "0 14px",
      borderRadius: "8px",
      fontSize: "13px",
      fontWeight: variant === "cancel" ? "500" : "600",
      cursor: "pointer",
      border: variant === "tree" ? "none" : `1px solid ${palette.border}`,
      backgroundColor: variant === "tree" ? palette.danger : palette.control,
      color: variant === "tree" ? palette.dangerText : variant === "only" ? palette.danger : palette.foreground,
      textAlign: "center",
    });
    return btn;
  };

  const onlyBtn = makeButton(input.onlyLabel, "only", "plus-delete-scope-self");
  const treeBtn = makeButton(input.treeLabel, "tree", "plus-delete-scope-tree");
  const cancelBtn = makeButton(input.cancelLabel, "cancel", "plus-delete-scope-cancel");

  footer.appendChild(onlyBtn);
  footer.appendChild(treeBtn);
  footer.appendChild(cancelBtn);
  body.appendChild(heading);
  body.appendChild(desc);
  body.appendChild(footer);
  cardElement.appendChild(body);
  doc.body.appendChild(hostContainer);

  return new Promise<DeleteChatScope | null>((resolve) => {
    let settled = false;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finish(null);
      }
    };
    const finish = (choice: DeleteChatScope | null) => {
      if (settled) return;
      settled = true;
      if (!useNativeDialog) doc.removeEventListener?.("keydown", onKeyDown);
      if (useNativeDialog) {
        try {
          if (dialog.open) dialog.close();
        } catch {
          // 忽略关闭时的重复状态错误。
        }
      }
      hostContainer.remove();
      resolve(choice);
    };

    onlyBtn.addEventListener("click", () => finish("self"));
    treeBtn.addEventListener("click", () => finish("tree"));
    cancelBtn.addEventListener("click", () => finish(null));
    if (useNativeDialog) {
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        finish(null);
      });
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) finish(null);
      });
      try {
        dialog.showModal();
        cancelBtn.focus();
      } catch {
        finish(null);
      }
    } else {
      hostContainer.addEventListener("click", (event) => {
        if (event.target === hostContainer) finish(null);
      });
      doc.addEventListener?.("keydown", onKeyDown);
      cancelBtn.focus();
    }
  });
}
