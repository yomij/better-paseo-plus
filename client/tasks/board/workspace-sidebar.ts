import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";

// 宿主每个窗口只有一个工作区侧栏。入口点击可能早于看板挂载，也可能复用原来的看板，
// 所以由入口和看板共享恢复责任，不能把它只存在某一次可见性回调里。
let restoreFor: string | null = null;

function sidebarButton(expanded: boolean) {
  if (typeof document === "undefined") return null;
  // Paseo 0.22.3 暂无公开开关 API；仅操作明确标记了展开状态的宿主按钮。
  return document.querySelector<HTMLElement>(`[data-testid="menu-button"][aria-expanded="${expanded}"]`);
}

export function enterBoardMode(hostId: string) {
  const button = sidebarButton(true);
  if (!button) return;
  restoreFor = hostId;
  button.click();
}

export function leaveBoardMode(hostId: string) {
  if (restoreFor !== hostId) return;
  restoreFor = null;
  sidebarButton(false)?.click();
}

export function foldOnBoardPress({ host, layout }: Pick<PluginSidebarItemProps, "host" | "layout">) {
  if (layout.platform === "web" && !layout.compact) enterBoardMode(host.id);
}
