import {
  WORKSPACE_LABEL_COLORS,
  WORKSPACE_LABEL_COLOR_HEX,
  WORKSPACE_LABEL_MAX_LENGTH,
  normalizeWorkspaceLabelName,
  workspaceLabelColorFromHex,
  workspaceLabelHex,
  workspaceLabelKey,
  type WorkspaceLabelColor,
} from "../../shared/plus/workspace-labels-rpc";
import type { TaskLabel } from "../tasks/model";

/** 标签选择器内展示的一条标签项（同时携带 Paseo 颜色名和实际绘制色值）。 */
export interface LabelCatalogItem {
  name: string;
  color: WorkspaceLabelColor;
  hex: string;
}

/** 快速新建对话中待提交的标签项（可能是已有标签，也可能是尚未创建的新标签）。 */
export interface PendingLabelSelection {
  name: string;
  color: WorkspaceLabelColor;
  hex: string;
}

/** Paseo 10 种官方标签颜色的中英文提示名称，用于色块悬停提示和无障碍标签。 */
export const LABEL_COLOR_NAMES: Readonly<Record<WorkspaceLabelColor, { en: string; zh: string }>> = {
  violet: { en: "Violet", zh: "紫罗兰" },
  sky: { en: "Sky", zh: "天蓝" },
  emerald: { en: "Emerald", zh: "翠绿" },
  orange: { en: "Orange", zh: "橙色" },
  pink: { en: "Pink", zh: "粉色" },
  indigo: { en: "Indigo", zh: "靛蓝" },
  teal: { en: "Teal", zh: "青绿" },
  red: { en: "Red", zh: "红色" },
  amber: { en: "Amber", zh: "琥珀" },
  blue: { en: "Blue", zh: "蓝色" },
};

/**
 * 合并来自 daemon 目录、看板任务标签和当前工作区已贴标签，输出去重、按名称排序的目录。
 * 优先级：daemon 权威定义 > 看板任务标签 > 仅存在于工作区的标签名。
 */
export function buildLabelCatalog(options: {
  daemonLabels?: ReadonlyArray<{ name: string; color: string }> | null;
  boardLabels?: ReadonlyArray<TaskLabel>;
  assignedNames?: ReadonlyArray<string>;
  extraItems?: ReadonlyArray<PendingLabelSelection>;
}): LabelCatalogItem[] {
  const byKey = new Map<string, LabelCatalogItem>();

  const upsert = (rawName: string, rawColor: string | null | undefined, overwrite: boolean) => {
    const name = normalizeWorkspaceLabelName(rawName);
    const key = workspaceLabelKey(name);
    if (!key) return;
    if (!overwrite && byKey.has(key)) return;
    const color = workspaceLabelColorFromHex(rawColor);
    const hex = workspaceLabelHex(rawColor) ?? WORKSPACE_LABEL_COLOR_HEX[color];
    byKey.set(key, { name, color, hex });
  };

  for (const item of options.daemonLabels ?? []) upsert(item.name, item.color, true);
  for (const item of options.boardLabels ?? []) upsert(item.name, item.color, false);
  for (const item of options.extraItems ?? []) upsert(item.name, item.color, false);
  for (const rawName of options.assignedNames ?? []) upsert(rawName, undefined, false);

  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 按搜索词过滤标签列表，并按已选中优先（可选）或名称顺序返回。 */
export function filterLabelCatalog(
  catalog: readonly LabelCatalogItem[],
  query: string,
  assignedKeys?: ReadonlySet<string>,
): LabelCatalogItem[] {
  const needle = normalizeWorkspaceLabelName(query).toLowerCase();
  const matched = needle
    ? catalog.filter((item) => item.name.toLowerCase().includes(needle))
    : [...catalog];
  if (!assignedKeys || assignedKeys.size === 0) return matched;
  // 已贴在当前工作区的标签排在前面，便于快速取消勾选；其余按名称排序。
  return matched.sort((a, b) => {
    const aOn = assignedKeys.has(workspaceLabelKey(a.name)) ? 0 : 1;
    const bOn = assignedKeys.has(workspaceLabelKey(b.name)) ? 0 : 1;
    if (aOn !== bOn) return aOn - bOn;
    return a.name.localeCompare(b.name);
  });
}

/**
 * 判断当前搜索词是否允许作为新标签创建：
 * 要求归一化后非空、不超长、且目录中尚未存在同名标签（大小写不敏感）。
 */
export function creatableLabelName(query: string, catalog: readonly LabelCatalogItem[]): string | null {
  const normalized = normalizeWorkspaceLabelName(query);
  if (!normalized || normalized.length > WORKSPACE_LABEL_MAX_LENGTH) return null;
  const key = workspaceLabelKey(normalized);
  if (catalog.some((item) => workspaceLabelKey(item.name) === key)) return null;
  return normalized;
}

/** 校验编辑中的新标签名是否合法且不与其他已有标签重名。 */
export function validateRenamedLabel(
  currentName: string,
  draftName: string,
  catalog: readonly LabelCatalogItem[],
): { ok: true; normalized: string } | { ok: false; reason: "empty" | "too-long" | "duplicate" } {
  const normalized = normalizeWorkspaceLabelName(draftName);
  if (!normalized) return { ok: false, reason: "empty" };
  if (normalized.length > WORKSPACE_LABEL_MAX_LENGTH) return { ok: false, reason: "too-long" };
  const currentKey = workspaceLabelKey(currentName);
  const nextKey = workspaceLabelKey(normalized);
  if (nextKey !== currentKey && catalog.some((item) => workspaceLabelKey(item.name) === nextKey)) {
    return { ok: false, reason: "duplicate" };
  }
  return { ok: true, normalized };
}

/** 将标签名列表转为标准化的唯一键集合。 */
export function assignedLabelKeySet(names: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const name of names) {
    const key = workspaceLabelKey(name);
    if (key) set.add(key);
  }
  return set;
}

/**
 * 计算快速新建对话提交时需要向目标工作区同步的标签变更（新增与移除）。
 * - 新建工作区时 `initialNames` 为空数组，所有选中的标签都会作为 `assigned: true` 写入。
 * - 复用已有工作区时，只提交相对于原有标签的新增和移除项，避免多余 RPC。
 */
export function diffWorkspaceLabelAssignments(
  initialNames: readonly string[],
  desired: readonly PendingLabelSelection[],
): Array<{ name: string; color?: WorkspaceLabelColor; assigned: boolean }> {
  const initialMap = new Map<string, string>();
  for (const raw of initialNames) {
    const normalized = normalizeWorkspaceLabelName(raw);
    const key = workspaceLabelKey(normalized);
    if (key && !initialMap.has(key)) initialMap.set(key, normalized);
  }
  const desiredMap = new Map<string, PendingLabelSelection>();
  for (const item of desired) {
    const normalized = normalizeWorkspaceLabelName(item.name);
    const key = workspaceLabelKey(normalized);
    if (key && !desiredMap.has(key)) {
      desiredMap.set(key, { ...item, name: normalized });
    }
  }

  const ops: Array<{ name: string; color?: WorkspaceLabelColor; assigned: boolean }> = [];
  for (const [key, item] of desiredMap) {
    if (!initialMap.has(key)) {
      ops.push({ name: item.name, color: item.color, assigned: true });
    }
  }
  for (const [key, name] of initialMap) {
    if (!desiredMap.has(key)) {
      ops.push({ name, assigned: false });
    }
  }
  return ops;
}

/** 为新建标签按现有目录挑一个尽量不重复的默认颜色。 */
export function pickDefaultNewLabelColor(catalog: readonly LabelCatalogItem[]): WorkspaceLabelColor {
  const counts = new Map<WorkspaceLabelColor, number>();
  for (const color of WORKSPACE_LABEL_COLORS) counts.set(color, 0);
  for (const item of catalog) counts.set(item.color, (counts.get(item.color) ?? 0) + 1);
  let best: WorkspaceLabelColor = WORKSPACE_LABEL_COLORS[0];
  let bestCount = Infinity;
  for (const color of WORKSPACE_LABEL_COLORS) {
    const count = counts.get(color) ?? 0;
    if (count < bestCount) {
      best = color;
      bestCount = count;
    }
  }
  return best;
}

/** 构造一条新的待选标签项。 */
export function makePendingLabel(name: string, color: WorkspaceLabelColor): PendingLabelSelection {
  const normalized = normalizeWorkspaceLabelName(name);
  return {
    name: normalized,
    color,
    hex: WORKSPACE_LABEL_COLOR_HEX[color],
  };
}

interface ContainsLike {
  contains(node: unknown): boolean;
}

interface ClosestLike {
  closest?(selector: string): unknown;
}

/**
 * 判断一次 pointerdown 是否应该收起当前打开的弹层：
 * - 点击弹层或触发按钮自身内部：保持打开；
 * - 点击整张卡片外的遮罩层：交由遮罩层自身 onPress 处理，避免同一点击先关弹层又误关整个快速输入框；
 * - 点击快速输入框内部的其他区域（如主输入区、空白处或其他按钮）：立即收起。
 */
export function shouldDismissPopoverOnPointer(anchor: ContainsLike | null, target: unknown): boolean {
  if (!anchor || !target) return false;
  if (anchor.contains(target)) return false;
  const closest = (target as ClosestLike).closest;
  if (typeof closest === "function" && closest.call(target, '[data-testid="new-conversation-backdrop"]')) {
    return false;
  }
  return true;
}

/** 判断焦点进入某个元素时，是否已离开当前弹层容器。 */
export function shouldDismissPopoverOnFocus(anchor: ContainsLike | null, target: unknown): boolean {
  if (!anchor || !target) return false;
  return !anchor.contains(target);
}
