import type { ToastApi } from "@getpaseo/plugin/client/ui";

/**
 * Plus 删除对话的轻量跨模块同步桥。
 *
 * 刻意不导入 `client/tasks/data/`，保证主客户端包（`index.client.tsx`）不会
 * 把庞大的看板数据层打进首包；当看板 chunk 加载后通过监听器订阅即可实现即时同步。
 */
export interface DeletedAgentsEvent {
  deletedIds: readonly string[];
  detachedIds: readonly string[];
}

type DeletedAgentsListener = (event: DeletedAgentsEvent) => void;

const listeners = new Set<DeletedAgentsListener>();
let sharedChatToast: Pick<ToastApi, "show" | "error"> | null = null;

/** 订阅永久删除成功事件（由看板数据层注册）。返回取消订阅函数。 */
export function registerDeletedAgentsListener(listener: DeletedAgentsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 通知已挂载的看板存储：立刻移除已删会话并刷新解绑后的子任务父链接。 */
export function notifyDeletedAgents(deletedIds: readonly string[], detachedIds: readonly string[] = []): void {
  if (deletedIds.length === 0 && detachedIds.length === 0) return;
  const event: DeletedAgentsEvent = { deletedIds, detachedIds };
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // 单个监听器异常不应阻断其余同步。
    }
  }
}

/** 记录当前宿主环境的 Toast 实例，供命令面板与斜杠命令等非组件上下文使用。 */
export function setPlusChatToast(toast: Pick<ToastApi, "show" | "error"> | null): void {
  sharedChatToast = toast;
}

export function getPlusChatToast(): Pick<ToastApi, "show" | "error"> | null {
  return sharedChatToast;
}
