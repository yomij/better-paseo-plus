import type { ComposerCommandItem, ComposerFileItem } from "../../shared/plus/composer-autocomplete-rpc";

export interface ComposerTrigger {
  kind: "mention" | "slash";
  /** 触发符号（`@` 或 `/`）在文本中的索引位置。 */
  start: number;
  /** 当前光标位置（不包含后续未输入文本）。 */
  end: number;
  /** 触发符号之后到光标之间的检索关键词。 */
  query: string;
}

export type AutocompleteEntry =
  | { kind: "file"; key: string; item: ComposerFileItem }
  | { kind: "command"; key: string; item: ComposerCommandItem };

const MENTION_BOUNDARY = /^[\s([{"'（【「，。、:：;；]$/;

/**
 * 从当前光标位置向左识别 `@` 文件引用或 `/` 命令补全触发器：
 * - 邮箱 `name@example.com` 或路径 `src/index.ts` 中间的符号不会误触发；
 * - 遇到空白字符即结束扫描，确保只补全当前词元。
 */
export function detectComposerTrigger(text: string, cursor: number): ComposerTrigger | null {
  const end = Math.max(0, Math.min(cursor, text.length));
  let start = end;
  while (start > 0 && !/\s/.test(text[start - 1]!)) {
    start -= 1;
  }
  if (start === end) return null;

  const token = text.slice(start, end);
  const prevChar = start > 0 ? text[start - 1]! : "";

  if (token.startsWith("/")) {
    // `/` 只在句首或空白后触发，避免 URL 或相对路径误弹命令菜单。
    if (start === 0 || /\s/.test(prevChar)) {
      return { kind: "slash", start, end, query: token.slice(1) };
    }
    return null;
  }

  // 允许在开括号或标点后直接输入 `@`（例如 `看下(@foo`）。
  const atIndex = token.lastIndexOf("@");
  if (atIndex >= 0) {
    const absStart = start + atIndex;
    const beforeAt = absStart > 0 ? text[absStart - 1]! : "";
    if (absStart === 0 || MENTION_BOUNDARY.test(beforeAt)) {
      return { kind: "mention", start: absStart, end, query: text.slice(absStart + 1, end) };
    }
  }

  return null;
}

/** 将选中的文件相对路径或命令名称替换回输入框，并自动补一个尾部空格。 */
export function applyComposerCompletion(
  text: string,
  trigger: ComposerTrigger,
  insertion: string,
): { text: string; cursor: number } {
  const prefix = trigger.kind === "slash" ? "/" : "@";
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const injected = `${prefix}${insertion}${needsSpace ? " " : ""}`;
  return {
    text: `${before}${injected}${after}`,
    cursor: before.length + injected.length,
  };
}

/** 在客户端实时过滤并排序 `/` 命令与技能候选列表。 */
export function filterComposerCommands(
  commands: readonly ComposerCommandItem[],
  query: string,
  limit = 16,
): ComposerCommandItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return commands.slice(0, limit);

  const scored: Array<{ item: ComposerCommandItem; score: number }> = [];
  for (const item of commands) {
    const name = item.name.toLowerCase();
    const desc = item.description.toLowerCase();
    let score = -1;
    if (name === needle) score = 1000;
    else if (name.startsWith(needle)) score = 800;
    else if (name.includes(needle)) score = 600;
    else if (desc.includes(needle)) score = 350;
    else if (subsequenceMatch(name, needle)) score = 200;

    if (score >= 0) {
      scored.push({ item, score: score + (item.kind === "command" ? 10 : 0) });
    }
  }

  scored.sort((a, b) => (b.score - a.score) || a.item.name.localeCompare(b.item.name));
  return scored.slice(0, limit).map((entry) => entry.item);
}

function subsequenceMatch(haystack: string, needle: string): boolean {
  let cursor = 0;
  for (let i = 0; i < needle.length; i++) {
    const at = haystack.indexOf(needle[i]!, cursor);
    if (at < 0) return false;
    cursor = at + 1;
  }
  return true;
}

/** 将相对路径拆分为「文件名」和「上级目录」，方便补全菜单高亮扫描。 */
export function splitRelativePath(relPath: string): { name: string; dir: string } {
  const slash = relPath.lastIndexOf("/");
  if (slash < 0) return { name: relPath, dir: "" };
  return { name: relPath.slice(slash + 1), dir: relPath.slice(0, slash + 1) };
}

/**
 * 计算让高亮项回到可见区域所需的最小纵向滚动偏移（类似 `block: "nearest"`）。
 * 若目标行已完整在视口内则返回 `null`，避免不必要的画面抖动。
 */
export function computeNearestScrollOffset(
  currentOffset: number,
  viewportHeight: number,
  itemTop: number,
  itemHeight: number,
  padding = 4,
): number | null {
  if (viewportHeight <= 0 || itemHeight <= 0) return null;
  const topBound = itemTop - padding;
  const bottomBound = itemTop + itemHeight + padding;
  if (topBound < currentOffset) {
    return Math.max(0, topBound);
  }
  if (bottomBound > currentOffset + viewportHeight) {
    return Math.max(0, bottomBound - viewportHeight);
  }
  return null;
}
