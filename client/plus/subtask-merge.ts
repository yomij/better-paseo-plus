import {
  LANE_ORDER,
  hostKeyOf,
  searchMessageKey,
  taskKey,
  type BoardFilters,
  type LaneId,
  type LaneModel,
  type StatusKind,
  type TaskCard,
  type TaskChild,
} from "../tasks/model";

/**
 * 看板子代理归并引擎（Plus 定制）。
 *
 * 上下游链路：
 * 1. 上游：`client/tasks/data/index.ts` 的 `filterLanes` 在 `filters.hideSubtasks === true` 时委托本模块处理；
 *    `summarizeCountLanes` 调用 `collectMergedQuestions` 收集被归并子代理的待回答问题，保证侧边栏入口不漏题。
 * 2. 下游：`TaskCardView` / `SubtaskRow` / `UrgentSubtaskBlock` 读取展平后的树形 `children`（含 `depth`、
 *    `parentId`、`permission`、`error`、`matched`）以及 `bubbledFromChild` 渲染父卡片与自动展开异常子项。
 *
 * 核心规则：
 * - Paseo 子代理与 Provider 内置子代理（Claude/Codex/OMP/Pi 等）统一归并到当前看板上的最顶层有效祖先节点；
 * - 归档隔离：活跃子代理不归入已归档父节点，已归档子代理不污染活跃父节点；双方同为已归档时可归并（含历史断开记录）；
 * - 孤儿保护：父节点不在当前看板（例如超出 24h/7d 时间窗口）的子代理保留为独立卡片，避免任务凭空消失；
 * - 泳道上浮：非归档根节点按「自己 + 全部归并子孙」中最紧急的状态决定最终泳道：
 *   真实待输入（审批/提问） > 失败（待查看） > 运行中 > 手动待继续/新空对话 > 待查看未读 > 已完成；
 * - 搜索/筛选保父显子：只要子树内任一子孙命中筛选或搜索，父卡片保留在看板上并标记命中的子项以自动展开。
 */

/** 归并泳道冒泡优先级（数值越小越紧急）。 */
export const MERGE_URGENCY = {
  blockingInput: 0,
  failed: 1,
  running: 2,
  manualInput: 3,
  unread: 4,
  done: 5,
  archived: 6,
} as const;

const CHILD_STATUS_RANK: Readonly<Record<StatusKind, number>> = {
  needs_input: 0,
  failed: 1,
  running: 2,
  unread: 3,
  done: 4,
  archived: 5,
};

const COMPARE_TEXT: (left: string, right: string) => number = (() => {
  const Collator = (globalThis as { Intl?: { Collator?: new () => { compare(left: string, right: string): number } } }).Intl?.Collator;
  if (typeof Collator === "function") {
    try {
      return new Collator().compare;
    } catch {
      // 运行环境无可用 Collator 时退回默认 localeCompare。
    }
  }
  return (left, right) => left.localeCompare(right);
})();

/** 计算单张卡片在归并上浮规则下的紧急度等级。 */
export function cardUrgencyRank(
  card: Pick<TaskCard, "lane" | "status" | "awaitingNextMessage" | "awaitingFirstMessage">,
): number {
  if (card.lane === "archived") return MERGE_URGENCY.archived;
  if (card.lane === "needs_input") {
    return card.awaitingNextMessage || card.awaitingFirstMessage
      ? MERGE_URGENCY.manualInput
      : MERGE_URGENCY.blockingInput;
  }
  if (card.lane === "review" && card.status === "failed") return MERGE_URGENCY.failed;
  if (card.lane === "running") return MERGE_URGENCY.running;
  if (card.lane === "review") return MERGE_URGENCY.unread;
  return MERGE_URGENCY.done;
}

/** 计算仅存在于 `TaskChild`（无对应看板卡片）记录的紧急度，用于与实体子卡共同排序。 */
function rawChildUrgencyRank(child: TaskChild): number {
  if (child.status === "archived" || child.lane === "archived") return MERGE_URGENCY.archived;
  if (child.status === "needs_input") {
    return child.awaitingNextMessage ? MERGE_URGENCY.manualInput : MERGE_URGENCY.blockingInput;
  }
  if (child.status === "failed") return MERGE_URGENCY.failed;
  if (child.status === "running") return MERGE_URGENCY.running;
  if (child.status === "unread") return MERGE_URGENCY.unread;
  return MERGE_URGENCY.done;
}

function parentSlotKey(card: Pick<TaskCard, "host">, parentId: string): string {
  const host = hostKeyOf(card);
  return host === null ? parentId : `${host}\u0000${parentId}`;
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function earliestIso(values: readonly (string | null | undefined)[]): string | null {
  let bestIso: string | null = null;
  let bestTime = Number.POSITIVE_INFINITY;
  for (const value of values) {
    const time = parseTimestamp(value);
    if (!Number.isFinite(time) || time >= bestTime) continue;
    bestTime = time;
    bestIso = value!;
  }
  return bestIso;
}

function latestIso(values: readonly (string | null | undefined)[]): string | null {
  let bestIso: string | null = null;
  let bestTime = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    const time = parseTimestamp(value);
    if (!Number.isFinite(time) || time <= bestTime) continue;
    bestTime = time;
    bestIso = value!;
  }
  return bestIso;
}

function hasActiveBoardFilter(filters: BoardFilters): boolean {
  return (
    filters.query.trim().length > 0 ||
    filters.workspaceIds.length > 0 ||
    filters.providers.length > 0 ||
    filters.labels.length > 0 ||
    filters.hosts != null
  );
}

/**
 * 判断子卡是否应归并到其直接父卡下。
 * - 实时父子关系：双方同为未归档，或双方同为已归档时归并；
 * - 历史断开关系（`parent.detached`）：仅双方同为已归档时归并（延续历史归档折叠语义）。
 */
function canMergeIntoParent(child: TaskCard, parent: TaskCard): boolean {
  const childArchived = child.lane === "archived";
  const parentArchived = parent.lane === "archived";
  if (childArchived !== parentArchived) return false;
  if (child.parent?.detached) return childArchived && parentArchived;
  return true;
}

/**
 * 从实体子卡构造归并后的 `TaskChild` 视图行。
 * 保留 `parentId`、`depth`、`error`、`permission`、`matched` 等扩展字段，供父卡片自动展开异常与树形缩进。
 */
function childRowFromCard(
  child: TaskCard,
  directParentId: string,
  depth: number,
  matched: boolean,
  fallbackRaw?: TaskChild,
): TaskChild {
  const isProvider = Boolean(child.subagent);
  return {
    id: child.id,
    title: child.title,
    status: child.status,
    ...(isProvider ? { kind: "provider" as const } : null),
    ...(child.subagent ? { subtitle: child.subagent.subtitle, subagentType: child.subagent.type ?? null } : null),
    ...(child.awaitingNextMessage ? { awaitingNextMessage: true } : null),
    provider: child.provider,
    modelLabel: child.modelLabel,
    thinkingLabel: child.thinkingLabel,
    modeLabel: child.modeLabel,
    context: child.context,
    lane: child.lane,
    timing: child.timing,
    ...(child.archived === "agent" ? { archived: "agent" as const } : null),
    ...(child.waitingOnSubtasks ? { waitingOnSubtasks: true } : null),
    ...(fallbackRaw?.stopless ? { stopless: true as const } : null),
    depth,
    parentId: directParentId,
    ...(child.status === "failed" && child.error ? { error: child.error } : null),
    ...(child.lane === "needs_input" && child.permission ? { permission: child.permission } : null),
    ...(matched ? { matched: true } : null),
  };
}

interface TreeBranch {
  /** 用于同级排序的整棵子树最紧急等级。 */
  rank: number;
  /** 运行中子项最早的回合开始时间（用于在同紧急度下按跑得最久优先排序）。 */
  runStart: number;
  /** 兜底标题排序键。 */
  title: string;
  /** 前序 DFS 展开后的所有行（包含当前分支节点本身与其全部后代）。 */
  rows: TaskChild[];
  /** 当前分支内全部归并的实体子卡（用于根节点泳道冒泡与匹配判断）。 */
  cards: TaskCard[];
}

function runStartMs(timing: TaskCard["timing"] | undefined): number {
  const time = parseTimestamp(timing?.turnStartedAt);
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

function compareBranches(left: TreeBranch, right: TreeBranch): number {
  if (left.rank !== right.rank) return left.rank - right.rank;
  if (left.rank === MERGE_URGENCY.running && left.runStart !== right.runStart) {
    return left.runStart - right.runStart;
  }
  return COMPARE_TEXT(left.title, right.title);
}

/**
 * 按归并子孙中最紧急的状态，对非归档根节点做泳道上浮。
 * 根节点自身已归档或自身本就最紧急时，不改动泳道和状态，仅替换 `children`。
 */
function applyBubbledLane(root: TaskCard, descendants: readonly TaskCard[], children: TaskChild[]): TaskCard {
  if (root.lane === "archived") {
    return children.length === 0 && root.children.length === 0 ? root : { ...root, children };
  }
  const rootRank = cardUrgencyRank(root);
  let bestRank = rootRank;
  for (const desc of descendants) {
    const rank = cardUrgencyRank(desc);
    if (rank < bestRank) bestRank = rank;
  }
  if (bestRank >= rootRank) {
    return { ...root, children };
  }
  // 下面分支表示有归并子孙比根节点自身更紧急：按最高优先级上浮泳道，保留根节点自身 `permission` / `error` / `readable`。
  if (bestRank === MERGE_URGENCY.blockingInput) {
    const waiting = descendants.filter((desc) => cardUrgencyRank(desc) === MERGE_URGENCY.blockingInput);
    const attentionAt = earliestIso(waiting.map((desc) => desc.timing.attentionAt ?? desc.timing.turnStartedAt ?? desc.timing.updatedAt));
    return {
      ...root,
      lane: "needs_input",
      status: "needs_input",
      bubbledFromChild: true,
      waitingOnSubtasks: undefined,
      awaitingFirstMessage: undefined,
      awaitingNextMessage: undefined,
      stoppedManually: undefined,
      timing: attentionAt ? { ...root.timing, attentionAt } : root.timing,
      children,
    };
  }
  if (bestRank === MERGE_URGENCY.failed) {
    const failed = descendants.filter((desc) => cardUrgencyRank(desc) === MERGE_URGENCY.failed);
    const attentionAt = latestIso([root.timing.attentionAt, ...failed.map((desc) => desc.timing.attentionAt ?? desc.timing.updatedAt)]);
    return {
      ...root,
      lane: "review",
      status: "failed",
      bubbledFromChild: true,
      waitingOnSubtasks: undefined,
      awaitingFirstMessage: undefined,
      awaitingNextMessage: undefined,
      stoppedManually: undefined,
      timing: attentionAt ? { ...root.timing, attentionAt } : root.timing,
      children,
    };
  }
  if (bestRank === MERGE_URGENCY.running) {
    return {
      ...root,
      lane: "running",
      status: "running",
      bubbledFromChild: true,
      waitingOnSubtasks: true,
      awaitingFirstMessage: undefined,
      awaitingNextMessage: undefined,
      stoppedManually: undefined,
      children,
    };
  }
  if (bestRank === MERGE_URGENCY.manualInput) {
    const waiting = descendants.filter((desc) => cardUrgencyRank(desc) === MERGE_URGENCY.manualInput);
    const attentionAt = earliestIso(waiting.map((desc) => desc.timing.attentionAt ?? desc.timing.updatedAt));
    return {
      ...root,
      lane: "needs_input",
      status: "needs_input",
      bubbledFromChild: true,
      waitingOnSubtasks: undefined,
      stoppedManually: undefined,
      timing: attentionAt ? { ...root.timing, attentionAt } : root.timing,
      children,
    };
  }
  // bestRank === MERGE_URGENCY.unread
  const unread = descendants.filter((desc) => cardUrgencyRank(desc) === MERGE_URGENCY.unread);
  const attentionAt = latestIso([root.timing.attentionAt, ...unread.map((desc) => desc.timing.attentionAt ?? desc.timing.updatedAt)]);
  return {
    ...root,
    lane: "review",
    status: "unread",
    bubbledFromChild: true,
    waitingOnSubtasks: undefined,
    stoppedManually: undefined,
    timing: attentionAt ? { ...root.timing, attentionAt } : root.timing,
    children,
  };
}

/**
 * 归并模式下的泳道构建主入口：
 * 1. 建立实体父子关系并消除任何潜在环；
 * 2. 将每棵树的所有归并子孙（含孙级与 Provider 子代理）以 DFS 前序展平挂到根节点；
 * 3. 按搜索/筛选执行「保父显子」过滤；
 * 4. 对存活根节点执行泳道最紧急状态冒泡并重新按各泳道默认顺序排列。
 */
export function mergeSubtasksInLanes(
  lanes: Record<LaneId, LaneModel>,
  filters: BoardFilters,
  matches: (card: TaskCard) => boolean,
  compareLane: (lane: LaneId) => (left: TaskCard, right: TaskCard) => number,
): Record<LaneId, LaneModel> {
  // 1. 收集当前看板所有真实代理卡（只有真实代理能作为父节点）。
  const realByKey = new Map<string, TaskCard>();
  const allCards: TaskCard[] = [];
  for (const laneId of LANE_ORDER) {
    for (const card of lanes[laneId].cards) {
      allCards.push(card);
      if (!card.subagent) realByKey.set(taskKey(card), card);
    }
  }

  // 2. 先解析真实代理之间的直接归并父指针，用于环检测。
  const realMergeParent = new Map<string, string>();
  for (const [key, card] of realByKey) {
    if (!card.parent) continue;
    const parentKey = parentSlotKey(card, card.parent.id);
    if (parentKey === key) continue;
    const parent = realByKey.get(parentKey);
    if (parent && canMergeIntoParent(card, parent)) {
      realMergeParent.set(key, parentKey);
    }
  }

  // 防环：若存在 A -> B -> A，断开构成环的边，避免整组任务从看板消失。
  const checked = new Set<string>();
  for (const startKey of realMergeParent.keys()) {
    if (checked.has(startKey)) continue;
    const visiting = new Set<string>();
    let cursor: string | undefined = startKey;
    while (cursor !== undefined) {
      if (checked.has(cursor)) break;
      visiting.add(cursor);
      const next = realMergeParent.get(cursor);
      if (next !== undefined && visiting.has(next)) {
        realMergeParent.delete(cursor);
        break;
      }
      cursor = next;
    }
    for (const key of visiting) checked.add(key);
  }

  // 3. 建立「父 realKey -> 直接归并子卡列表」索引，并标记哪些卡已被归并。
  const mergedCardKeys = new Set<string>();
  const directChildrenByParent = new Map<string, TaskCard[]>();
  const addMergedChild = (parentKey: string, child: TaskCard) => {
    mergedCardKeys.add(searchMessageKey(child));
    const list = directChildrenByParent.get(parentKey);
    if (list) list.push(child);
    else directChildrenByParent.set(parentKey, [child]);
  };

  for (const card of allCards) {
    if (card.subagent) {
      if (!card.parent) continue;
      const parentKey = parentSlotKey(card, card.parent.id);
      const parent = realByKey.get(parentKey);
      if (parent && canMergeIntoParent(card, parent)) {
        addMergedChild(parentKey, card);
      }
      continue;
    }
    const key = taskKey(card);
    const parentKey = realMergeParent.get(key);
    if (parentKey !== undefined) {
      addMergedChild(parentKey, card);
    }
  }

  // 预先收集保留在看板顶层的独立卡键，避免在父节点原始 `children` 中重复展示独立在外的子卡。
  const independentKeys = new Set<string>();
  for (const card of allCards) {
    if (!mergedCardKeys.has(searchMessageKey(card))) {
      independentKeys.add(searchMessageKey(card));
    }
  }

  const filterActive = hasActiveBoardFilter(filters);
  const queryActive = filters.query.trim().length > 0;
  const matchCache = new Map<string, boolean>();
  const matchesCached = (card: TaskCard): boolean => {
    const key = searchMessageKey(card);
    const cached = matchCache.get(key);
    if (cached !== undefined) return cached;
    const hit = matches(card);
    matchCache.set(key, hit);
    return hit;
  };

  // 4. 递归把一棵子树构建成按紧急度排序的 DFS 行列表。
  const buildSubtreeBranches = (
    parent: TaskCard,
    depth: number,
    rootMatches: boolean,
    visited: Set<string>,
  ): TreeBranch[] => {
    const parentKey = taskKey(parent);
    const mergedChildren = directChildrenByParent.get(parentKey) ?? [];
    const rawByKindAndId = new Map<string, TaskChild>();
    for (const raw of parent.children) {
      rawByKindAndId.set(`${raw.kind ?? "agent"}:${raw.id}`, raw);
    }
    const coveredRawKeys = new Set<string>();
    const branches: TreeBranch[] = [];

    for (const childCard of mergedChildren) {
      const rawKey = `${childCard.subagent ? "provider" : "agent"}:${childCard.id}`;
      coveredRawKeys.add(rawKey);
      const fallbackRaw = rawByKindAndId.get(rawKey);
      const childMatched = matchesCached(childCard);
      const highlightMatch = filterActive && childMatched && (queryActive || !rootMatches);
      const row = childRowFromCard(childCard, parent.id, depth, highlightMatch, fallbackRaw);

      let subBranches: TreeBranch[] = [];
      if (!childCard.subagent) {
        const childRealKey = taskKey(childCard);
        if (!visited.has(childRealKey)) {
          visited.add(childRealKey);
          subBranches = buildSubtreeBranches(childCard, depth + 1, rootMatches, visited);
          visited.delete(childRealKey);
        }
      }

      let rank = cardUrgencyRank(childCard);
      let runStart = childCard.lane === "running" ? runStartMs(childCard.timing) : Number.POSITIVE_INFINITY;
      const rows: TaskChild[] = [row];
      const cards: TaskCard[] = [childCard];
      for (const sub of subBranches) {
        if (sub.rank < rank) rank = sub.rank;
        if (sub.runStart < runStart) runStart = sub.runStart;
        rows.push(...sub.rows);
        cards.push(...sub.cards);
      }
      branches.push({ rank, runStart, title: childCard.title, rows, cards });
    }

    // 保留父节点原有 `children` 中未在当前泳道以独立卡存在的条目（例如历史未加载子项或归档标记）。
    for (const raw of parent.children) {
      const rawKey = `${raw.kind ?? "agent"}:${raw.id}`;
      if (coveredRawKeys.has(rawKey)) continue;
      // 若该子项因归档隔离作为独立卡留在看板上，仍允许在原父节点行保留引用，不丢上下文。
      const row: TaskChild = {
        ...raw,
        depth,
        parentId: raw.parentId ?? parent.id,
      };
      branches.push({
        rank: rawChildUrgencyRank(raw),
        runStart: raw.status === "running" ? runStartMs(raw.timing) : Number.POSITIVE_INFINITY,
        title: raw.title,
        rows: [row],
        cards: [],
      });
    }

    branches.sort(compareBranches);
    return branches;
  };

  // 5. 生成每个存活根节点（以及无法归并的孤儿卡）并分配到最终泳道。
  const buckets = new Map<LaneId, TaskCard[]>();
  for (const laneId of LANE_ORDER) buckets.set(laneId, []);

  for (const card of allCards) {
    if (mergedCardKeys.has(searchMessageKey(card))) continue;
    const rootMatches = matchesCached(card);

    if (card.subagent) {
      // 孤儿 Provider 子代理（父任务不在当前看板）：无法归并，按普通筛选保留。
      if (rootMatches) buckets.get(card.lane)!.push(card);
      continue;
    }

    const rootKey = taskKey(card);
    const hasMergedDescendants = (directChildrenByParent.get(rootKey)?.length ?? 0) > 0;
    if (!hasMergedDescendants) {
      // 没有需要归并的子卡：保持原对象引用不变（减少无谓重渲染）。
      if (rootMatches) buckets.get(card.lane)!.push(card);
      continue;
    }

    const visited = new Set<string>([rootKey]);
    const branches = buildSubtreeBranches(card, 0, rootMatches, visited);
    const rows: TaskChild[] = [];
    const descendants: TaskCard[] = [];
    for (const branch of branches) {
      rows.push(...branch.rows);
      descendants.push(...branch.cards);
    }

    const anyDescendantMatches = descendants.some(matchesCached);
    if (!rootMatches && !anyDescendantMatches) continue;

    // 避免无意义地把没有被归并的孤儿卡重复计入；`independentKeys` 已排除在 `descendants` 之外。
    void independentKeys;
    const mergedRoot = applyBubbledLane(card, descendants, rows);
    buckets.get(mergedRoot.lane)!.push(mergedRoot);
  }

  // 6. 组装输出泳道，保持原有分页状态并按各泳道规则排序。
  const out = {} as Record<LaneId, LaneModel>;
  for (const laneId of LANE_ORDER) {
    const cards = buckets.get(laneId)!;
    cards.sort(compareLane(laneId));
    out[laneId] = { ...lanes[laneId], cards };
  }
  return out;
}

/**
 * 判断一条子任务是否属于「需要自动在父卡片中露出」的异常或搜索命中项。
 * - `needs_input`：待审批/提问或待继续；
 * - `failed`：子代理执行失败；
 * - `matched`：归并模式下搜索/筛选直接命中该子项。
 */
export function isAutoExpandedSubtask(child: TaskChild): boolean {
  return child.status === "needs_input" || child.status === "failed" || child.matched === true;
}

/**
 * 筛选出需要自动在父卡片中展示的异常/命中子项（按原树形顺序保留紧急度）。
 */
export function autoExpandedSubtasks(children: readonly TaskChild[]): TaskChild[] {
  return children.filter(isAutoExpandedSubtask);
}

/**
 * 收集归并后处于 `needs_input` 泳道里的全部「提问类」真实卡片（含被归并的子代理）。
 * 供侧边栏待回答问题入口使用，避免归并后点击侧边栏警告数找不到子代理的提问。
 */
export function collectMergedQuestions(
  allLanes: Record<LaneId, LaneModel>,
  shownNeedsInput: readonly TaskCard[],
): TaskCard[] {
  const realByKey = new Map<string, TaskCard>();
  for (const laneId of LANE_ORDER) {
    for (const card of allLanes[laneId].cards) {
      if (!card.subagent) realByKey.set(taskKey(card), card);
    }
  }
  const seen = new Set<string>();
  const out: TaskCard[] = [];
  const pushIfQuestion = (card: TaskCard | undefined) => {
    if (!card) return;
    if (card.permission?.kind !== "question" && card.permission?.kind !== "other") return;
    const key = searchMessageKey(card);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(card);
  };
  for (const card of shownNeedsInput) {
    pushIfQuestion(card);
    if (card.children.length === 0) continue;
    const host = hostKeyOf(card);
    for (const child of card.children) {
      if (child.kind === "provider" || child.status !== "needs_input") continue;
      const key = host === null ? child.id : `${host}\u0000${child.id}`;
      pushIfQuestion(realByKey.get(key));
    }
  }
  return out;
}

/**
 * 树形感知的子任务排序：
 * - 平铺模式（未设置 `depth`）保留社区原有的平级紧急度排序；
 * - 归并模式（已按 DFS 树形排列并带 `depth`）保持父子相邻的树形顺序，避免把孙节点打乱脱离其父节点。
 */
export function sortSubtaskTree(children: readonly TaskChild[]): TaskChild[] {
  if (children.some((child) => (child.depth ?? 0) > 0)) {
    return [...children];
  }
  return children
    .map((child, index) => ({ child, index }))
    .sort((left, right) => {
      const rank = CHILD_STATUS_RANK[left.child.status] - CHILD_STATUS_RANK[right.child.status];
      if (rank !== 0) return rank;
      if (left.child.status === "running") {
        const a = runStartMs(left.child.timing);
        const b = runStartMs(right.child.timing);
        if (a !== b) return a < b ? -1 : 1;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.child);
}
