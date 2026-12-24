import { expect, it, vi } from "vitest";
import { moveAction } from "../../client/tasks/board/card-moves";
import { rememberCollapsed, rememberSingleLane } from "../../client/tasks/board/params";
import { enterBoardMode, leaveBoardMode } from "../../client/tasks/board/workspace-sidebar";
import type { BoardController } from "../../client/tasks/board/use-board";
import type { TaskCard } from "../../client/tasks/model";
import { sampleCards } from "../../client/tasks/sample-cards";

const done = sampleCards().find((card) => card.lane === "done")!;

function fixture() {
  const queue = { pending: () => false };
  const setContinuation = vi.fn();
  const restore = vi.fn();
  const board = {
    read: { ...queue, available: true }, unread: queue, archive: queue,
    unarchive: { ...queue, availableOn: () => true, press: restore },
    setContinuation,
  } as unknown as BoardController;
  return { board, setContinuation, restore };
}

it("本机已完成对话拖入待输入再拖回，只切换跟进标记", () => {
  const { board, setContinuation } = fixture();
  const marked: TaskCard = { ...done, lane: "needs_input", awaitingNextMessage: true };
  moveAction(board, done, "needs_input")!();
  moveAction(board, marked, "done")!();
  expect(setContinuation.mock.calls).toEqual([[done, true], [marked, false]]);
});

it("不能把其他主机、失败或运行中的卡片拖入待输入，也不能拖走真实审批", () => {
  const { board } = fixture();
  const remote = { ...done, host: { id: "other", label: "Other", local: false, online: true } };
  expect(moveAction(board, remote, "needs_input")).toBeUndefined();
  expect(moveAction(board, { ...done, lane: "review", status: "failed" }, "needs_input")).toBeUndefined();
  expect(moveAction(board, { ...done, lane: "running", status: "running" }, "needs_input")).toBeUndefined();
  expect(moveAction(board, { ...done, lane: "needs_input", status: "needs_input" }, "done")).toBeUndefined();
});

it.each([true, false])("归档恢复期间有新消息时不覆盖新状态（有新消息：%s）", (changed) => {
  const { board, setContinuation, restore } = fixture();
  // 模拟拖动后、守护进程回报恢复成功前，用户已在别处继续同一对话。
  const archived: TaskCard = { ...done, lane: "archived", archived: "agent" };
  const restored = changed ? { ...done, timing: { ...done.timing, lastUserMessageAt: "2030-01-01T00:00:00Z" } } : done;
  moveAction(board, archived, "needs_input")!();
  expect(setContinuation).not.toHaveBeenCalled();
  restore.mock.calls[0]![2](restored);
  expect(setContinuation.mock.calls).toEqual(changed ? [] : [[restored, true]]);
});

it("重连后按主机恢复单泳道，退出后保留手工折叠选择", async () => {
  rememberCollapsed("local", ["review"]);
  rememberSingleLane("local", "running");
  vi.resetModules();
  const reloaded = await import("../../client/tasks/board/params");
  expect(reloaded.rememberedSingleLane("local")).toBe("running");
  expect(reloaded.rememberedSingleLane("other")).toBeNull();
  reloaded.rememberSingleLane("local", null);
  expect(reloaded.rememberedSingleLane("local")).toBeNull();
  expect(reloaded.rememberedCollapsed("local")).toEqual(["review"]);
});

it("离开时只恢复当前看板自己收起的工作区侧栏", () => {
  let expanded = true;
  const click = vi.fn(() => { expanded = !expanded; });
  vi.stubGlobal("document", { querySelector: (selector: string) =>
    selector.includes(`[aria-expanded="${expanded}"]`) ? { click } : null });
  enterBoardMode("local");
  leaveBoardMode("other");
  expect(expanded).toBe(false);
  leaveBoardMode("local");
  expect(expanded).toBe(true);
  expanded = false;
  enterBoardMode("local");
  leaveBoardMode("local");
  expect(click).toHaveBeenCalledTimes(2);
});
