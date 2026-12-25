import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoAgentRefetchResult, PaseoApi } from "../paseo-types";
import { connectHostDaemon, workspaceApi } from "../tasks/provider-subagents";
import {
  isAgentRunningForDelete,
  plusDeleteChatExecuteRpc,
  plusDeleteChatInspectRpc,
  type DeleteChatExecuteResult,
  type DeleteChatInspectResult,
} from "../../shared/plus/delete-chat-rpc";

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DELETE_CHAT_TIMEOUT_MS = 15_000;
const LIST_PAGE_LIMIT = 200;
const MAX_LIST_PAGES = 200;
const REFRESH_BATCH_SIZE = 8;
const BACKGROUND_WORKSPACES_GATE = "Update the host to use background workspaces.";

/** 删除对话 RPC 所需的本机 daemon 最小能力集。 */
export interface DeleteChatDaemon {
  deleteAgent?(agentId: string): Promise<void>;
  detachAgent?(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export type DeleteChatDaemonConnector = () => Promise<DeleteChatDaemon | null>;

export interface RegisterDeleteChatServerOptions {
  connect?: DeleteChatDaemonConnector;
  /** 永久删除部分或全部会话后回调，用于同步清理服务端任务标记与缓存。 */
  onDeleted?: (agentIds: readonly string[]) => Promise<void> | void;
  /** 测试可注入自定义 PaseoApi 解析器，默认走 `workspaceApi`。 */
  resolveApi?: (paseo: PaseoApi) => Promise<PaseoApi>;
}

export type LiveAgentSnapshot = PaseoAgentRefetchResult["agent"];

function defaultConnectDaemon(): Promise<DeleteChatDaemon | null> {
  return connectHostDaemon("cid_better_paseo_delete_chat") as Promise<DeleteChatDaemon | null>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error.");
}

async function withTimeout<T>(task: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out.`)), DELETE_CHAT_TIMEOUT_MS);
    });
    return await Promise.race([task, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 结合 live 快照字段，复用共享规则判断该会话当前是否处于运行中。 */
export function isLiveAgentRunning(agent: LiveAgentSnapshot): boolean {
  return isAgentRunningForDelete({
    status: agent.status,
    archivedAt: agent.archivedAt ?? null,
    pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
    attentionReason: agent.attentionReason ?? null,
    lastUserMessageAt: agent.lastUserMessageAt ?? null,
    hasActiveTurn: agent.activeTurn != null,
  });
}

function parentIdOf(agent: LiveAgentSnapshot): string | null {
  const fromLabel = agent.labels?.["paseo.parent-agent-id"];
  if (typeof fromLabel === "string" && fromLabel.length > 0) return fromLabel;
  const legacy = (agent as { parentAgentId?: string | null }).parentAgentId;
  return typeof legacy === "string" && legacy.length > 0 ? legacy : null;
}

/**
 * 拉取当前主机上的所有会话列表，用于构建完整的 Paseo 子任务树。
 * 当旧版主机不支持 `includeBackground` 过滤条件时自动回退。
 */
async function listAllAgents(api: PaseoApi, includeArchived: boolean): Promise<LiveAgentSnapshot[]> {
  const fetchPages = async (includeBackground: boolean): Promise<LiveAgentSnapshot[]> => {
    const agents: LiveAgentSnapshot[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      pages += 1;
      if (pages > MAX_LIST_PAGES) throw new Error("Agent list exceeded maximum page count.");
      const filter = {
        ...(includeBackground ? { includeBackground: true } : {}),
        ...(includeArchived ? { includeArchived: true } : {}),
      };
      const page = await withTimeout(
        api.agents.list({
          filter,
          sort: [{ key: "created_at", direction: "asc" }],
          page: { limit: LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        }),
        "listAgents",
      );
      for (const entry of page.entries) agents.push(entry.agent);
      if (page.pageInfo.hasMore && !page.pageInfo.nextCursor) {
        throw new Error("Agent list returned an incomplete page.");
      }
      cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    return agents;
  };

  try {
    return await fetchPages(true);
  } catch (error) {
    if (errorMessage(error) === BACKGROUND_WORKSPACES_GATE) {
      return await fetchPages(false);
    }
    throw error;
  }
}

export interface DescendantTree {
  directChildren: LiveAgentSnapshot[];
  /** 后序排列的全部子孙（最深层子任务排在最前，不含根节点本身）。 */
  postOrderDescendants: LiveAgentSnapshot[];
  runningDescendants: LiveAgentSnapshot[];
}

/**
 * 收集目标会话下同归档维度（活跃对活跃、归档对归档）的 Paseo 子任务树。
 *
 * 规则与看板 `subtask-merge.ts` 对齐：
 * - 跳过系统内部 `background` 辅助会话；
 * - 仅包含与目标会话同归档态的实连子任务（避免误删另一维度的隐藏会话）；
 * - 内置 `visited` 集合防止异常环路导致死循环。
 */
export function collectDescendantTree(
  root: LiveAgentSnapshot,
  allAgents: readonly LiveAgentSnapshot[],
): DescendantTree {
  const rootArchived = Boolean(root.archivedAt);
  const childrenByParent = new Map<string, LiveAgentSnapshot[]>();
  for (const candidate of allAgents) {
    if (candidate.id === root.id) continue;
    if (candidate.background) continue;
    if (Boolean(candidate.archivedAt) !== rootArchived) continue;
    const parentId = parentIdOf(candidate);
    if (!parentId) continue;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(candidate);
    childrenByParent.set(parentId, list);
  }

  const directChildren = childrenByParent.get(root.id) ?? [];
  const postOrderDescendants: LiveAgentSnapshot[] = [];
  const runningDescendants: LiveAgentSnapshot[] = [];
  const visited = new Set<string>([root.id]);

  const visit = (node: LiveAgentSnapshot) => {
    for (const child of childrenByParent.get(node.id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      visit(child);
      postOrderDescendants.push(child);
      if (isLiveAgentRunning(child)) runningDescendants.push(child);
    }
  };
  visit(root);

  return { directChildren, postOrderDescendants, runningDescendants };
}

/** 分批实时刷新多个子任务快照，在真正删除前杜绝「刚启动运行就被误删」的竞态。 */
async function refreshAgentsInBatches(
  api: PaseoApi,
  agents: readonly LiveAgentSnapshot[],
): Promise<Map<string, LiveAgentSnapshot | null>> {
  const results = new Map<string, LiveAgentSnapshot | null>();
  for (let index = 0; index < agents.length; index += REFRESH_BATCH_SIZE) {
    const batch = agents.slice(index, index + REFRESH_BATCH_SIZE);
    const refreshed = await Promise.all(
      batch.map(async (item) => {
        const snapshot = await withTimeout(api.agents.ref(item.id).refresh(), `refreshAgent(${item.id})`);
        return [item.id, snapshot?.agent ?? null] as const;
      }),
    );
    for (const [id, agent] of refreshed) results.set(id, agent);
  }
  return results;
}

async function detachChildAgent(daemon: DeleteChatDaemon, api: PaseoApi, child: LiveAgentSnapshot): Promise<boolean> {
  const run = async () => {
    if (typeof daemon.detachAgent === "function") {
      await withTimeout(daemon.detachAgent(child.id), `detachAgent(${child.id})`);
      return;
    }
    await withTimeout(api.agents.ref(child.id).detach(), `detachAgent(${child.id})`);
  };
  try {
    await run();
    return true;
  } catch (error) {
    // 已归档子任务在部分 daemon 版本下不支持再次解绑，此时仅忽略解绑步骤，不阻断删除已归档父会话。
    if (child.archivedAt) return false;
    throw error;
  }
}

function inspectError(error: string): DeleteChatInspectResult {
  return {
    ok: false,
    deletable: false,
    blockedReason: null,
    title: null,
    archived: false,
    subtaskCount: 0,
    directSubtaskCount: 0,
    runningSubtaskCount: 0,
    canDeleteTree: false,
    error,
  };
}

function executeResult(partial: Partial<DeleteChatExecuteResult> & { ok: boolean }): DeleteChatExecuteResult {
  return {
    deletedIds: [],
    detachedIds: [],
    blockedReason: null,
    runningSubtaskCount: 0,
    error: null,
    ...partial,
  };
}

/**
 * 注册 Plus 永久删除对话 RPC（`plus.delete-chat.inspect` 与 `plus.delete-chat.execute`）。
 *
 * 安全不变量：
 * 1. 任何时候绝不删除处于运行态的会话；
 * 2. 选择 `tree` 时，必须在删除第一个会话之前先校验整棵子任务树的实时状态均非运行中；
 * 3. 选择 `self` 时，先将直接子任务解绑独立保留，再复检目标会话状态后删除；
 * 4. 无论完整成功还是中途失败，只要有已删除 ID 就会触发 `onDeleted` 清理插件侧残留标记，并在 finally 关闭 daemon 连接。
 */
export function registerDeleteChatServer(
  server: PluginServerContext,
  options: RegisterDeleteChatServerOptions = {},
): void {
  const connect = options.connect ?? defaultConnectDaemon;
  const resolveApi = options.resolveApi ?? workspaceApi;

  server.handle(plusDeleteChatInspectRpc, async ({ agentId }, context): Promise<DeleteChatInspectResult> => {
    if (!AGENT_ID_PATTERN.test(agentId)) return inspectError("Invalid agent ID.");
    if (!context?.paseo) return inspectError("Paseo API is unavailable.");
    let daemon: DeleteChatDaemon | null = null;
    try {
      daemon = await connect();
      if (!daemon) return inspectError("Could not reach the Paseo daemon.");
      if (typeof daemon.deleteAgent !== "function") {
        return {
          ok: true,
          deletable: false,
          blockedReason: "unsupported",
          title: null,
          archived: false,
          subtaskCount: 0,
          directSubtaskCount: 0,
          runningSubtaskCount: 0,
          canDeleteTree: false,
          error: null,
        };
      }

      const api = await resolveApi(context.paseo);
      const snapshot = await withTimeout(api.agents.ref(agentId).refresh(), "refreshAgent");
      const root = snapshot?.agent ?? null;
      if (!root) {
        return {
          ok: true,
          deletable: false,
          blockedReason: "not_found",
          title: null,
          archived: false,
          subtaskCount: 0,
          directSubtaskCount: 0,
          runningSubtaskCount: 0,
          canDeleteTree: false,
          error: null,
        };
      }
      if (root.background) {
        return {
          ok: true,
          deletable: false,
          blockedReason: "background",
          title: root.title ?? null,
          archived: Boolean(root.archivedAt),
          subtaskCount: 0,
          directSubtaskCount: 0,
          runningSubtaskCount: 0,
          canDeleteTree: false,
          error: null,
        };
      }

      const running = isLiveAgentRunning(root);
      const allAgents = await listAllAgents(api, Boolean(root.archivedAt));
      const tree = collectDescendantTree(root, allAgents);
      const deletable = !running;
      return {
        ok: true,
        deletable,
        blockedReason: running ? "running" : null,
        title: root.title ?? null,
        archived: Boolean(root.archivedAt),
        subtaskCount: tree.postOrderDescendants.length,
        directSubtaskCount: tree.directChildren.length,
        runningSubtaskCount: tree.runningDescendants.length,
        canDeleteTree: deletable && tree.runningDescendants.length === 0,
        error: null,
      };
    } catch (error) {
      return inspectError(errorMessage(error));
    } finally {
      await daemon?.close().catch(() => {});
    }
  });

  server.handle(plusDeleteChatExecuteRpc, async ({ agentId, scope }, context): Promise<DeleteChatExecuteResult> => {
    if (!AGENT_ID_PATTERN.test(agentId)) return executeResult({ ok: false, error: "Invalid agent ID." });
    if (!context?.paseo) return executeResult({ ok: false, error: "Paseo API is unavailable." });

    const deletedIds: string[] = [];
    const detachedIds: string[] = [];
    let daemon: DeleteChatDaemon | null = null;
    try {
      daemon = await connect();
      if (!daemon) return executeResult({ ok: false, error: "Could not reach the Paseo daemon." });
      if (typeof daemon.deleteAgent !== "function") {
        return executeResult({ ok: false, blockedReason: "unsupported", error: "This Paseo cannot delete agents." });
      }

      const api = await resolveApi(context.paseo);
      const initial = await withTimeout(api.agents.ref(agentId).refresh(), "refreshAgent");
      const root = initial?.agent ?? null;
      if (!root) return executeResult({ ok: false, blockedReason: "not_found" });
      if (root.background) return executeResult({ ok: false, blockedReason: "background" });
      if (isLiveAgentRunning(root)) return executeResult({ ok: false, blockedReason: "running" });

      const allAgents = await listAllAgents(api, Boolean(root.archivedAt));
      const tree = collectDescendantTree(root, allAgents);

      if (scope === "tree") {
        // 先并发刷新整棵树（含根节点）再决定是否执行，保证「有任一运行中成员则零删除」。
        const refreshedMap = await refreshAgentsInBatches(api, [...tree.postOrderDescendants, root]);
        const freshRoot = refreshedMap.get(root.id);
        if (!freshRoot) return executeResult({ ok: false, blockedReason: "not_found" });
        if (freshRoot.background) return executeResult({ ok: false, blockedReason: "background" });
        if (isLiveAgentRunning(freshRoot)) return executeResult({ ok: false, blockedReason: "running" });

        const liveTargets: LiveAgentSnapshot[] = [];
        let runningSubtasks = 0;
        for (const child of tree.postOrderDescendants) {
          const freshChild = refreshedMap.get(child.id);
          if (!freshChild) continue;
          if (isLiveAgentRunning(freshChild)) runningSubtasks += 1;
          else liveTargets.push(freshChild);
        }
        if (runningSubtasks > 0) {
          return executeResult({
            ok: false,
            blockedReason: "running_subtasks",
            runningSubtaskCount: runningSubtasks,
          });
        }

        // 后序逐个删除：先删最深层子任务，最后删父会话本身。
        for (const target of [...liveTargets, freshRoot]) {
          await withTimeout(daemon.deleteAgent(target.id), `deleteAgent(${target.id})`);
          deletedIds.push(target.id);
        }
        return executeResult({ ok: true, deletedIds, detachedIds });
      }

      // scope === "self"：先解除直接子任务的父子绑定，避免子任务变成悬空关联。
      for (const child of tree.directChildren) {
        const detached = await detachChildAgent(daemon, api, child);
        if (detached) detachedIds.push(child.id);
      }

      if (detachedIds.length > 0) {
        // 解绑过程存在异步窗口，删除父会话前最后再复检一次状态，避免打断刚刚开始运行的对话。
        const rechecked = await withTimeout(api.agents.ref(root.id).refresh(), "refreshAgent");
        const freshRoot = rechecked?.agent ?? null;
        if (!freshRoot) return executeResult({ ok: false, detachedIds, blockedReason: "not_found" });
        if (isLiveAgentRunning(freshRoot)) return executeResult({ ok: false, detachedIds, blockedReason: "running" });
      }

      await withTimeout(daemon.deleteAgent(root.id), `deleteAgent(${root.id})`);
      deletedIds.push(root.id);
      return executeResult({ ok: true, deletedIds, detachedIds });
    } catch (error) {
      return executeResult({
        ok: false,
        deletedIds,
        detachedIds,
        error: errorMessage(error),
      });
    } finally {
      if (deletedIds.length > 0 && options.onDeleted) {
        await Promise.resolve(options.onDeleted(deletedIds)).catch((error: unknown) => {
          console.error("[better-paseo] clear marks after delete-chat", error);
        });
      }
      await daemon?.close().catch(() => {});
    }
  });
}
