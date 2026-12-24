import type { PaseoApi, PaseoProject, PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import { z } from "zod";
import { distinctLabels } from "../tasks/board/filter-options";
import { matchesSearch, searchWords } from "../tasks/board/search";
import type { WorkspaceOption } from "../tasks/data";
import { devicePreferenceStorage } from "../tasks/device-preferences";
import { LANE_ORDER, type LaneId, type LaneModel, type TaskCard } from "../tasks/model";

const savedSelectionSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  mode: z.string().optional(),
  projectId: z.string().optional(),
  workspaceId: z.string().optional(),
});

export type SavedNewConversationSelection = z.infer<typeof savedSelectionSchema>;

export interface ReadyProviderModel {
  id: string;
  label?: string;
  isSelectable?: boolean;
  isDefault?: boolean;
  thinkingOptions?: readonly { id: string; label?: string }[];
  defaultThinkingOptionId?: string | null;
}

export interface ProviderModeOption {
  id: string;
  label: string;
}

export interface ReadyProvider {
  provider: string;
  label: string;
  models?: readonly ReadyProviderModel[];
  modes?: readonly ProviderModeOption[];
}

export interface CreationAttempt {
  payload: string;
  key: string;
}

export interface LocalWorkspaceEntry {
  id: string;
  name: string;
  folder?: string | null;
  projectId: string | null;
  projectName: string;
  projectKey: string | null;
  projectIcon: string | null;
  projectPath: string | null;
  latestAt: number;
}

export interface LocalProjectEntry {
  key: string;
  projectId: string | null;
  projectName: string;
  projectKey: string | null;
  projectIcon: string | null;
  projectPath: string | null;
  isGit: boolean;
  latestAt: number;
  workspaces: LocalWorkspaceEntry[];
}

export interface RecentConversationEntry {
  card: TaskCard;
  id: string;
  title: string;
  lane: LaneId;
  projectId: string | null;
  projectName: string | null;
  workspaceName: string | null;
  updatedAt: number;
}

export const NO_PROJECT_ID = "no-project";
export const NEW_DIR_WORKSPACE = "__new_dir__";
export const NEW_WORKTREE_WORKSPACE = "__new_worktree__";

function selectionStorage(hostId: string) {
  // 同名服务商在不同主机上的工作区和模型可能不同，偏好按主机隔离存储。
  return devicePreferenceStorage(`paseo/better-paseo-plus/tasks/new-agent/v1/${hostId}`);
}

export async function readSavedSelection(hostId: string): Promise<SavedNewConversationSelection | null> {
  try {
    const raw = await selectionStorage(hostId).read();
    return raw ? savedSelectionSchema.parse(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export async function writeSavedSelection(hostId: string, value: SavedNewConversationSelection): Promise<void> {
  try {
    await selectionStorage(hostId).write(JSON.stringify(value));
  } catch {
    // 对话已经创建成功，偏好写入失败不阻断流程。
  }
}

/**
 * 为创建工作区和创建对话各自生成幂等请求键；
 * 网络抖动导致用户重试同一操作时复用原键，避免重复建出多个会话。
 */
export function nextRequestKey(previous: { current: CreationAttempt | null }, input: unknown): string {
  const payload = JSON.stringify(input);
  if (previous.current?.payload !== payload) {
    previous.current = { payload, key: `board-${Date.now()}-${Math.random().toString(36).slice(2)}` };
  }
  return previous.current.key;
}

/**
 * 兼容不同 Paseo 版本的 provider 就绪状态：
 * - 旧版协议返回 `status: "ready"`，0.22+ 宿主可能返回 `status: "available"`；
 * - 线协议里 `enabled` 为可选字段（默认启用），仅 `enabled === false` 表示已停用。
 */
export function isProviderReady(entry: { enabled?: boolean; status?: string }): boolean {
  if (entry.enabled === false) return false;
  return entry.status === "ready" || entry.status === "available" || entry.status === undefined;
}

/**
 * 读取当前主机可用的 Agent 服务列表：
 * 1. 先拉取 snapshot；若仍有 provider 处于懒加载 `loading`，尝试短时等待 `waitForReady`；
 * 2. 若 snapshot 未标出可用项，降级调用 `listAvailable()` 并剔除明确禁用的 provider。
 */
export async function loadReadyProviders(api: Pick<PaseoApi, "providers">): Promise<ReadyProvider[]> {
  let snapshot = await api.providers.snapshot();
  if (snapshot.entries.some((entry) => entry.status === "loading") && typeof api.providers.waitForReady === "function") {
    try {
      snapshot = await api.providers.waitForReady({ timeoutMs: 8000 });
    } catch {
      // 懒加载超时后回退到已拿到的快照，避免单个异常服务拖住整个入口。
    }
  }
  const disabled = new Set(snapshot.entries.filter((entry) => entry.enabled === false).map((entry) => entry.provider));
  const labels = new Map(snapshot.entries.map((entry) => [entry.provider, entry.label || entry.provider]));
  const modelsByProvider = new Map(snapshot.entries.map((entry) => [entry.provider, entry.models]));
  const modesByProvider = new Map(snapshot.entries.map((entry) => [entry.provider, entry.modes]));

  const ready: ReadyProvider[] = snapshot.entries
    .filter(isProviderReady)
    .map((entry) => ({
      provider: entry.provider,
      label: entry.label || entry.provider,
      models: entry.models,
      modes: entry.modes?.map((mode) => ({ id: mode.id, label: mode.label })),
    }));

  if (ready.length > 0 || typeof api.providers.listAvailable !== "function") {
    return ready;
  }

  try {
    const availability = await api.providers.listAvailable();
    return availability.providers
      .filter((entry) => entry.available && !disabled.has(entry.provider))
      .map((entry) => ({
        provider: entry.provider,
        label: labels.get(entry.provider) ?? entry.provider,
        models: modelsByProvider.get(entry.provider),
        modes: modesByProvider.get(entry.provider)?.map((mode) => ({ id: mode.id, label: mode.label })),
      }));
  } catch {
    return ready;
  }
}

/** 并行读取单个 Agent 服务商的可选模型与权限模式（失败时自动降级到快照数据）。 */
export async function loadProviderCatalog(
  api: Pick<PaseoApi, "providers">,
  provider: string,
  readyEntry?: ReadyProvider,
): Promise<{ models: ReadyProviderModel[]; modes: ProviderModeOption[]; error: string | null }> {
  let rawModels: readonly ReadyProviderModel[] = [];
  let rawModes: readonly ProviderModeOption[] = readyEntry?.modes ?? [];
  let catalogError: string | null = null;

  const [modelsRes, modesRes] = await Promise.all([
    api.providers.listModels(provider).catch((reason: unknown) => {
      catalogError = reason instanceof Error ? reason.message : String(reason);
      return null;
    }),
    typeof api.providers.listModes === "function"
      ? api.providers.listModes(provider).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (modelsRes?.error) catalogError = modelsRes.error;
  if (modelsRes?.models?.length) rawModels = modelsRes.models;
  else if (readyEntry?.models?.length) rawModels = readyEntry.models;

  if (modesRes?.modes?.length) {
    rawModes = modesRes.modes.map((mode) => ({ id: mode.id, label: mode.label }));
  }

  const models = rawModels.filter((item) => item.isSelectable !== false);
  return { models, modes: [...rawModes], error: models.length ? null : catalogError };
}

/** 扫描当前本机看板卡片，汇总工作区活跃度、最近卡片以及可接续的历史对话。 */
export function collectLocalBoardState(lanes: Record<string, LaneModel>): {
  workspaceLatestAt: Map<string, number>;
  workspaceLatestCard: Map<string, TaskCard>;
  hostLatestCard: TaskCard | undefined;
  providerLatestCard: Map<string, TaskCard>;
  continuable: RecentConversationEntry[];
} {
  const workspaceLatestAt = new Map<string, number>();
  const workspaceLatestCard = new Map<string, TaskCard>();
  const providerLatestCard = new Map<string, TaskCard>();
  const seen = new Set<string>();
  const continuable: RecentConversationEntry[] = [];
  let hostLatestCard: TaskCard | undefined;
  let hostLatestAt = -1;

  for (const laneId of LANE_ORDER) {
    const lane = lanes[laneId];
    if (!lane) continue;
    for (const card of lane.cards) {
      if (card.subagent || (card.host && !card.host.local)) continue;
      const at = Date.parse(card.timing.updatedAt || card.timing.createdAt || "") || 0;
      if (at > hostLatestAt) {
        hostLatestAt = at;
        hostLatestCard = card;
      }
      const wsId = card.location.workspaceId;
      if (wsId && at >= (workspaceLatestAt.get(wsId) ?? -1)) {
        workspaceLatestAt.set(wsId, at);
        workspaceLatestCard.set(wsId, card);
      }
      if (card.provider) {
        const prev = providerLatestCard.get(card.provider);
        const prevAt = prev ? (Date.parse(prev.timing.updatedAt || prev.timing.createdAt || "") || 0) : -1;
        if (at >= prevAt) providerLatestCard.set(card.provider, card);
      }
      // 未归档的本机真实对话均可直接接续（发追问或直达侧栏）。
      if (!card.archived && !seen.has(card.id)) {
        seen.add(card.id);
        continuable.push({
          card,
          id: card.id,
          title: card.title.trim() || card.location.workspaceTitle || card.location.workspaceName || card.id,
          lane: laneId,
          projectId: card.location.projectId ?? null,
          projectName: card.location.projectName ?? null,
          workspaceName: card.location.workspaceTitle ?? card.location.workspaceName ?? null,
          updatedAt: at,
        });
      }
    }
  }

  continuable.sort((a, b) => b.updatedAt - a.updatedAt);
  return { workspaceLatestAt, workspaceLatestCard, hostLatestCard, providerLatestCard, continuable };
}

/** 按关键词过滤可接续对话；未输入搜索词时，优先把当前所选项目的对话排到前面。 */
export function filterContinuableConversations(
  items: readonly RecentConversationEntry[],
  query: string,
  preferProjectId?: string | null,
): RecentConversationEntry[] {
  const words = searchWords(query);
  const matched = words.length
    ? items.filter((item) => matchesSearch([item.title, item.projectName ?? undefined, item.workspaceName ?? undefined], words))
    : [...items];
  if (!preferProjectId || words.length) return matched;
  return matched.sort((a, b) => {
    const aMatch = Number(a.projectId === preferProjectId);
    const bMatch = Number(b.projectId === preferProjectId);
    if (aMatch !== bMatch) return bMatch - aMatch;
    return b.updatedAt - a.updatedAt;
  });
}

/** 整理本机项目及其工作区（合并目录中的空项目），按最近活跃度降序排列。 */
export function buildLocalProjects(input: {
  workspaces: readonly WorkspaceOption[];
  catalog: readonly PaseoProject[] | null;
  workspaceLatestAt: ReadonlyMap<string, number>;
  preferredWorkspaceId?: string;
}): LocalProjectEntry[] {
  const local = input.workspaces.filter((item) => !item.foreign);
  const catalogById = new Map((input.catalog ?? []).map((item) => [item.projectId, item]));
  const map = new Map<string, {
    key: string;
    projectId: string | null;
    projectName: string;
    projectKey: string | null;
    projectIcon: string | null;
    projectPath: string | null;
    isGit: boolean;
    rawWorkspaces: WorkspaceOption[];
  }>();

  for (const ws of local) {
    const key = ws.projectId ?? NO_PROJECT_ID;
    const cat = ws.projectId ? catalogById.get(ws.projectId) : undefined;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        key,
        projectId: ws.projectId,
        projectName: cat?.projectCustomName?.trim() || cat?.projectDisplayName || ws.projectName,
        projectKey: ws.projectKey ?? null,
        projectIcon: ws.projectIcon ?? null,
        projectPath: cat?.projectRootPath || ws.projectPath || null,
        isGit: cat?.projectKind === "git",
        rawWorkspaces: [],
      };
      map.set(key, entry);
    }
    entry.rawWorkspaces.push(ws);
  }

  for (const project of input.catalog ?? []) {
    if (!project.projectRootPath || map.has(project.projectId)) continue;
    map.set(project.projectId, {
      key: project.projectId,
      projectId: project.projectId,
      projectName: project.projectCustomName?.trim() || project.projectDisplayName,
      projectKey: null,
      projectIcon: null,
      projectPath: project.projectRootPath,
      isGit: project.projectKind === "git",
      rawWorkspaces: [],
    });
  }

  const projects: LocalProjectEntry[] = [];
  for (const item of map.values()) {
    const labeled = distinctLabels(
      item.rawWorkspaces.map((ws) => ({ id: ws.id, label: ws.name, count: 0, on: false })),
      item.rawWorkspaces,
    );
    const labelById = new Map(labeled.map((entry) => [entry.id, entry.label]));
    const workspaces: LocalWorkspaceEntry[] = item.rawWorkspaces
      .map((ws) => ({
        id: ws.id,
        name: labelById.get(ws.id) ?? ws.name,
        folder: ws.folder,
        projectId: item.projectId,
        projectName: item.projectName,
        projectKey: item.projectKey,
        projectIcon: item.projectIcon,
        projectPath: item.projectPath,
        latestAt: ws.id === input.preferredWorkspaceId
          ? Number.MAX_SAFE_INTEGER
          : (input.workspaceLatestAt.get(ws.id) ?? 0),
      }))
      .sort((a, b) => (b.latestAt - a.latestAt) || a.name.localeCompare(b.name));

    const latestAt = workspaces.reduce((max, ws) => Math.max(max, ws.latestAt), 0);
    projects.push({
      key: item.key,
      projectId: item.projectId,
      projectName: item.projectName,
      projectKey: item.projectKey,
      projectIcon: item.projectIcon,
      projectPath: item.projectPath,
      isGit: item.isGit,
      latestAt,
      workspaces,
    });
  }

  projects.sort((a, b) => (b.latestAt - a.latestAt) || a.projectName.localeCompare(b.projectName));
  return projects;
}

/** 按「手动选择 > 上次偏好 > 当前选中卡片 > 看板筛选 > 主机最近卡片 > 首个可用」决定默认服务商。 */
export function pickDefaultProvider(input: {
  ready: readonly ReadyProvider[];
  override?: string;
  saved?: SavedNewConversationSelection | null;
  selectedCard?: TaskCard;
  filterProvider?: string;
  hostLatestCard?: TaskCard;
}): string {
  const available = new Set(input.ready.map((item) => item.provider));
  const candidates = [
    input.override,
    input.saved?.provider,
    input.selectedCard?.provider,
    input.filterProvider,
    input.hostLatestCard?.provider,
    input.ready[0]?.provider,
  ];
  for (const candidate of candidates) {
    if (candidate && available.has(candidate)) return candidate;
  }
  return input.ready[0]?.provider ?? "";
}

/** 按「手动选择 > 工作区最近任务 > 上次偏好 > 当前选中卡片 > 同服务商最近任务 > 服务商默认」选出默认模型。 */
export function pickDefaultModel(input: {
  models: readonly ReadyProviderModel[];
  provider: string;
  override?: string;
  workspaceCard?: TaskCard;
  selectedCard?: TaskCard;
  providerCard?: TaskCard;
  saved?: SavedNewConversationSelection | null;
}): ReadyProviderModel | undefined {
  if (!input.models.length) return undefined;
  const preferred = [
    input.override,
    input.workspaceCard?.provider === input.provider ? input.workspaceCard.model : undefined,
    input.saved?.provider === input.provider ? input.saved.model : undefined,
    input.selectedCard?.provider === input.provider ? input.selectedCard.model : undefined,
    input.providerCard?.provider === input.provider ? input.providerCard.model : undefined,
  ];
  for (const id of preferred) {
    if (!id) continue;
    const hit = input.models.find((item) => item.id === id);
    if (hit) return hit;
  }
  return input.models.find((item) => item.isDefault) ?? input.models[0];
}

/** 根据项目与模式构造创建工作区的 source 参数。 */
export function buildWorkspaceSource(project: Pick<LocalProjectEntry, "projectId" | "projectPath" | "isGit">, worktree: boolean): PaseoWorkspaceCreateOptions["source"] {
  if (!project.projectId || !project.projectPath) {
    throw new Error("Missing project path");
  }
  return worktree && project.isGit
    ? { kind: "worktree", projectId: project.projectId, cwd: project.projectPath, action: "branch-off" }
    : { kind: "directory", projectId: project.projectId, path: project.projectPath };
}

export interface AgentImagePayload {
  data: string;
  mimeType: string;
}

/** 向已有对话发送追问（可选附带图片）：运行中优先排队发送（兼容旧版宿主自动回退普通 send）。 */
export async function sendFollowUpMessage(
  api: Pick<PaseoApi, "agents">,
  card: Pick<TaskCard, "id" | "status">,
  text: string,
  images?: readonly AgentImagePayload[],
): Promise<void> {
  const handle = api.agents.ref(card.id);
  const imageOpts = images?.length ? { images: [...images] } : undefined;
  if (card.status === "running") {
    try {
      // 锁定的 0.16 类型定义早于新版本加入的 "queue" 选项；旧版宿主不支持时会走下方回退。
      const queueOptions = { activeTurnBehavior: "queue", ...imageOpts } as unknown as Parameters<typeof handle.send>[1];
      await handle.send(text, queueOptions);
      return;
    } catch {
      // 旧版宿主不支持插件队列发送时回退普通 send。
    }
  }
  await handle.send(text, imageOpts);
}
