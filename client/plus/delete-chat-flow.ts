import { Alert, Platform } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ToastApi } from "@getpaseo/plugin/client/ui";
import { confirmDialog } from "../components/confirm-dialog";
import type { SettingsLanguage } from "../i18n/settings-strings";
import {
  plusDeleteChatExecuteRpc,
  plusDeleteChatInspectRpc,
  type DeleteChatExecuteResult,
  type DeleteChatInspectResult,
  type DeleteChatScope,
} from "../../shared/plus/delete-chat-rpc";
import { deleteChatStrings } from "./delete-chat-strings";
import { getPlusChatToast, notifyDeletedAgents } from "./delete-chat-sync";
import { askDeleteScopeOnWeb } from "./delete-chat-web-dialog";

export type DeleteChatRequestedScope = DeleteChatScope | "ask";

export interface DeleteChatRpcInvoker {
  inspect(input: { agentId: string }): Promise<DeleteChatInspectResult>;
  execute(input: { agentId: string; scope: DeleteChatScope }): Promise<DeleteChatExecuteResult>;
}

export interface RunDeleteChatFlowOptions {
  agentId: string;
  fallbackTitle?: string | null;
  preferredScope?: DeleteChatRequestedScope;
  language: SettingsLanguage;
  rpc: DeleteChatRpcInvoker;
  toast?: Pick<ToastApi, "show" | "error"> | null;
  theme?: PluginTheme;
  /** 测试可注入自定义二次确认弹窗。 */
  confirm?: (input: { title: string; message: string; confirmLabel: string; cancelLabel: string; destructive: boolean }) => Promise<boolean>;
  /** 测试可注入自定义三选一范围弹窗。 */
  chooseScope?: (input: {
    title: string;
    message: string;
    cancelLabel: string;
    onlyLabel: string;
    treeLabel: string;
    theme?: PluginTheme;
  }) => Promise<DeleteChatScope | null>;
}

/** 解析 `/bp-delete` 命令参数：空参数弹窗询问，`self/only` 仅删当前，`tree/all` 连同子任务删除。 */
export function parseDeleteSlashArgs(args: string): DeleteChatRequestedScope | null {
  const normalized = args.trim().toLowerCase();
  if (!normalized) return "ask";
  if (normalized === "self" || normalized === "only" || normalized === "仅当前") return "self";
  if (normalized === "tree" || normalized === "all" || normalized === "全部" || normalized === "子任务") return "tree";
  return null;
}

function defaultConfirm(input: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive: boolean;
}): Promise<boolean> {
  if (Platform.OS === "web") {
    return confirmDialog(input);
  }
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      input.title,
      input.message,
      [
        { text: input.cancelLabel, style: "cancel", onPress: () => resolve(false) },
        { text: input.confirmLabel, style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

function defaultChooseScope(input: {
  title: string;
  message: string;
  cancelLabel: string;
  onlyLabel: string;
  treeLabel: string;
  theme?: PluginTheme;
}): Promise<DeleteChatScope | null> {
  if (Platform.OS === "web") {
    return askDeleteScopeOnWeb(input);
  }
  return new Promise<DeleteChatScope | null>((resolve) => {
    Alert.alert(
      input.title,
      input.message,
      [
        { text: input.cancelLabel, style: "cancel", onPress: () => resolve(null) },
        { text: input.onlyLabel, style: "destructive", onPress: () => resolve("self") },
        { text: input.treeLabel, style: "destructive", onPress: () => resolve("tree") },
      ],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}

function createRpcAdapter(
  call: <TInput, TOutput>(contract: unknown, input: TInput) => Promise<TOutput>,
): DeleteChatRpcInvoker {
  return {
    inspect: (input) => call(plusDeleteChatInspectRpc, input),
    execute: (input) => call(plusDeleteChatExecuteRpc, input),
  };
}

/** 将 `client.rpc` 包装成 `DeleteChatRpcInvoker`。 */
export function deleteChatRpcFromClient(
  rpc: (contract: never, input: never) => Promise<unknown>,
): DeleteChatRpcInvoker {
  return createRpcAdapter((contract, input) => rpc(contract as never, input as never) as Promise<never>);
}

function notifyError(toast: Pick<ToastApi, "show" | "error"> | null | undefined, message: string): void {
  const active = toast ?? getPlusChatToast();
  if (active) {
    active.error(message);
    return;
  }
  console.error(`[better-paseo] ${message}`);
}

function notifySuccess(toast: Pick<ToastApi, "show" | "error"> | null | undefined, message: string): void {
  const active = toast ?? getPlusChatToast();
  active?.show(message);
}

const inFlightDeletes = new Set<string>();

/**
 * 统一的「永久删除对话」交互编排入口（看板菜单与普通对话页共用）：
 * 1. 去重同一会话的并发删除请求；
 * 2. 先调用服务端 `plus.delete-chat.inspect` 核验实时运行状态与子任务树；
 * 3. 根据子任务情况弹出对应确认或范围选择弹窗；
 * 4. 调用 `plus.delete-chat.execute` 执行删除，立刻同步本地看板缓存并弹出结果反馈。
 */
export async function runDeleteChatFlow(options: RunDeleteChatFlowOptions): Promise<boolean> {
  const { agentId, language, rpc } = options;
  if (inFlightDeletes.has(agentId)) return false;
  inFlightDeletes.add(agentId);

  const strings = deleteChatStrings(language);
  const confirm = options.confirm ?? defaultConfirm;
  const chooseScope = options.chooseScope ?? defaultChooseScope;

  try {
    const inspect = await rpc.inspect({ agentId });
    if (!inspect.ok) {
      notifyError(options.toast, strings.deleteFailed(inspect.error ?? "Unknown error"));
      return false;
    }

    if (!inspect.deletable) {
      switch (inspect.blockedReason) {
        case "running":
          notifyError(options.toast, strings.blockedRunning);
          break;
        case "not_found":
          notifyDeletedAgents([agentId]);
          notifyError(options.toast, strings.blockedNotFound);
          break;
        case "background":
          notifyError(options.toast, strings.blockedBackground);
          break;
        case "unsupported":
          notifyError(options.toast, strings.blockedUnsupported);
          break;
        default:
          notifyError(options.toast, strings.deleteFailed(inspect.error ?? "Cannot delete this chat."));
      }
      return false;
    }

    const title = (inspect.title?.trim() || options.fallbackTitle?.trim() || strings.untitled);
    const preferred = options.preferredScope ?? "ask";
    let scope: DeleteChatScope;

    if (preferred === "tree") {
      if (!inspect.canDeleteTree) {
        notifyError(options.toast, strings.blockedRunningSubtasks(Math.max(1, inspect.runningSubtaskCount)));
        return false;
      }
      const confirmed = await confirm({
        title: inspect.subtaskCount > 0 ? strings.confirmDeleteTreeTitle : strings.confirmDeleteTitle,
        message: inspect.subtaskCount > 0
          ? strings.confirmDeleteTreeMessage(title, inspect.subtaskCount)
          : strings.confirmDeleteSimpleMessage(title),
        confirmLabel: inspect.subtaskCount > 0 ? strings.confirmDeleteTreeButton : strings.confirmDeleteButton,
        cancelLabel: strings.cancel,
        destructive: true,
      });
      if (!confirmed) return false;
      scope = "tree";
    } else if (preferred === "self") {
      const hasSubtasks = inspect.subtaskCount > 0;
      const confirmed = await confirm({
        title: hasSubtasks ? strings.confirmDeleteOnlyTitle : strings.confirmDeleteTitle,
        message: hasSubtasks
          ? strings.confirmDeleteOnlyMessage(title, inspect.subtaskCount, inspect.runningSubtaskCount)
          : strings.confirmDeleteSimpleMessage(title),
        confirmLabel: hasSubtasks ? strings.confirmDeleteOnlyButton : strings.confirmDeleteButton,
        cancelLabel: strings.cancel,
        destructive: true,
      });
      if (!confirmed) return false;
      scope = "self";
    } else if (inspect.subtaskCount > 0 && inspect.canDeleteTree) {
      const picked = await chooseScope({
        title: strings.chooseScopeTitle,
        message: strings.chooseScopeMessage(title, inspect.subtaskCount),
        cancelLabel: strings.cancel,
        onlyLabel: strings.chooseOnlyButton,
        treeLabel: strings.chooseTreeButton(inspect.subtaskCount),
        theme: options.theme,
      });
      if (!picked) return false;
      scope = picked;
    } else {
      const hasSubtasks = inspect.subtaskCount > 0;
      const confirmed = await confirm({
        title: hasSubtasks ? strings.confirmDeleteOnlyTitle : strings.confirmDeleteTitle,
        message: hasSubtasks
          ? strings.confirmDeleteOnlyMessage(title, inspect.subtaskCount, inspect.runningSubtaskCount)
          : strings.confirmDeleteSimpleMessage(title),
        confirmLabel: hasSubtasks ? strings.confirmDeleteOnlyButton : strings.confirmDeleteButton,
        cancelLabel: strings.cancel,
        destructive: true,
      });
      if (!confirmed) return false;
      scope = "self";
    }

    const executed = await rpc.execute({ agentId, scope });
    if (executed.deletedIds.length > 0 || executed.detachedIds.length > 0) {
      notifyDeletedAgents(executed.deletedIds, executed.detachedIds);
    }

    if (!executed.ok) {
      if (executed.deletedIds.length > 0 || executed.detachedIds.length > 0) {
        const detail = executed.blockedReason === "running"
          ? strings.blockedRunning
          : executed.error ?? "Unknown error";
        notifyError(options.toast, strings.deletePartialFailed(executed.deletedIds.length, executed.detachedIds.length, detail));
        return false;
      }
      switch (executed.blockedReason) {
        case "running":
          notifyError(options.toast, strings.blockedRunning);
          break;
        case "running_subtasks":
          notifyError(options.toast, strings.blockedRunningSubtasks(Math.max(1, executed.runningSubtaskCount)));
          break;
        case "not_found":
          notifyDeletedAgents([agentId]);
          notifyError(options.toast, strings.blockedNotFound);
          break;
        case "background":
          notifyError(options.toast, strings.blockedBackground);
          break;
        case "unsupported":
          notifyError(options.toast, strings.blockedUnsupported);
          break;
        default:
          notifyError(options.toast, strings.deleteFailed(executed.error ?? "Unknown error"));
      }
      return false;
    }

    const deletedSubtasks = Math.max(0, executed.deletedIds.length - 1);
    if (scope === "tree" && deletedSubtasks > 0) {
      notifySuccess(options.toast, strings.deletedTreeSuccess(title, deletedSubtasks));
    } else if (executed.detachedIds.length > 0) {
      notifySuccess(options.toast, strings.deletedSelfDetachedSuccess(title, executed.detachedIds.length));
    } else {
      notifySuccess(options.toast, strings.deletedSuccess(title));
    }
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    notifyError(options.toast, strings.deleteFailed(detail));
    return false;
  } finally {
    inFlightDeletes.delete(agentId);
  }
}
