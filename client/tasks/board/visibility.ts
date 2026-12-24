import { useEffect, useState, type RefObject } from "react";
import { AppState, Platform } from "react-native";
import { enterBoardMode, leaveBoardMode } from "./workspace-sidebar";
import { createTaskClock, type TaskClock } from "../cards/clock";

/**
 * Whether the board is on screen. The host keeps hidden panes and screens
 * mounted, so the clock and the skeleton's breathing stop on this, not on
 * unmount. Web: the page is visible and the board's node intersects the
 * viewport (a hidden pane is `display: none`). Native: the app is active;
 * a native stack screen covered by another one cannot be told apart.
 *
 * `compact` selects the layout drawn (phone or desktop): each draws its own root
 * node, so a switch (the host's sidebar folded) watches the new node. The old
 * one has left the page, and watching it read as hidden, which stopped the
 * clock and the board's keys.
 */
export function useBoardVisible(rootRef: RefObject<unknown>, compact: boolean, boardHost: string | null): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (Platform.OS === "web") return watchWeb(rootRef.current, setVisible, compact ? null : boardHost);
    if (!AppState?.addEventListener) return;
    setVisible(AppState.currentState === undefined || AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", (state) => setVisible(state === "active"));
    return () => subscription.remove();
  }, [rootRef, compact, boardHost]);
  return visible;
}

export function watchWeb(node: unknown, set: (visible: boolean) => void, boardHost: string | null): (() => void) | undefined {
  if (typeof document === "undefined") return;
  let pageVisible = document.visibilityState !== "hidden";
  let onScreen = true;
  let entered = false;
  let disposed = false;
  const update = () => set(pageVisible && onScreen);
  const onPage = () => {
    pageVisible = document.visibilityState !== "hidden";
    update();
  };
  document.addEventListener("visibilitychange", onPage);
  let observer: IntersectionObserver | null = null;
  if (typeof IntersectionObserver === "function" && typeof Element !== "undefined" && node instanceof Element) {
    observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (disposed || !entry) return;
      onScreen = entry.isIntersecting;
      // 宿主会保留隐藏的看板。只有切换页面才切换模式，窗口失焦、数据刷新都不重置手动选择。
      if (boardHost && onScreen !== entered) {
        entered = onScreen;
        if (entered) enterBoardMode(boardHost);
        else leaveBoardMode(boardHost);
      }
      update();
    });
    observer.observe(node);
  }
  update();
  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", onPage);
    observer?.disconnect();
    if (boardHost && entered) leaveBoardMode(boardHost);
  };
}

/**
 * The board's one clock: ticks once a second while visible, and catches up
 * when shown again. The board holds it, never its time, so a tick re-renders
 * only what reads the time (`useTime`), not the board, its lanes or lists.
 */
export function useBoardClock(visible: boolean): TaskClock {
  const [clock] = useState(() => createTaskClock());
  useEffect(() => {
    if (!visible) return;
    clock.tick();
    const timer = setInterval(clock.tick, 1000);
    return () => clearInterval(timer);
  }, [clock, visible]);
  return clock;
}
