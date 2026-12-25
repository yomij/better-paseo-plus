import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Plus 删除对话前后端共享契约与状态判定。
 *
 * 上下游链路：
 * - 服务端 `server/plus/delete-chat.ts` 实现预检（inspect）与执行（execute），
 *   并在删除前强制复查实时运行态与子任务树状态；
 * - 客户端 `client/plus/delete-chat-flow.ts`、看板卡片菜单及 Paseo 普通对话页入口
 *   统一调用这两个 RPC，保证所有入口行为和保护边界一致。
 */

export const deleteChatScopeSchema = z.enum(["self", "tree"]);
export type DeleteChatScope = z.output<typeof deleteChatScopeSchema>;

export const deleteChatInspectBlockedReasonSchema = z.enum([
  "running",
  "not_found",
  "background",
  "unsupported",
]);
export type DeleteChatInspectBlockedReason = z.output<typeof deleteChatInspectBlockedReasonSchema>;

export const deleteChatExecuteBlockedReasonSchema = z.enum([
  "running",
  "running_subtasks",
  "not_found",
  "background",
  "unsupported",
]);
export type DeleteChatExecuteBlockedReason = z.output<typeof deleteChatExecuteBlockedReasonSchema>;

/** 用于判断是否处于「运行中（禁止删除）」的最小 Agent 快照字段。 */
export interface DeleteChatRunningCheckInput {
  status: string;
  archivedAt?: string | null;
  pendingPermissionCount?: number;
  attentionReason?: string | null;
  lastUserMessageAt?: string | null;
  hasActiveTurn?: boolean;
}

/**
 * 判断一个 Paseo Agent 当前是否处于「运行中」而不能被删除。
 *
 * 与看板 `classifyAgent` 保持同一语义边界：
 * - 已归档（`archivedAt` 非空）：允许删除；
 * - 待输入（有待处理权限/提问或 `attentionReason === "permission"`）：允许删除；
 * - 失败（`status === "error"` 或 `attentionReason === "error"`）：允许删除；
 * - 运行中（`status === "running"`）：禁止删除；
 * - 初始化中（`status === "initializing"`）：仅在「恢复已有历史且无活跃回合」时放行，
 *   新建启动中的会话禁止删除；
 * - 其余空闲/已关闭会话：若仍存在未结束的 `activeTurn` 则保守拦截，否则允许删除。
 */
export function isAgentRunningForDelete(input: DeleteChatRunningCheckInput): boolean {
  if (input.archivedAt) return false;
  if ((input.pendingPermissionCount ?? 0) > 0 || input.attentionReason === "permission") return false;
  if (input.status === "error" || input.attentionReason === "error") return false;
  if (input.status === "running") return true;
  if (input.status === "initializing") {
    const restoring = Boolean(input.lastUserMessageAt) && !input.hasActiveTurn;
    return !restoring;
  }
  return Boolean(input.hasActiveTurn);
}

const agentIdInput = z
  .string()
  .trim()
  .min(1)
  .max(256);

/**
 * 删除对话前预检：读取目标会话的最新实时状态以及同归档维度的 Paseo 子任务树，
 * 告知前端该对话是否可删、有多少子任务、是否有子任务仍在运行。
 */
export const plusDeleteChatInspectRpc = defineRpc({
  name: "plus.delete-chat.inspect",
  input: z.object({
    agentId: agentIdInput,
  }),
  output: z.object({
    ok: z.boolean(),
    deletable: z.boolean(),
    blockedReason: deleteChatInspectBlockedReasonSchema.nullable(),
    title: z.string().nullable(),
    archived: z.boolean(),
    // Total direct + transitive Paseo descendants (excluding hidden background helpers).
    subtaskCount: z.number().int().nonnegative(),
    // Direct Paseo children under the target agent (detached when scope is "self").
    directSubtaskCount: z.number().int().nonnegative(),
    // Number of Paseo descendants currently running.
    runningSubtaskCount: z.number().int().nonnegative(),
    // True only when the target is deletable and zero descendants are running.
    canDeleteTree: z.boolean(),
    error: z.string().nullable(),
  }),
});

export type DeleteChatInspectResult = z.output<typeof plusDeleteChatInspectRpc.output>;

/**
 * 执行永久删除对话（只删除 Paseo 会话记录，保留工作区与磁盘文件）。
 * - `scope: "self"`：先将直接 Paseo 子任务解除父子关联，再删除目标会话；
 * - `scope: "tree"`：校验整棵子任务树均未运行后，按后序（先子后父）逐个永久删除。
 */
export const plusDeleteChatExecuteRpc = defineRpc({
  name: "plus.delete-chat.execute",
  input: z.object({
    agentId: agentIdInput,
    scope: deleteChatScopeSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    deletedIds: z.array(z.string()),
    detachedIds: z.array(z.string()),
    blockedReason: deleteChatExecuteBlockedReasonSchema.nullable(),
    runningSubtaskCount: z.number().int().nonnegative(),
    error: z.string().nullable(),
  }),
});

export type DeleteChatExecuteResult = z.output<typeof plusDeleteChatExecuteRpc.output>;
