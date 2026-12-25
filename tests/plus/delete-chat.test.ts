import { describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PluginClientContext } from "@getpaseo/plugin/client";

vi.mock("react-native", () => import("../../test/unit/helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn().mockResolvedValue(undefined),
  usePaseo: () => ({}),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const native = await import("../../test/unit/helpers/rn-mock");
  return {
    Icon: () => null,
    Modal: Object.assign(native.Modal, { Content: native.View }),
    ScrollView: native.ScrollView,
    useToast: () => ({ show: vi.fn(), error: vi.fn() }),
    copyText: vi.fn().mockResolvedValue(undefined),
  };
});
import {
  isAgentRunningForDelete,
  plusDeleteChatExecuteRpc,
  plusDeleteChatInspectRpc,
  type DeleteChatExecuteResult,
  type DeleteChatInspectResult,
} from "../../shared/plus/delete-chat-rpc";
import {
  collectDescendantTree,
  registerDeleteChatServer,
  type DeleteChatDaemon,
  type LiveAgentSnapshot,
} from "../../server/plus/delete-chat";
import {
  canDeleteTaskCard,
  cardOwnTurnRunning,
  cardPaseoSubtaskSummary,
} from "../../client/plus/delete-chat-card";
import {
  parseDeleteSlashArgs,
  runDeleteChatFlow,
  type DeleteChatRpcInvoker,
} from "../../client/plus/delete-chat-flow";
import { registerDeletedAgentsListener, setPlusChatToast } from "../../client/plus/delete-chat-sync";
import { installDeleteChatEntry } from "../../client/plus/delete-chat-entry";
import { askDeleteScopeOnWeb } from "../../client/plus/delete-chat-web-dialog";
import { cardMenuSections } from "../../client/tasks/cards/card-menu";
import { cardStrings } from "../../client/tasks/cards/strings";
import { sampleCards } from "../../client/tasks/sample-cards";
import type { TaskCard } from "../../client/tasks/model";

type RegisteredHandler = (input: unknown, ctx: unknown) => Promise<unknown>;

function makeLiveAgent(overrides: Partial<LiveAgentSnapshot> & { id: string }): LiveAgentSnapshot {
  return {
    title: `Title ${overrides.id}`,
    status: "idle",
    archivedAt: null,
    background: false,
    pendingPermissions: [],
    attentionReason: null,
    lastUserMessageAt: "2026-12-20T00:00:00Z",
    activeTurn: null,
    labels: {},
    ...overrides,
  } as unknown as LiveAgentSnapshot;
}

function createFakeServer(agents: Map<string, LiveAgentSnapshot>) {
  const handlers = new Map<string, RegisteredHandler>();
  const detachedByApi: string[] = [];
  const server = {
    handle(rpc: { name: string }, handler: RegisteredHandler) {
      handlers.set(rpc.name, handler);
    },
  } as unknown as PluginServerContext;

  const fakeApi = {
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent, project: null } : null;
          },
          async detach() {
            detachedByApi.push(id);
            const current = agents.get(id);
            if (current && current.labels) {
              const nextLabels = { ...current.labels };
              delete nextLabels["paseo.parent-agent-id"];
              agents.set(id, { ...current, labels: nextLabels });
            }
          },
        };
      },
      async list(options?: { filter?: { includeArchived?: boolean; includeBackground?: boolean } }) {
        const includeArchived = Boolean(options?.filter?.includeArchived);
        const includeBackground = Boolean(options?.filter?.includeBackground);
        const entries = [...agents.values()]
          .filter((agent) => (includeArchived || !agent.archivedAt) && (includeBackground || !agent.background))
          .map((agent) => ({ agent, project: null }));
        return { entries, pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
  };

  return {
    server,
    fakeApi,
    detachedByApi,
    call<TInput, TOutput>(rpc: { name: string; input: { parse(v: unknown): TInput } }, rawInput: unknown): Promise<TOutput> {
      const handler = handlers.get(rpc.name);
      if (!handler) throw new Error(`Missing handler for ${rpc.name}`);
      const parsed = rpc.input.parse(rawInput);
      return handler(parsed, { paseo: fakeApi }) as Promise<TOutput>;
    },
  };
}

describe("delete-chat shared rules & card predicates", () => {
  it("准确区分可删状态与运行中状态（涵盖待输入、失败、已归档与初始化恢复）", () => {
    expect(isAgentRunningForDelete({ status: "idle" })).toBe(false);
    expect(isAgentRunningForDelete({ status: "closed" })).toBe(false);
    expect(isAgentRunningForDelete({ status: "error" })).toBe(false);
    expect(isAgentRunningForDelete({ status: "running", archivedAt: "2026-12-20T00:00:00Z" })).toBe(false);
    // 待输入（审批/提问）即使底层 status 仍为 running 也属于非运行中，允许删除。
    expect(isAgentRunningForDelete({ status: "running", pendingPermissionCount: 1, hasActiveTurn: true })).toBe(false);
    expect(isAgentRunningForDelete({ status: "running", attentionReason: "permission" })).toBe(false);
    // 真正运行中或新对话初始化启动中，禁止删除。
    expect(isAgentRunningForDelete({ status: "running" })).toBe(true);
    expect(isAgentRunningForDelete({ status: "initializing", lastUserMessageAt: null, hasActiveTurn: false })).toBe(true);
    expect(isAgentRunningForDelete({ status: "initializing", lastUserMessageAt: "2026-12-20T00:00:00Z", hasActiveTurn: true })).toBe(true);
    // 恢复历史会话的 initializing 且无活跃回合时允许删除。
    expect(isAgentRunningForDelete({ status: "initializing", lastUserMessageAt: "2026-12-20T00:00:00Z", hasActiveTurn: false })).toBe(false);
    expect(isAgentRunningForDelete({ status: "idle", hasActiveTurn: true })).toBe(true);
  });

  it("在看板卡片上正确识别自身运行、归并冒泡、远程主机与 Provider 子代理", () => {
    const doneCard = sampleCards().find((card) => card.lane === "done")!;
    const runningCard: TaskCard = { ...doneCard, lane: "running", status: "running", stoppable: true, waitingOnSubtasks: undefined };
    const waitingParent: TaskCard = { ...doneCard, lane: "running", status: "running", stoppable: false, waitingOnSubtasks: true };
    const bubbledRunningParent: TaskCard = {
      ...doneCard,
      lane: "needs_input",
      status: "needs_input",
      bubbledFromChild: true,
      stoppable: true,
      permission: null,
    };
    const bubbledIdleParent: TaskCard = {
      ...doneCard,
      lane: "needs_input",
      status: "needs_input",
      bubbledFromChild: true,
      stoppable: false,
      permission: null,
    };
    const archivedCard: TaskCard = { ...doneCard, lane: "archived", status: "archived", archived: "agent" };
    const remote: TaskCard = { ...doneCard, host: { id: "remote-1", label: "Remote", local: false, online: true } };
    const providerSub: TaskCard = { ...doneCard, subagent: { subtitle: "Explore" } };

    expect(canDeleteTaskCard(doneCard)).toBe(true);
    expect(canDeleteTaskCard(waitingParent)).toBe(true);
    expect(canDeleteTaskCard(bubbledIdleParent)).toBe(true);
    expect(canDeleteTaskCard(archivedCard)).toBe(true);
    expect(canDeleteTaskCard(runningCard)).toBe(false);
    expect(cardOwnTurnRunning(bubbledRunningParent)).toBe(true);
    expect(canDeleteTaskCard(bubbledRunningParent)).toBe(false);
    expect(canDeleteTaskCard(remote)).toBe(false);
    expect(canDeleteTaskCard(providerSub)).toBe(false);

    const summary = cardPaseoSubtaskSummary({
      children: [
        { id: "p1", title: "Provider", status: "running", kind: "provider" },
        { id: "c1", title: "Child 1", status: "done" },
        { id: "c2", title: "Child 2", status: "running" },
      ],
    });
    expect(summary).toEqual({ count: 2, hasRunning: true });
  });

  it("解析 /bp-delete 命令参数", () => {
    expect(parseDeleteSlashArgs("")).toBe("ask");
    expect(parseDeleteSlashArgs("  ")).toBe("ask");
    expect(parseDeleteSlashArgs("self")).toBe("self");
    expect(parseDeleteSlashArgs("ONLY")).toBe("self");
    expect(parseDeleteSlashArgs("仅当前")).toBe("self");
    expect(parseDeleteSlashArgs("tree")).toBe("tree");
    expect(parseDeleteSlashArgs("all")).toBe("tree");
    expect(parseDeleteSlashArgs("全部")).toBe("tree");
    expect(parseDeleteSlashArgs("unknown")).toBeNull();
  });
});

describe("delete-chat server RPCs", () => {
  it("inspect 正确识别运行中、不存在、后台会话、不支持主机及多级子任务树（含防环与归档隔离）", async () => {
    const root = makeLiveAgent({ id: "root", title: "Main task" });
    const childA = makeLiveAgent({ id: "child-a", labels: { "paseo.parent-agent-id": "root" } });
    const grandChild = makeLiveAgent({ id: "grand-1", status: "running", labels: { "paseo.parent-agent-id": "child-a" } });
    const archivedNoise = makeLiveAgent({
      id: "arch-child",
      archivedAt: "2026-12-21T00:00:00Z",
      labels: { "paseo.parent-agent-id": "root" },
    });
    const bgNoise = makeLiveAgent({
      id: "bg-helper",
      background: true,
      labels: { "paseo.parent-agent-id": "root" },
    });
    const runningRoot = makeLiveAgent({ id: "running-root", status: "running" });

    // 验证防环：直接调用 collectDescendantTree 构造相互引用的异常数据不死循环。
    const cycA = makeLiveAgent({ id: "cyc-a", labels: { "paseo.parent-agent-id": "root" } });
    const cycB = makeLiveAgent({ id: "cyc-b", labels: { "paseo.parent-agent-id": "cyc-a" } });
    const cycAReLinked = makeLiveAgent({ id: "cyc-a", labels: { "paseo.parent-agent-id": "cyc-b" } });
    expect(collectDescendantTree(root, [cycA, cycB, cycAReLinked]).postOrderDescendants.map((a) => a.id)).toEqual(["cyc-b", "cyc-a"]);

    const agents = new Map<string, LiveAgentSnapshot>([
      [root.id, root],
      [childA.id, childA],
      [grandChild.id, grandChild],
      [archivedNoise.id, archivedNoise],
      [bgNoise.id, bgNoise],
      [runningRoot.id, runningRoot],
    ]);
    const close = vi.fn(async () => {});
    const daemon: DeleteChatDaemon = { deleteAgent: vi.fn(async () => {}), close };
    const fake = createFakeServer(agents);
    registerDeleteChatServer(fake.server, {
      connect: async () => daemon,
      resolveApi: async (api) => api,
    });

    const inspected = await fake.call<unknown, DeleteChatInspectResult>(plusDeleteChatInspectRpc, { agentId: "root" });
    expect(inspected).toEqual({
      ok: true,
      deletable: true,
      blockedReason: null,
      title: "Main task",
      archived: false,
      subtaskCount: 2,
      directSubtaskCount: 1,
      runningSubtaskCount: 1,
      canDeleteTree: false,
      error: null,
    });

    const runningRes = await fake.call<unknown, DeleteChatInspectResult>(plusDeleteChatInspectRpc, { agentId: "running-root" });
    expect(runningRes.deletable).toBe(false);
    expect(runningRes.blockedReason).toBe("running");

    const missingRes = await fake.call<unknown, DeleteChatInspectResult>(plusDeleteChatInspectRpc, { agentId: "missing-id" });
    expect(missingRes.deletable).toBe(false);
    expect(missingRes.blockedReason).toBe("not_found");

    const bgRes = await fake.call<unknown, DeleteChatInspectResult>(plusDeleteChatInspectRpc, { agentId: "bg-helper" });
    expect(bgRes.deletable).toBe(false);
    expect(bgRes.blockedReason).toBe("background");
    expect(close).toHaveBeenCalledTimes(4);

    // 不支持 deleteAgent 的旧主机返回 unsupported。
    const unsupportedFake = createFakeServer(agents);
    registerDeleteChatServer(unsupportedFake.server, {
      connect: async () => ({ close: vi.fn(async () => {}) }),
      resolveApi: async (api) => api,
    });
    const unsupportedRes = await unsupportedFake.call<unknown, DeleteChatInspectResult>(plusDeleteChatInspectRpc, { agentId: "root" });
    expect(unsupportedRes.blockedReason).toBe("unsupported");
  });

  it("execute scope=self 先解绑直接子任务再删除父会话（即使子任务仍在运行），并清理服务端标记", async () => {
    const root = makeLiveAgent({ id: "parent-1" });
    const runningChild = makeLiveAgent({ id: "child-run", status: "running", labels: { "paseo.parent-agent-id": "parent-1" } });
    const agents = new Map<string, LiveAgentSnapshot>([
      [root.id, root],
      [runningChild.id, runningChild],
    ]);

    const order: string[] = [];
    const detachAgent = vi.fn(async (id: string) => { order.push(`detach:${id}`); });
    const deleteAgent = vi.fn(async (id: string) => { order.push(`delete:${id}`); agents.delete(id); });
    const close = vi.fn(async () => {});
    const onDeleted = vi.fn(async () => {});

    const fake = createFakeServer(agents);
    registerDeleteChatServer(fake.server, {
      connect: async () => ({ detachAgent, deleteAgent, close }),
      onDeleted,
      resolveApi: async (api) => api,
    });

    const result = await fake.call<unknown, DeleteChatExecuteResult>(plusDeleteChatExecuteRpc, {
      agentId: "parent-1",
      scope: "self",
    });
    expect(result).toEqual({
      ok: true,
      deletedIds: ["parent-1"],
      detachedIds: ["child-run"],
      blockedReason: null,
      runningSubtaskCount: 0,
      error: null,
    });
    expect(order).toEqual(["detach:child-run", "delete:parent-1"]);
    expect(onDeleted).toHaveBeenCalledWith(["parent-1"]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("execute scope=tree 按后序删除全部静止子孙，若任一子任务在执行前变为运行中则整批零删除", async () => {
    const root = makeLiveAgent({ id: "p" });
    const c1 = makeLiveAgent({ id: "c1", labels: { "paseo.parent-agent-id": "p" } });
    const g1 = makeLiveAgent({ id: "g1", labels: { "paseo.parent-agent-id": "c1" } });
    const agents = new Map<string, LiveAgentSnapshot>([
      [root.id, root],
      [c1.id, c1],
      [g1.id, g1],
    ]);

    const deletedOrder: string[] = [];
    const deleteAgent = vi.fn(async (id: string) => { deletedOrder.push(id); agents.delete(id); });
    const onDeleted = vi.fn(async () => {});
    const fake = createFakeServer(agents);
    registerDeleteChatServer(fake.server, {
      connect: async () => ({ deleteAgent, close: vi.fn(async () => {}) }),
      onDeleted,
      resolveApi: async (api) => api,
    });

    // 先把孙任务置为运行中：应原子拦截，零删除。
    agents.set("g1", makeLiveAgent({ id: "g1", status: "running", labels: { "paseo.parent-agent-id": "c1" } }));
    const blocked = await fake.call<unknown, DeleteChatExecuteResult>(plusDeleteChatExecuteRpc, {
      agentId: "p",
      scope: "tree",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.blockedReason).toBe("running_subtasks");
    expect(blocked.runningSubtaskCount).toBe(1);
    expect(deleteAgent).not.toHaveBeenCalled();

    // 孙任务停止后：按 g1 -> c1 -> p 后序永久删除。
    agents.set("g1", makeLiveAgent({ id: "g1", status: "idle", labels: { "paseo.parent-agent-id": "c1" } }));
    const deleted = await fake.call<unknown, DeleteChatExecuteResult>(plusDeleteChatExecuteRpc, {
      agentId: "p",
      scope: "tree",
    });
    expect(deleted).toEqual({
      ok: true,
      deletedIds: ["g1", "c1", "p"],
      detachedIds: [],
      blockedReason: null,
      runningSubtaskCount: 0,
      error: null,
    });
    expect(deletedOrder).toEqual(["g1", "c1", "p"]);
    expect(onDeleted).toHaveBeenCalledWith(["g1", "c1", "p"]);
  });

  it("execute 中途失败时保留已删除 ID 汇报并仍然清理已删除会话的插件标记", async () => {
    const root = makeLiveAgent({ id: "p-fail" });
    const child = makeLiveAgent({ id: "c-ok", labels: { "paseo.parent-agent-id": "p-fail" } });
    const agents = new Map<string, LiveAgentSnapshot>([
      [root.id, root],
      [child.id, child],
    ]);

    const deleteAgent = vi.fn(async (id: string) => {
      if (id === "p-fail") throw new Error("disk busy");
      agents.delete(id);
    });
    const onDeleted = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const fake = createFakeServer(agents);
    registerDeleteChatServer(fake.server, {
      connect: async () => ({ deleteAgent, close }),
      onDeleted,
      resolveApi: async (api) => api,
    });

    const result = await fake.call<unknown, DeleteChatExecuteResult>(plusDeleteChatExecuteRpc, {
      agentId: "p-fail",
      scope: "tree",
    });
    expect(result.ok).toBe(false);
    expect(result.deletedIds).toEqual(["c-ok"]);
    expect(result.error).toBe("disk busy");
    expect(onDeleted).toHaveBeenCalledWith(["c-ok"]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("已归档父会话支持连同已归档子任务一起删除", async () => {
    const root = makeLiveAgent({ id: "arch-root", archivedAt: "2026-12-20T00:00:00Z" });
    const child = makeLiveAgent({
      id: "arch-child",
      archivedAt: "2026-12-20T00:01:00Z",
      labels: { "paseo.parent-agent-id": "arch-root" },
    });
    const agents = new Map<string, LiveAgentSnapshot>([
      [root.id, root],
      [child.id, child],
    ]);
    const deleted: string[] = [];
    const fake = createFakeServer(agents);
    registerDeleteChatServer(fake.server, {
      connect: async () => ({ deleteAgent: async (id) => { deleted.push(id); }, close: async () => {} }),
      resolveApi: async (api) => api,
    });

    const inspected = await fake.call<unknown, DeleteChatInspectResult>(plusDeleteChatInspectRpc, { agentId: "arch-root" });
    expect(inspected.deletable).toBe(true);
    expect(inspected.archived).toBe(true);
    expect(inspected.subtaskCount).toBe(1);
    expect(inspected.canDeleteTree).toBe(true);

    const executed = await fake.call<unknown, DeleteChatExecuteResult>(plusDeleteChatExecuteRpc, {
      agentId: "arch-root",
      scope: "tree",
    });
    expect(executed.ok).toBe(true);
    expect(deleted).toEqual(["arch-child", "arch-root"]);
  });
});

describe("cardMenuSections & client delete flow & chat page entry", () => {
  const baseDone = sampleCards().find((card) => card.lane === "done")!;
  const zh = cardStrings("zh");

  it("卡片菜单按子任务与运行状态正确渲染删除项或子菜单", () => {
    const deleteChat = vi.fn();
    // 1. 无 Paseo 子任务（仅有 Provider 子代理）：单项「删除对话」。
    const cardWithProvider: TaskCard = {
      ...baseDone,
      children: [{ id: "prov-1", title: "Explore", status: "completed" as never, kind: "provider" }],
    };
    const simpleItems = cardMenuSections(cardWithProvider, zh, { copy: vi.fn(), children: 0, deleteChat })
      .flatMap((section) => section.items);
    const simpleDelete = simpleItems.find((item) => item.key === "delete");
    expect(simpleDelete?.label).toBe("删除对话");
    expect(simpleDelete?.submenu).toBeUndefined();
    simpleDelete?.onSelect?.();
    expect(deleteChat).toHaveBeenCalledWith("ask");

    // 2. 有 Paseo 子任务且存在运行中子任务：展开两项，「同时删除所有子任务」置灰并提示原因。
    deleteChat.mockClear();
    const parentCard: TaskCard = {
      ...baseDone,
      children: [
        { id: "sub-1", title: "Idle Sub", status: "done" },
        { id: "sub-2", title: "Running Sub", status: "running" },
      ],
    };
    const subItems = cardMenuSections(parentCard, zh, { copy: vi.fn(), children: 1, deleteChat })
      .flatMap((section) => section.items);
    const parentDelete = subItems.find((item) => item.key === "delete");
    const menuChildren = parentDelete?.submenu?.[0]?.items ?? [];
    expect(menuChildren.map((i) => i.key)).toEqual(["delete-only", "delete-all"]);
    expect(menuChildren[0]?.disabled).toBeFalsy();
    expect(menuChildren[1]?.disabled).toBe(true);
    expect(menuChildren[1]?.hint).toBe("2");
    menuChildren[0]?.onSelect?.();
    expect(deleteChat).toHaveBeenCalledWith("self");

    // 3. 自身运行中卡片不显示删除入口。
    const running: TaskCard = { ...baseDone, lane: "running", status: "running", stoppable: true, waitingOnSubtasks: undefined };
    const runningItems = cardMenuSections(running, zh, { copy: vi.fn(), children: 0, deleteChat })
      .flatMap((section) => section.items);
    expect(runningItems.some((item) => item.key === "delete")).toBe(false);
  });

  it("runDeleteChatFlow 处理无子任务确认、有子任务三选一、运行中拦截与同步通知", async () => {
    const syncEvents: Array<{ deletedIds: readonly string[]; detachedIds: readonly string[] }> = [];
    const unsub = registerDeletedAgentsListener((event) => syncEvents.push(event));
    const toast = { show: vi.fn(), error: vi.fn() };

    try {
      // 场景 1：有 2 个静止子任务且 preferredScope=ask -> 弹三选一 -> 选 tree -> 删除成功并通知同步。
      const rpcTree: DeleteChatRpcInvoker = {
        inspect: vi.fn(async () => ({
          ok: true,
          deletable: true,
          blockedReason: null,
          title: "重构任务",
          archived: false,
          subtaskCount: 2,
          directSubtaskCount: 1,
          runningSubtaskCount: 0,
          canDeleteTree: true,
          error: null,
        })),
        execute: vi.fn(async () => ({
          ok: true,
          deletedIds: ["g1", "c1", "p1"],
          detachedIds: [],
          blockedReason: null,
          runningSubtaskCount: 0,
          error: null,
        })),
      };
      const chooseScope = vi.fn(async () => "tree" as const);
      const ok = await runDeleteChatFlow({
        agentId: "p1",
        language: "zh",
        preferredScope: "ask",
        rpc: rpcTree,
        toast,
        chooseScope,
      });
      expect(ok).toBe(true);
      expect(chooseScope).toHaveBeenCalledTimes(1);
      expect(rpcTree.execute).toHaveBeenCalledWith({ agentId: "p1", scope: "tree" });
      expect(syncEvents).toEqual([{ deletedIds: ["g1", "c1", "p1"], detachedIds: [] }]);
      expect(toast.show).toHaveBeenCalledWith("已删除对话「重构任务」及 2 个子任务");

      // 场景 2：对话运行中 -> 直接提示错误，不弹确认也不执行。
      const confirm = vi.fn(async () => true);
      const rpcRunning: DeleteChatRpcInvoker = {
        inspect: vi.fn(async (): Promise<DeleteChatInspectResult> => ({
          ok: true,
          deletable: false,
          blockedReason: "running",
          title: "运行中任务",
          archived: false,
          subtaskCount: 0,
          directSubtaskCount: 0,
          runningSubtaskCount: 0,
          canDeleteTree: false,
          error: null,
        })),
        execute: vi.fn(),
      };
      const blocked = await runDeleteChatFlow({
        agentId: "run-1",
        language: "zh",
        rpc: rpcRunning,
        toast,
        confirm,
      });
      expect(blocked).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      expect(rpcRunning.execute).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("对话正在运行中，请先停止后再删除。");
    } finally {
      unsub();
    }
  });

  it("installDeleteChatEntry 注册命令面板项与 /bp-delete 斜杠命令并响应非法参数与清理", () => {
    const commandClean = vi.fn();
    const slashClean = vi.fn();
    const commands: Array<{ id: string; context: string; onSelect: (ctx: unknown) => void }> = [];
    const slashes: Array<{ name: string; context: string; onSubmit: (ctx: unknown) => void }> = [];
    const fakeClient = {
      addCommandCenterItem: vi.fn((item) => { commands.push(item); return commandClean; }),
      addSlashCommand: vi.fn((item) => { slashes.push(item); return slashClean; }),
      rpc: vi.fn(),
    } as unknown as Pick<PluginClientContext, "addCommandCenterItem" | "addSlashCommand" | "rpc">;

    const toast = { show: vi.fn(), error: vi.fn() };
    setPlusChatToast(toast);
    const cleanup = installDeleteChatEntry(fakeClient);
    try {
      expect(commands).toHaveLength(1);
      expect(commands[0]?.id).toBe("plus-delete-chat");
      expect(commands[0]?.context).toBe("agent");
      expect(slashes).toHaveLength(1);
      expect(slashes[0]?.name).toBe("bp-delete");
      expect(slashes[0]?.context).toBe("agent");

      slashes[0]?.onSubmit({
        agent: { id: "a1", title: "Demo" },
        args: "invalid-arg",
        rpc: fakeClient.rpc,
      });
      expect(toast.error).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      setPlusChatToast(null);
    }
    expect(commandClean).toHaveBeenCalledTimes(1);
    expect(slashClean).toHaveBeenCalledTimes(1);
  });

  it("askDeleteScopeOnWeb 在不支持 showModal 时也能通过遮罩层完成三选一并返回用户选择", async () => {
    type Listener = (event: { target?: unknown; key?: string; preventDefault?: () => void }) => void;
    interface FakeEl {
      tag: string;
      style: Record<string, string>;
      textContent: string;
      type: string;
      removed: boolean;
      children: FakeEl[];
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | undefined;
      appendChild(child: FakeEl): FakeEl;
      addEventListener(type: string, fn: Listener): void;
      dispatch(type: string, event?: { target?: unknown; key?: string; preventDefault?: () => void }): void;
      focus: ReturnType<typeof vi.fn>;
      remove(): void;
    }
    const makeEl = (tag: string): FakeEl => {
      const listeners = new Map<string, Listener[]>();
      const attrs = new Map<string, string>();
      const children: FakeEl[] = [];
      const el: FakeEl = {
        tag,
        style: {},
        textContent: "",
        type: "",
        removed: false,
        children,
        setAttribute(k: string, v: string) { attrs.set(k, v); },
        getAttribute(k: string) { return attrs.get(k); },
        appendChild(child: FakeEl) { children.push(child); return child; },
        addEventListener(type: string, fn: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch(type: string, event: { target?: unknown; key?: string; preventDefault?: () => void } = {}) {
          for (const fn of listeners.get(type) ?? []) fn({ target: el, ...event });
        },
        focus: vi.fn(),
        remove() { el.removed = true; },
      };
      return el;
    };
    const body = makeEl("body");
    const docListeners = new Map<string, Listener[]>();
    vi.stubGlobal("document", {
      body,
      activeElement: null,
      createElement: (tag: string) => makeEl(tag),
      addEventListener: (type: string, fn: Listener) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        docListeners.set(type, (docListeners.get(type) ?? []).filter((item) => item !== fn));
      },
    });

    const prevOs = (globalThis as { __rnMockOS?: string }).__rnMockOS;
    try {
      // 非 Web 端直接安全返回 null，不触碰 DOM。
      (globalThis as { __rnMockOS?: string }).__rnMockOS = "ios";
      await expect(askDeleteScopeOnWeb({
        title: "选择删除范围",
        message: "测试描述",
        cancelLabel: "取消",
        onlyLabel: "仅删除当前对话",
        treeLabel: "连同子任务一起删除 (2)",
      })).resolves.toBeNull();
      expect(body.children).toHaveLength(0);

      (globalThis as { __rnMockOS?: string }).__rnMockOS = "web";
      const pending = askDeleteScopeOnWeb({
        title: "选择删除范围",
        message: "测试描述",
        cancelLabel: "取消",
        onlyLabel: "仅删除当前对话",
        treeLabel: "连同子任务一起删除 (2)",
      });

      const findByTestId = (node: FakeEl, id: string): FakeEl | null => {
        if (node.getAttribute("data-testid") === id) return node;
        for (const child of node.children) {
          const hit = findByTestId(child, id);
          if (hit) return hit;
        }
        return null;
      };
      const overlay = findByTestId(body, "plus-delete-scope-dialog")!;
      const onlyBtn = findByTestId(overlay, "plus-delete-scope-self")!;
      expect(onlyBtn).toBeTruthy();
      onlyBtn.dispatch("click");
      await expect(pending).resolves.toBe("self");
      expect(overlay.removed).toBe(true);
    } finally {
      (globalThis as { __rnMockOS?: string }).__rnMockOS = prevOs;
    }
  });
});
