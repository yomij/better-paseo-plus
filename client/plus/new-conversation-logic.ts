import type { PaseoApi, PaseoProject, PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import { z } from "zod";
import { distinctLabels } from "../tasks/board/filter-options";
import { matchesSearch, searchWords } from "../tasks/board/search";
import type { WorkspaceOption } from "../tasks/data";
import { devicePreferenceStorage } from "../tasks/device-preferences";
import { LANE_ORDER, type LaneModel, type TaskCard } from "../tasks/model";

const savedSelectionSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  mode: z.string().optional(),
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

export interface ReadyProvider {
  provider: string;
  label: string;
  models?: readonly ReadyProviderModel[];
}

export interface CreationAttempt {
  payload: string;
  key: string;
}

export interface WorkspacePickerItem {
  kind: "workspace";
  key: string;
  workspaceId: string;
  name: string;
  projectId: string | null;
  projectName: string;
  projectKey: string | null;
  projectIcon: string | null;
  projectPath: string | null;
  badge?: "current" | "last";
}

export interface ProjectPickerItem {
  kind: "new-project";
  key: string;
  projectId: string;
  projectName: string;
  projectPath: string;
  projectKind?: string;
}

export type PickerRow = WorkspacePickerItem | ProjectPickerItem;

export interface PickerGroup {
  key: string;
  projectId: string | null;
  projectName: string;
  projectKey: string | null;
  projectIcon: string | null;
  projectPath: string | null;
  projectKind?: string;
  items: WorkspacePickerItem[];
}

export interface CreatableProject {
  projectId: string;
  projectName: string;
  projectPath: string;
  projectKey: string | null;
  projectIcon: string | null;
  isGit: boolean;
}

export const NO_PROJECT_ID = "no-project";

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

  const ready: ReadyProvider[] = snapshot.entries
    .filter(isProviderReady)
    .map((entry) => ({
      provider: entry.provider,
      label: entry.label || entry.provider,
      models: entry.models,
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
      }));
  } catch {
    return ready;
  }
}

/** 扫描当前本机看板所有卡片，提取每个工作区和整台主机的最近活跃记录。 */
export function collectLocalActivity(lanes: Record<string, LaneModel>): {
  workspaceLatestAt: Map<string, number>;
  workspaceLatestCard: Map<string, TaskCard>;
  hostLatestCard: TaskCard | undefined;
  providerLatestCard: Map<string, TaskCard>;
} {
  const workspaceLatestAt = new Map<string, number>();
  const workspaceLatestCard = new Map<string, TaskCard>();
  const providerLatestCard = new Map<string, TaskCard>();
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
    }
  }
  return { workspaceLatestAt, workspaceLatestCard, hostLatestCard, providerLatestCard };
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

/**
 * 为已选服务商自动解析最合适的默认模型（以及沿用合法的思考等级）：
 * 优先采用同一工作区最近任务 -> 上次偏好 -> 当前选中卡片 -> 本机同服务商最近任务 -> 服务商默认模型。
 */
export async function resolveAgentConfig(input: {
  api: Pick<PaseoApi, "providers">;
  provider: string;
  readyEntry?: ReadyProvider;
  workspaceCard?: TaskCard;
  selectedCard?: TaskCard;
  providerCard?: TaskCard;
  saved?: SavedNewConversationSelection | null;
  zh: boolean;
}): Promise<{ provider: string; model: string; thinkingOptionId?: string }> {
  const { api, provider, readyEntry, workspaceCard, selectedCard, providerCard, saved, zh } = input;
  let rawModels: readonly ReadyProviderModel[] = [];
  let catalogError: string | null = null;
  try {
    const catalog = await api.providers.listModels(provider);
    if (catalog.error) catalogError = catalog.error;
    if (catalog.models?.length) rawModels = catalog.models;
  } catch (reason) {
    catalogError = reason instanceof Error ? reason.message : String(reason);
  }
  if (!rawModels.length && readyEntry?.models?.length) {
    rawModels = readyEntry.models;
  }
  const selectable = rawModels.filter((item) => item.isSelectable !== false);
  if (!selectable.length) {
    throw new Error(catalogError || (zh ? "该 Agent 暂无可用模型，请切换底部其他 Agent" : "No selectable models for this provider. Switch provider below."));
  }

  const preferredModels = [
    workspaceCard?.provider === provider ? workspaceCard.model : undefined,
    saved?.provider === provider ? saved.model : undefined,
    selectedCard?.provider === provider ? selectedCard.model : undefined,
    providerCard?.provider === provider ? providerCard.model : undefined,
  ];
  let chosen = preferredModels
    .map((id) => (id ? selectable.find((item) => item.id === id) : undefined))
    .find((item): item is ReadyProviderModel => Boolean(item));
  if (!chosen) {
    chosen = selectable.find((item) => item.isDefault) ?? selectable[0]!;
  }

  const thinkingOptions = chosen.thinkingOptions ?? [];
  const savedThinking = saved?.provider === provider && saved?.model === chosen.id ? saved.thinking : undefined;
  const thinkingOptionId = savedThinking && thinkingOptions.some((item) => item.id === savedThinking)
    ? savedThinking
    : undefined;

  return { provider, model: chosen.id, ...(thinkingOptionId ? { thinkingOptionId } : null) };
}

/** 整理本机工作区与未建工作区的项目列表，按最近活跃度排序并支持关键词搜索。 */
export function buildPickerData(input: {
  workspaces: readonly WorkspaceOption[];
  catalog: readonly PaseoProject[] | null;
  workspaceLatestAt: ReadonlyMap<string, number>;
  currentWorkspaceId?: string;
  lastWorkspaceId?: string;
  query: string;
}): {
  groups: PickerGroup[];
  emptyProjects: ProjectPickerItem[];
  flatRows: PickerRow[];
  creatableProjects: CreatableProject[];
} {
  const local = input.workspaces.filter((item) => !item.foreign);
  const catalogById = new Map((input.catalog ?? []).map((item) => [item.projectId, item]));
  const grouped = new Map<string, {
    projectId: string | null;
    projectName: string;
    projectKey: string | null;
    projectIcon: string | null;
    projectPath: string | null;
    projectKind?: string;
    rawItems: WorkspaceOption[];
  }>();

  for (const ws of local) {
    const key = ws.projectId ?? NO_PROJECT_ID;
    const cat = ws.projectId ? catalogById.get(ws.projectId) : undefined;
    let group = grouped.get(key);
    if (!group) {
      group = {
        projectId: ws.projectId,
        projectName: cat?.projectCustomName?.trim() || cat?.projectDisplayName || ws.projectName,
        projectKey: ws.projectKey ?? null,
        projectIcon: ws.projectIcon ?? null,
        projectPath: cat?.projectRootPath || ws.projectPath || null,
        projectKind: cat?.projectKind,
        rawItems: [],
      };
      grouped.set(key, group);
    }
    group.rawItems.push(ws);
  }

  const scoreOf = (ws: WorkspaceOption) => {
    const base = input.workspaceLatestAt.get(ws.id) ?? 0;
    if (ws.id === input.currentWorkspaceId) return Number.MAX_SAFE_INTEGER;
    if (ws.id === input.lastWorkspaceId) return Number.MAX_SAFE_INTEGER - 1;
    return base;
  };

  const words = searchWords(input.query);
  const groups: PickerGroup[] = [];

  for (const [key, group] of grouped) {
    const labeled = distinctLabels(
      group.rawItems.map((ws) => ({ id: ws.id, label: ws.name, count: 0, on: false })),
      group.rawItems,
    );
    const labelById = new Map(labeled.map((item) => [item.id, item.label]));
    const sorted = [...group.rawItems].sort((a, b) => {
      const diff = scoreOf(b) - scoreOf(a);
      return diff !== 0 ? diff : (labelById.get(a.id) ?? a.name).localeCompare(labelById.get(b.id) ?? b.name);
    });
    const items: WorkspacePickerItem[] = [];
    for (const ws of sorted) {
      const displayName = labelById.get(ws.id) ?? ws.name;
      if (words.length && !matchesSearch([group.projectName, displayName, ws.folder ?? undefined], words)) continue;
      items.push({
        kind: "workspace",
        key: `ws:${ws.id}`,
        workspaceId: ws.id,
        name: displayName,
        projectId: group.projectId,
        projectName: group.projectName,
        projectKey: group.projectKey,
        projectIcon: group.projectIcon,
        projectPath: group.projectPath,
        badge: ws.id === input.currentWorkspaceId ? "current" : ws.id === input.lastWorkspaceId ? "last" : undefined,
      });
    }
    if (items.length > 0) {
      groups.push({
        key,
        projectId: group.projectId,
        projectName: group.projectName,
        projectKey: group.projectKey,
        projectIcon: group.projectIcon,
        projectPath: group.projectPath,
        projectKind: group.projectKind,
        items,
      });
    }
  }

  const groupScore = (group: PickerGroup) => {
    let max = -1;
    for (const item of group.items) {
      const ws = local.find((candidate) => candidate.id === item.workspaceId);
      if (ws) max = Math.max(max, scoreOf(ws));
    }
    return max;
  };
  groups.sort((a, b) => {
    const diff = groupScore(b) - groupScore(a);
    return diff !== 0 ? diff : a.projectName.localeCompare(b.projectName);
  });

  // 目录里尚无工作区的项目也列出来，点一下就能顺手建工作区并开聊。
  const emptyProjects: ProjectPickerItem[] = [];
  for (const project of input.catalog ?? []) {
    if (grouped.has(project.projectId) || !project.projectRootPath) continue;
    const projectName = project.projectCustomName?.trim() || project.projectDisplayName;
    if (words.length && !matchesSearch([projectName, project.projectRootPath], words)) continue;
    emptyProjects.push({
      kind: "new-project",
      key: `prj:${project.projectId}`,
      projectId: project.projectId,
      projectName,
      projectPath: project.projectRootPath,
      projectKind: project.projectKind,
    });
  }

  // 所有带有效项目路径的本机项目均支持「新建工作区」（不受当前工作区搜索词影响）。
  const creatableMap = new Map<string, CreatableProject>();
  for (const group of grouped.values()) {
    if (!group.projectId || !group.projectPath) continue;
    creatableMap.set(group.projectId, {
      projectId: group.projectId,
      projectName: group.projectName,
      projectPath: group.projectPath,
      projectKey: group.projectKey,
      projectIcon: group.projectIcon,
      isGit: group.projectKind === "git",
    });
  }
  for (const project of input.catalog ?? []) {
    if (!project.projectRootPath) continue;
    const existing = creatableMap.get(project.projectId);
    creatableMap.set(project.projectId, {
      projectId: project.projectId,
      projectName: project.projectCustomName?.trim() || project.projectDisplayName,
      projectPath: project.projectRootPath,
      projectKey: existing?.projectKey ?? null,
      projectIcon: existing?.projectIcon ?? null,
      isGit: project.projectKind === "git",
    });
  }

  const flatRows: PickerRow[] = [...groups.flatMap((group) => group.items), ...emptyProjects];
  return { groups, emptyProjects, flatRows, creatableProjects: [...creatableMap.values()] };
}

/** 根据所选项目构造创建工作区的 source 参数（支持共用目录或新建 Git Worktree）。 */
export function buildWorkspaceSource(project: CreatableProject, worktree: boolean): PaseoWorkspaceCreateOptions["source"] {
  return worktree && project.isGit
    ? { kind: "worktree", projectId: project.projectId, cwd: project.projectPath, action: "branch-off" }
    : { kind: "directory", projectId: project.projectId, path: project.projectPath };
}
