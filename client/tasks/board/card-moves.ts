import { taskOperationIssue } from "../availability";
import { archivable, readKey, remoteCard, remoteUnarchiveBlocked, searchMessageKey, type LaneId, type TaskCard } from "../model";
import type { BoardController } from "./use-board";

export function canArchiveCard(card: TaskCard): boolean {
  // Provider 子任务通过插件标记归档，不走普通对话的 daemon 归档接口。
  return !card.subagent && archivable(card) && card.host?.online !== false && !taskOperationIssue(card, "archive");
}

function canContinue(board: BoardController, card: TaskCard): boolean {
  if (card.lane === "done") return true;
  // 失败必须先显式处理，不允许用跟进标记遮住错误。
  return card.lane === "review" && card.status === "unread" && !!card.readable && board.read.available && !taskOperationIssue(card, "read");
}

// 只接受有对应操作的移动。待输入里只有手动标记的对话可以拖出。
export function moveAction(board: BoardController, card: TaskCard, to: LaneId): (() => void) | undefined {
  if (card.lane === to || card.host?.online === false || card.subagent) return;
  if (board.archive.pending(card.id, card.host) || board.unarchive.pending(card.id, card.host)) return;
  const local = !remoteCard(card);
  if (local && (board.read.pending(readKey(card)) || board.unread.pending(card.id))) return;
  if (card.lane === "archived") {
    if (card.archived !== "agent" || !board.unarchive.availableOn(card.host)
      || remoteUnarchiveBlocked(card) || taskOperationIssue(card, "unarchive")) return;
    if (to === "done") return () => board.unarchive.press(card.id, card.host);
    if (!local || (to !== "review" && to !== "needs_input")) return;
    return () => board.unarchive.press(card.id, card.host, (restored) => {
      // 恢复期间可能已开始新一轮，不能用拖动时的意图覆盖新的消息、审批或失败。
      if (to === "needs_input") {
        if (canContinue(board, restored) && restored.timing.lastUserMessageAt === card.timing.lastUserMessageAt) {
          board.setContinuation(restored, true);
        }
      } else if (restored.lane === "done") board.unread.press(restored);
    });
  }
  if (card.lane !== "review" && card.lane !== "done" && !card.awaitingNextMessage) return;
  if (to === "archived" && board.showArchived && canArchiveCard(card)) return () => board.archive.press(card.id, card.host);
  if (!local || card.archived) return;
  if (to === "needs_input" && canContinue(board, card)) return () => board.setContinuation(card, true);
  if (to === "review") return () => board.unread.press(card);
  if (to === "done" && card.awaitingNextMessage) return () => board.setContinuation(card, false);
  if (to === "done" && card.readable && board.read.available && !taskOperationIssue(card, "read")) return () => board.read.press(card);
}

const destinations = ["needs_input", "review", "done", "archived"] as const;
const laneSelector = destinations.map(id => `[data-testid="lane-${id}"]`).join(",");

/** 只接收本看板内发起的拖动。用 DOM 原生事件，避免 React Native Web 过滤拖放属性。 */
export function bindCardMoves(root: HTMLElement, current: () => BoardController, accent: string) {
  let drag: { key: string; from: LaneId } | undefined;
  let highlighted: HTMLElement | null = null;
  function highlight(lane: HTMLElement | null) {
    if (highlighted === lane) return;
    if (highlighted) {
      highlighted.style.removeProperty("outline");
      highlighted.style.removeProperty("outline-offset");
    }
    highlighted = lane;
    if (lane) {
      lane.style.outline = `2px solid ${accent}`;
      lane.style.outlineOffset = "-2px";
    }
  }
  function clear() {
    drag = undefined;
    highlight(null);
  }
  function start(event: DragEvent) {
    clear();
    const source = event.target as HTMLElement;
    const key = source.dataset?.boardCard;
    if (!key || !event.dataTransfer) return;
    const board = current();
    const from = destinations.find(id => source.closest(`[data-testid="lane-${id}"]`));
    const card = from && board.lanes[from].cards.find(item => searchMessageKey(item) === key);
    if (!board.visible || !card || !destinations.some(id => moveAction(board, card, id))) {
      event.preventDefault();
      return;
    }
    drag = { key, from: card.lane };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-better-paseo-card", "move");
  }
  function over(event: DragEvent) {
    if (!drag) return;
    const lane = (event.target as Element).closest<HTMLElement>(laneSelector);
    const to = destinations.find(id => lane?.dataset.testid === `lane-${id}`);
    // 拖动期间卡片可能开始执行、换主机或被筛掉。松手时重新查当前列表，不能执行旧回调。
    const board = current();
    const key = drag.key;
    const card = to && board.visible ? board.lanes[drag.from].cards.find(item => searchMessageKey(item) === key) : undefined;
    const action = card && to && moveAction(board, card, to);
    highlight(action ? lane : null);
    if (action) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    }
    if (event.type === "drop") {
      clear();
      action?.();
    }
  }
  function leave(event: DragEvent) {
    if (!highlighted?.contains(event.relatedTarget as Node | null)) highlight(null);
  }
  root.addEventListener("dragstart", start);
  root.addEventListener("dragover", over);
  root.addEventListener("dragleave", leave);
  root.addEventListener("drop", over);
  root.ownerDocument.addEventListener("dragend", clear);
  return () => {
    clear();
    root.removeEventListener("dragstart", start);
    root.removeEventListener("dragover", over);
    root.removeEventListener("dragleave", leave);
    root.removeEventListener("drop", over);
    root.ownerDocument.removeEventListener("dragend", clear);
  };
}
