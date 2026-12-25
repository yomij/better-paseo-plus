import { remoteCard, turnRunning, type TaskCard } from "../tasks/model";

/**
 * 看板卡片删除能力纯判定模块（仅在 Tasks chunk 内使用，避免主客户端首包引入看板模型）。
 *
 * 判断看板卡片自身是否正处于运行中（不含仅因等待子任务而留在 running 泳道的情况）。
 * 兼容子代理归并模式：若父卡片自身仍在运行、同时因高优子任务（待审批/失败）上浮到其他泳道，
 * 此时 `bubbledFromChild === true` 且自身 `stoppable === true` 且 `permission === null`，
 * 仍视为运行中并禁止删除。
 */
export function cardOwnTurnRunning(
  card: Pick<TaskCard, "lane" | "waitingOnSubtasks" | "bubbledFromChild" | "stoppable" | "permission" | "archived">,
): boolean {
  if (card.archived) return false;
  if (turnRunning(card)) return true;
  return card.bubbledFromChild === true && card.stoppable === true && card.permission === null;
}

/** 看板卡片是否允许展示「删除对话」入口：仅限本机、真实 Paseo 会话且自身未运行。 */
export function canDeleteTaskCard(
  card: Pick<TaskCard, "host" | "subagent" | "lane" | "waitingOnSubtasks" | "bubbledFromChild" | "stoppable" | "permission" | "archived">,
): boolean {
  if (remoteCard(card)) return false;
  if (card.subagent) return false;
  return !cardOwnTurnRunning(card);
}

/** 统计看板卡片上挂载的 Paseo 子任务数量及是否存在运行中子任务（跳过 Provider 会话内子代理）。 */
export function cardPaseoSubtaskSummary(card: Pick<TaskCard, "children">): { count: number; hasRunning: boolean } {
  let count = 0;
  let hasRunning = false;
  for (const child of card.children) {
    if (child.kind === "provider") continue;
    count += 1;
    if (child.status === "running") hasRunning = true;
  }
  return { count, hasRunning };
}
