import { describe, expect, it, vi } from "vitest";
vi.mock("react-native", () => import("../../test/unit/helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: () => ({ status: "loading" }),
  useRpc: () => vi.fn().mockResolvedValue(undefined),
  usePaseo: () => ({}),
}));
import { autoExpandedSubtasks, collectMergedQuestions, sortSubtaskTree } from "../../client/plus/subtask-merge";
import { filterLanes, summarizeCountLanes } from "../../client/tasks/data";
import { hiddenSubtaskCount } from "../../client/tasks/board/use-board";
import { createDeviceTasksStore, deviceBoardPreferences } from "../../client/tasks/device-store";
import { DEFAULT_OPEN_TASKS_SHORTCUT } from "../../client/tasks/shortcut-model";
import { DEFAULT_SUBTASKS_MERGED } from "../../client/tasks/device-preferences";
import { EMPTY_FILTERS, LANE_ORDER, type BoardFilters, type LaneId, type LaneModel, type TaskCard, type TaskChild, type TaskPermission } from "../../client/tasks/model";
import { DEFAULT_TASKS_SETTINGS } from "../../shared/tasks-settings";
import { sampleCards } from "../../client/tasks/sample-cards";

const baseCard = sampleCards().find((card) => card.lane === "done")!;

function makeCard(overrides: Partial<TaskCard> & { id: string }): TaskCard {
  return {
    ...baseCard,
    title: overrides.id,
    lane: "done",
    status: "done",
    error: null,
    permission: null,
    parent: null,
    children: [],
    readable: false,
    stoppable: false,
    awaitingFirstMessage: undefined,
    awaitingNextMessage: undefined,
    waitingOnSubtasks: undefined,
    failedWhileWaiting: undefined,
    stoppedManually: undefined,
    archived: undefined,
    subagent: undefined,
    bubbledFromChild: undefined,
    timing: {
      ...baseCard.timing,
      turnStartedAt: null,
      attentionAt: null,
      updatedAt: "2026-12-24T10:00:00.000Z",
      lastTurnEndedAt: "2026-12-24T10:00:00.000Z",
    },
    ...overrides,
  };
}

function makeLanes(cards: readonly TaskCard[]): Record<LaneId, LaneModel> {
  const out = {} as Record<LaneId, LaneModel>;
  for (const laneId of LANE_ORDER) {
    out[laneId] = { id: laneId, cards: [], hasMore: false, loading: false };
  }
  for (const card of cards) {
    out[card.lane].cards.push(card);
  }
  return out;
}

function makePermission(overrides?: Partial<TaskPermission>): TaskPermission {
  return {
    requestId: "req-1",
    kind: "tool",
    title: "Run shell command",
    summary: "npm test",
    actions: [
      { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ],
    remaining: 0,
    ...overrides,
  };
}

const MERGED: BoardFilters = { ...EMPTY_FILTERS, hideSubtasks: true };
const FLAT: BoardFilters = { ...EMPTY_FILTERS, hideSubtasks: false };

describe("子代理归并引擎（subtask-merge）", () => {
  it("同时归并 Paseo 子代理与 Provider 内置子代理，并支持一键切回平级", () => {
    const parent = makeCard({
      id: "root",
      title: "主任务",
      lane: "running",
      status: "running",
      children: [
        { id: "child-paseo", title: "Paseo 子代理", status: "running", lane: "running" },
        { id: "child-prov", title: "Explore 子代理", status: "done", kind: "provider", lane: "done" },
      ],
    });
    const paseoChild = makeCard({
      id: "child-paseo",
      title: "Paseo 子代理",
      lane: "running",
      status: "running",
      parent: { id: "root", title: "主任务", missing: false, archived: false },
    });
    const providerChild = makeCard({
      id: "child-prov",
      title: "Explore 子代理",
      lane: "done",
      status: "done",
      parent: { id: "root", title: "主任务", missing: false, archived: false },
      subagent: { subtitle: "Explore · sonnet", type: "Explore" },
    });

    const lanes = makeLanes([parent, paseoChild, providerChild]);

    // 归并态：泳道仅剩主任务，两类子代理都在 children 下
    const merged = filterLanes(lanes, MERGED);
    expect(merged.running.cards.map((c) => c.id)).toEqual(["root"]);
    expect(merged.done.cards).toHaveLength(0);
    expect(merged.running.cards[0]!.children.map((c) => [c.id, c.kind ?? "agent", c.depth, c.parentId])).toEqual([
      ["child-paseo", "agent", 0, "root"],
      ["child-prov", "provider", 0, "root"],
    ]);

    // 平铺态：恢复 3 张独立卡片
    const flat = filterLanes(lanes, FLAT);
    expect(flat.running.cards.map((c) => c.id)).toEqual(["root", "child-paseo"]);
    expect(flat.done.cards.map((c) => c.id)).toEqual(["child-prov"]);
  });

  it("多层套娃（爷 → Paseo 子 → 孙 & Provider 孙）归并到顶层主任务并按深度缩进保序", () => {
    const root = makeCard({ id: "root", title: "总任务", lane: "done", status: "done" });
    const mid = makeCard({
      id: "mid",
      title: "中间子代理",
      lane: "running",
      status: "running",
      parent: { id: "root", title: "总任务", missing: false, archived: false },
    });
    const grandPaseo = makeCard({
      id: "grand-paseo",
      title: "孙级 Paseo 审批",
      lane: "needs_input",
      status: "needs_input",
      permission: makePermission({ requestId: "req-grand" }),
      timing: { ...baseCard.timing, attentionAt: "2026-12-24T10:01:00.000Z" },
      parent: { id: "mid", title: "中间子代理", missing: false, archived: false },
    });
    const grandProvider = makeCard({
      id: "grand-prov",
      title: "孙级 Provider 子代理",
      lane: "done",
      status: "done",
      parent: { id: "mid", title: "中间子代理", missing: false, archived: false },
      subagent: { subtitle: "Search", type: "Explore" },
    });
    const siblingDone = makeCard({
      id: "sib-done",
      title: "已完成同级子代理",
      lane: "done",
      status: "done",
      parent: { id: "root", title: "总任务", missing: false, archived: false },
    });

    const lanes = makeLanes([root, mid, grandPaseo, grandProvider, siblingDone]);
    const merged = filterLanes(lanes, MERGED);

    // 孙级处于待输入，整棵树上浮到 needs_input
    expect(merged.needs_input.cards.map((c) => c.id)).toEqual(["root"]);
    expect(merged.running.cards).toHaveLength(0);
    expect(merged.done.cards).toHaveLength(0);

    const mergedRoot = merged.needs_input.cards[0]!;
    expect(mergedRoot.bubbledFromChild).toBe(true);
    expect(mergedRoot.timing.attentionAt).toBe("2026-12-24T10:01:00.000Z");

    // 含待输入的分支排在前面，DFS 前序保持父子孙相邻且 `parentId` 指向直接父节点
    expect(mergedRoot.children.map((c) => [c.id, c.depth, c.parentId])).toEqual([
      ["mid", 0, "root"],
      ["grand-paseo", 1, "mid"],
      ["grand-prov", 1, "mid"],
      ["sib-done", 0, "root"],
    ]);
    // 树形排序不打乱孙节点顺序
    expect(sortSubtaskTree(mergedRoot.children).map((c) => c.id)).toEqual([
      "mid",
      "grand-paseo",
      "grand-prov",
      "sib-done",
    ]);
    // 自动展开仅挑出异常项（grand-paseo）
    expect(autoExpandedSubtasks(mergedRoot.children).map((c) => c.id)).toEqual(["grand-paseo"]);
  });

  it("泳道上浮严格遵循 待输入 > 失败 > 运行中 > 手动待继续 > 待查看 > 已完成", () => {
    // 1) 失败 > 运行中
    const p1 = makeCard({ id: "p1", lane: "running", status: "running" });
    const c1Fail = makeCard({
      id: "c1-fail",
      lane: "review",
      status: "failed",
      error: "Build failed",
      parent: { id: "p1", title: "p1", missing: false, archived: false },
    });
    const m1 = filterLanes(makeLanes([p1, c1Fail]), MERGED);
    expect(m1.review.cards.map((c) => [c.id, c.status, c.bubbledFromChild])).toEqual([["p1", "failed", true]]);
    expect(m1.review.cards[0]!.children[0]!.error).toBe("Build failed");

    // 2) 真实待输入 > 失败
    const c1Wait = makeCard({
      id: "c1-wait",
      lane: "needs_input",
      status: "needs_input",
      permission: makePermission(),
      parent: { id: "p1", title: "p1", missing: false, archived: false },
    });
    const m2 = filterLanes(makeLanes([p1, c1Fail, c1Wait]), MERGED);
    expect(m2.needs_input.cards.map((c) => c.id)).toEqual(["p1"]);
    expect(m2.review.cards).toHaveLength(0);

    // 3) 运行中 > 手动待继续（awaitingNextMessage 不抢占正在运行的父任务）
    const c1Manual = makeCard({
      id: "c1-manual",
      lane: "needs_input",
      status: "needs_input",
      awaitingNextMessage: true,
      parent: { id: "p1", title: "p1", missing: false, archived: false },
    });
    const m3 = filterLanes(makeLanes([p1, c1Manual]), MERGED);
    expect(m3.running.cards.map((c) => c.id)).toEqual(["p1"]);

    // 4) 待查看未读 > 已完成
    const p2 = makeCard({ id: "p2", lane: "done", status: "done" });
    const c2Unread = makeCard({
      id: "c2-unread",
      lane: "review",
      status: "unread",
      readable: true,
      parent: { id: "p2", title: "p2", missing: false, archived: false },
    });
    const m4 = filterLanes(makeLanes([p2, c2Unread]), MERGED);
    expect(m4.review.cards.map((c) => [c.id, c.status, c.bubbledFromChild])).toEqual([["p2", "unread", true]]);
  });

  it("归档隔离、孤儿保护与防环：绝不丢失活跃任务或陷入死循环", () => {
    // 活子代理 + 已归档父代理 -> 活子代理独立保留
    const archParent = makeCard({ id: "arch-p", lane: "archived", status: "archived", archived: "agent" });
    const liveChild = makeCard({
      id: "live-c",
      lane: "running",
      status: "running",
      parent: { id: "arch-p", title: "arch-p", missing: false, archived: true },
    });
    // 已归档子代理 + 活父代理 -> 已归档子代理留在已归档列
    const liveParent = makeCard({ id: "live-p", lane: "done", status: "done" });
    const archChild = makeCard({
      id: "arch-c",
      lane: "archived",
      status: "archived",
      archived: "agent",
      parent: { id: "live-p", title: "live-p", missing: false, archived: false },
    });
    // 双方均已归档（含 detached 历史出处） -> 归并到已归档父节点
    const archDetached = makeCard({
      id: "arch-det",
      lane: "archived",
      status: "archived",
      archived: "agent",
      parent: { id: "arch-p", title: "arch-p", missing: false, archived: true, detached: true },
    });
    // 父节点不在当前看板的孤儿 -> 独立保留
    const orphan = makeCard({
      id: "orphan",
      lane: "running",
      status: "running",
      parent: { id: "missing-root", title: "老任务", missing: true, archived: false },
    });
    // 环：cyc-a <-> cyc-b -> 断开环边，不丢失卡片
    const cycA = makeCard({
      id: "cyc-a",
      lane: "done",
      status: "done",
      parent: { id: "cyc-b", title: "cyc-b", missing: false, archived: false },
    });
    const cycB = makeCard({
      id: "cyc-b",
      lane: "done",
      status: "done",
      parent: { id: "cyc-a", title: "cyc-a", missing: false, archived: false },
    });

    const merged = filterLanes(
      makeLanes([archParent, liveChild, liveParent, archChild, archDetached, orphan, cycA, cycB]),
      MERGED,
    );

    expect(merged.running.cards.map((c) => c.id).sort()).toEqual(["live-c", "orphan"]);
    expect(merged.archived.cards.map((c) => c.id).sort()).toEqual(["arch-c", "arch-p"]);
    expect(merged.archived.cards.find((c) => c.id === "arch-p")!.children.map((c) => c.id)).toEqual(["arch-det"]);
    // cyc-a/cyc-b 至少有一个作为顶层卡保留，另一个归并其下，不会凭空消失
    const doneIds = merged.done.cards.flatMap((c) => [c.id, ...c.children.map((child) => child.id)]);
    expect(doneIds).toContain("cyc-a");
    expect(doneIds).toContain("cyc-b");
  });

  it("搜索或筛选只命中子代理时，保留父卡片并标记命中子项自动展开", () => {
    const parent = makeCard({ id: "root", title: "部署脚本", provider: "claude", lane: "done", status: "done" });
    const child = makeCard({
      id: "codex-child",
      title: "修复数据库索引",
      provider: "codex",
      lane: "done",
      status: "done",
      parent: { id: "root", title: "部署脚本", missing: false, archived: false },
    });
    const lanes = makeLanes([parent, child]);

    // 按关键词搜子代理标题
    const byQuery = filterLanes(lanes, { ...MERGED, query: "数据库索引" });
    expect(byQuery.done.cards.map((c) => c.id)).toEqual(["root"]);
    expect(byQuery.done.cards[0]!.children[0]!.matched).toBe(true);
    expect(autoExpandedSubtasks(byQuery.done.cards[0]!.children).map((c) => c.id)).toEqual(["codex-child"]);

    // 按 provider 筛 codex（父节点是 claude）
    const byProvider = filterLanes(lanes, { ...MERGED, providers: ["codex"] });
    expect(byProvider.done.cards.map((c) => c.id)).toEqual(["root"]);
    expect(byProvider.done.cards[0]!.children[0]!.matched).toBe(true);
  });

  it("侧边栏待回答问题与隐藏子任务计数正确感知归并后的子代理", () => {
    const parent = makeCard({ id: "root", lane: "running", status: "running" });
    const questionChild = makeCard({
      id: "q-child",
      lane: "needs_input",
      status: "needs_input",
      permission: makePermission({ kind: "question", title: "选择环境" }),
      parent: { id: "root", title: "root", missing: false, archived: false },
    });
    const runningChild = makeCard({
      id: "r-child",
      lane: "running",
      status: "running",
      parent: { id: "root", title: "root", missing: false, archived: false },
    });
    const lanes = makeLanes([parent, questionChild, runningChild]);
    const merged = filterLanes(lanes, MERGED);

    // 侧边栏问题列表能找出被归并的 q-child
    expect(collectMergedQuestions(lanes, merged.needs_input.cards).map((c) => c.id)).toEqual(["q-child"]);
    const summary = summarizeCountLanes(lanes, true, { filters: MERGED });
    expect(summary.counts.needsInput).toBe(1);
    expect(summary.counts.running).toBe(0);
    expect(summary.questions.map((q) => q.id)).toEqual(["q-child"]);

    // 平铺时有 3 张待处理卡（1 待输入 + 2 运行中），归并后 1 张，差值应为 2
    expect(hiddenSubtaskCount(lanes, merged, MERGED)).toBe(2);
  });

  it("设备默认配置平滑升级到归并态，且用户手动切回平级后持久化保留", async () => {
    expect(DEFAULT_TASKS_SETTINGS.board.hideSubtasks).toBe(true);
    expect(DEFAULT_SUBTASKS_MERGED).toBe(true);

    // 模拟老设备已保存的旧记录（没有 subtasksMerged 字段，且 hideSubtasks 为旧默认 false）
    let saved = JSON.stringify({
      hideSubtasks: false,
      showArchived: true,
      showEmptyGroups: true,
      laneWidth: "default",
      titleLines: "2",
      openShortcut: DEFAULT_OPEN_TASKS_SHORTCUT,
    });
    const store = createDeviceTasksStore({
      read: () => saved,
      write: (value) => { saved = value; },
    });
    store.load(deviceBoardPreferences(DEFAULT_TASKS_SETTINGS.board));

    // 老记录读出后 subtasksMerged 为 undefined，消费层按 DEFAULT_SUBTASKS_MERGED(true) 生效
    expect(store.snapshot().values?.subtasksMerged).toBeUndefined();
    expect(store.snapshot().values?.subtasksMerged ?? DEFAULT_SUBTASKS_MERGED).toBe(true);

    // 用户显式切回平级（hideSubtasks: false）-> 同步写入 subtasksMerged: false
    await store.update({ hideSubtasks: false });
    expect(store.snapshot().values?.subtasksMerged).toBe(false);
    expect(JSON.parse(saved).subtasksMerged).toBe(false);

    // 用户再切回归并（hideSubtasks: true）
    await store.update({ hideSubtasks: true });
    expect(store.snapshot().values?.subtasksMerged).toBe(true);
  });
});
