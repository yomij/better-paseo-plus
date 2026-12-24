import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "../paseo-types";
import { connectHostDaemon, workspaceApi } from "../tasks/provider-subagents";
import { isNetworkOrDevicePath } from "../../shared/network-path";
import {
  plusComposerCommandsRpc,
  plusComposerFilesRpc,
  type ComposerCommandItem,
  type ComposerFileItem,
} from "../../shared/plus/composer-autocomplete-rpc";

const execFileAsync = promisify(execFile);

const FILE_INDEX_TTL_MS = 15_000;
const COMMANDS_TTL_MS = 30_000;
const ROOT_CACHE_TTL_MS = 30_000;
const MAX_CACHED_DIRS = 12;
const MAX_INDEXED_ENTRIES = 6_000;
const MAX_WALK_DEPTH = 6;
const DAEMON_COMMANDS_TIMEOUT_MS = 3_500;

const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", ".next", ".nuxt",
  "target", "coverage", "__pycache__", ".venv", "venv", ".idea", ".vscode",
  ".turbo", ".cache", ".parcel-cache",
]);

interface CachedEntry<T> {
  at: number;
  value: T;
}

interface DaemonWithCommands {
  listCommands?(input: {
    agentId: string;
    draftConfig?: {
      provider: string;
      cwd: string;
      model?: string;
      modeId?: string;
      thinkingOptionId?: string;
    };
  }): Promise<{
    commands?: Array<{ name: string; description?: string; argumentHint?: string; kind?: string }>;
    error?: string | null;
  }>;
  close(): Promise<void>;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** 仅允许在已注册的 Paseo 工作区/项目目录内检索文件，防止越权扫描任意目录。 */
async function resolveAuthorizedRoot(
  paseo: PaseoApi | undefined,
  input: { workspaceId?: string; projectId?: string; cwd?: string },
  rootCache: Map<string, CachedEntry<string | null>>,
): Promise<string | null> {
  const now = Date.now();
  const cacheKey = `${input.workspaceId ?? ""}|${input.projectId ?? ""}|${input.cwd ?? ""}`;
  const cached = rootCache.get(cacheKey);
  if (cached && now - cached.at < ROOT_CACHE_TTL_MS) return cached.value;

  const verifyDir = async (candidate: string | null | undefined): Promise<string | null> => {
    if (!candidate || !isAbsolute(candidate) || isNetworkOrDevicePath(candidate)) return null;
    try {
      const real = await realpath(candidate);
      const info = await stat(real);
      return info.isDirectory() ? real : null;
    } catch {
      return null;
    }
  };

  let resolved: string | null = null;
  let api = paseo;
  if (paseo) {
    try {
      api = await workspaceApi(paseo);
    } catch {
      api = paseo;
    }
  }
  if (api && input.workspaceId) {
    try {
      const ws = await api.workspaces.ref(input.workspaceId).refresh();
      resolved = await verifyDir(ws?.workspaceDirectory);
    } catch {
      // 工作区刷新失败时回退到项目根目录或已知路径校验。
    }
  }

  if (!resolved && api && input.projectId) {
    try {
      const { projects } = await api.projects.list();
      const hit = projects.find((item) => item.projectId === input.projectId);
      resolved = await verifyDir(hit?.projectRootPath);
    } catch {
      // 忽略项目目录查询失败。
    }
  }

  if (!resolved && input.cwd && api) {
    const candidate = await verifyDir(input.cwd);
    if (candidate) {
      // 校验候选 cwd 确属当前主机某个已注册项目根目录或其子目录（例如 worktree）。
      try {
        const { projects } = await api.projects.list();
        for (const project of projects) {
          const root = await verifyDir(project.projectRootPath);
          if (!root) continue;
          const rel = relative(root, candidate);
          if (rel === "" || (!isAbsolute(rel) && !rel.startsWith(`..${sep}`) && rel !== "..")) {
            resolved = candidate;
            break;
          }
        }
      } catch {
        // 忽略校验失败。
      }
    }
  }

  lruSet(rootCache, cacheKey, { at: now, value: resolved }, 64);
  return resolved;
}

/** 优先用 `git ls-files` 快速拿到受版本控制及未忽略的文件，非 Git 目录则深度受限遍历。 */
export async function indexDirectoryFiles(root: string): Promise<ComposerFileItem[]> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: 2_500, maxBuffer: 4 * 1024 * 1024 },
    );
    const rawPaths = stdout.split("\0").filter(Boolean).slice(0, MAX_INDEXED_ENTRIES);
    if (rawPaths.length > 0) {
      const dirs = new Set<string>();
      const items: ComposerFileItem[] = [];
      for (const itemPath of rawPaths) {
        const normalized = itemPath.replace(/\\/g, "/");
        items.push({ path: normalized, kind: "file" });
        const slash = normalized.lastIndexOf("/");
        if (slash > 0) {
          let dir = normalized.slice(0, slash);
          while (dir && !dirs.has(dir)) {
            dirs.add(dir);
            const nextSlash = dir.lastIndexOf("/");
            dir = nextSlash > 0 ? dir.slice(0, nextSlash) : "";
          }
        }
      }
      for (const dir of dirs) items.push({ path: dir, kind: "dir" });
      return items;
    }
  } catch {
    // 非 Git 仓库或 git 不可用时走下方目录遍历。
  }

  const results: ComposerFileItem[] = [];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH || results.length >= MAX_INDEXED_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_INDEXED_ENTRIES) return;
      if (entry.name === ".DS_Store") continue;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const relPath = prefix ? posix.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        results.push({ path: relPath, kind: "dir" });
        await walk(join(dir, entry.name), relPath, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        results.push({ path: relPath, kind: "file" });
      }
    }
  };
  await walk(root, "", 0);
  return results;
}

/** 按文件名精准度与路径长度对 `@` 文件候选进行排序，返回前 `limit` 条。 */
export function rankFileMatches(items: readonly ComposerFileItem[], query: string, limit = 20): ComposerFileItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...items]
      .sort((a, b) => {
        const depthDiff = a.path.split("/").length - b.path.split("/").length;
        if (depthDiff !== 0) return depthDiff;
        if (a.kind !== b.kind) return a.kind === "file" ? -1 : 1;
        return a.path.localeCompare(b.path);
      })
      .slice(0, limit);
  }

  const parts = needle.split(/[\s/]+/).filter(Boolean);
  const scored: Array<{ item: ComposerFileItem; score: number }> = [];

  for (const item of items) {
    const lower = item.path.toLowerCase();
    const base = basename(lower);
    let score = -1;

    if (base === needle) score = 1000;
    else if (base.startsWith(needle)) score = 800;
    else if (lower.startsWith(needle)) score = 700;
    else if (base.includes(needle)) score = 550;
    else if (lower.includes(needle)) score = 400;
    else if (parts.length > 1 && parts.every((part) => lower.includes(part))) score = 300;
    else if (fuzzyMatch(base, needle)) score = 200;
    else if (fuzzyMatch(lower, needle)) score = 100;

    if (score >= 0) {
      // 文件略优先于同名目录，浅路径优先于深路径。
      const tieBreak = (item.kind === "file" ? 10 : 0) - Math.min(item.path.length, 90) * 0.1;
      scored.push({ item, score: score + tieBreak });
    }
  }

  scored.sort((a, b) => (b.score - a.score) || a.item.path.localeCompare(b.item.path));
  return scored.slice(0, limit).map((entry) => entry.item);
}

function fuzzyMatch(haystack: string, needle: string): boolean {
  let cursor = 0;
  for (let i = 0; i < needle.length; i++) {
    const at = haystack.indexOf(needle[i]!, cursor);
    if (at < 0) return false;
    cursor = at + 1;
  }
  return true;
}

/** 从 Markdown / SKILL.md frontmatter 提取 `name` 与 `description`。 */
export function parseFrontmatterMeta(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  const block = match[1]!;
  const readField = (field: string) => {
    const line = new RegExp(`^${field}:\\s*(.+)$`, "m").exec(block)?.[1]?.trim();
    return line ? line.replace(/^["']|["']$/g, "").trim() : undefined;
  };
  return { name: readField("name"), description: readField("description") };
}

/** 扫描项目与本机常见 skills / commands 目录，作为守护进程命令接口的兜底补充。 */
export async function scanLocalSkillsAndCommands(cwd: string | null): Promise<ComposerCommandItem[]> {
  const home = homedir();
  const skillRoots = [
    ...(cwd ? [
      join(cwd, ".agents", "skills"),
      join(cwd, ".claude", "skills"),
      join(cwd, ".codex", "skills"),
      join(cwd, "skills"),
    ] : []),
    join(home, ".agents", "skills"),
    join(home, ".claude", "skills"),
    join(home, ".codex", "skills"),
    join(home, ".gemini", "antigravity-cli", "skills"),
    join(home, ".gemini", "config", "skills"),
  ];
  const commandRoots = [
    ...(cwd ? [join(cwd, ".claude", "commands"), join(cwd, ".codex", "prompts")] : []),
    join(home, ".claude", "commands"),
    join(home, ".codex", "prompts"),
  ];

  const found = new Map<string, ComposerCommandItem>();

  await Promise.all(skillRoots.map(async (root) => {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) return;
      const skillFile = join(root, entry.name, "SKILL.md");
      let raw: string;
      try {
        raw = await readFile(skillFile, "utf8");
      } catch {
        return;
      }
      const meta = parseFrontmatterMeta(raw.slice(0, 2048));
      const name = (meta.name || entry.name).replace(/^\/+/, "");
      if (!name || found.has(name)) return;
      found.set(name, {
        name,
        description: meta.description || "",
        argumentHint: "",
        kind: "skill",
      });
    }));
  }));

  await Promise.all(commandRoots.map(async (root) => {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".md")) return;
      const name = entry.name.slice(0, -3).replace(/^\/+/, "");
      if (!name || found.has(name)) return;
      let description = "";
      try {
        const raw = await readFile(join(root, entry.name), "utf8");
        description = parseFrontmatterMeta(raw.slice(0, 1024)).description || "";
      } catch {
        // 忽略无法读取的描述。
      }
      found.set(name, { name, description, argumentHint: "", kind: "command" });
    }));
  }));

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function queryDaemonCommands(input: {
  agentId?: string;
  provider: string;
  cwd: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
}): Promise<ComposerCommandItem[]> {
  const daemon = (await connectHostDaemon("cid_better_paseo_composer_autocomplete")) as DaemonWithCommands | null;
  if (!daemon || typeof daemon.listCommands !== "function") {
    await daemon?.close().catch(() => {});
    return [];
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("listCommands timeout")), DAEMON_COMMANDS_TIMEOUT_MS);
    });
    const result = await Promise.race([
      daemon.listCommands({
        agentId: input.agentId ?? "",
        ...(input.agentId
          ? {}
          : {
              draftConfig: {
                provider: input.provider,
                cwd: input.cwd,
                ...(input.model ? { model: input.model } : null),
                ...(input.modeId ? { modeId: input.modeId } : null),
                ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : null),
              },
            }),
      }),
      timeout,
    ]);
    return (result.commands ?? [])
      .filter((item) => Boolean(item.name))
      .map((item) => ({
        name: item.name.replace(/^\/+/, ""),
        description: item.description ?? "",
        argumentHint: item.argumentHint ?? "",
        kind: item.kind === "skill" ? "skill" as const : "command" as const,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    await daemon.close().catch(() => {});
  }
}

/** 注册悬浮快速输入框所需的 `@` 文件检索与 `/` 命令技能补全 RPC。 */
export function registerComposerAutocompleteServer(server: PluginServerContext): void {
  const rootCache = new Map<string, CachedEntry<string | null>>();
  const fileIndexCache = new Map<string, CachedEntry<ComposerFileItem[]>>();
  const commandCache = new Map<string, CachedEntry<ComposerCommandItem[]>>();

  server.handle(plusComposerFilesRpc, async (input, context) => {
    const root = await resolveAuthorizedRoot(context?.paseo, input, rootCache);
    if (!root) return { files: [] };

    const now = Date.now();
    let cached = fileIndexCache.get(root);
    if (!cached || now - cached.at >= FILE_INDEX_TTL_MS) {
      const files = await indexDirectoryFiles(root);
      cached = { at: now, value: files };
      lruSet(fileIndexCache, root, cached, MAX_CACHED_DIRS);
    }
    return { files: rankFileMatches(cached.value, input.query, input.limit ?? 20) };
  });

  server.handle(plusComposerCommandsRpc, async (input, context) => {
    const root = await resolveAuthorizedRoot(context?.paseo, input, rootCache);
    const cacheKey = `${input.agentId ?? ""}|${input.provider}|${input.model ?? ""}|${root ?? ""}`;
    const now = Date.now();
    const cached = commandCache.get(cacheKey);
    if (cached && now - cached.at < COMMANDS_TTL_MS) {
      return { commands: cached.value };
    }

    const [daemonCommands, localFallback] = await Promise.all([
      root || input.agentId
        ? queryDaemonCommands({
            agentId: input.agentId,
            provider: input.provider,
            cwd: root ?? "",
            model: input.model,
            modeId: input.modeId,
            thinkingOptionId: input.thinkingOptionId,
          })
        : Promise.resolve([]),
      scanLocalSkillsAndCommands(root),
    ]);

    // 优先使用守护进程返回的真实命令与技能；缺失时补入本机扫描到的技能，避免列表为空。
    const merged = new Map<string, ComposerCommandItem>();
    for (const item of daemonCommands) merged.set(item.name, item);
    for (const item of localFallback) {
      if (!merged.has(item.name)) merged.set(item.name, item);
    }
    const commands = [...merged.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "command" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    if (commands.length > 0) {
      lruSet(commandCache, cacheKey, { at: now, value: commands }, MAX_CACHED_DIRS);
    }
    return { commands };
  });
}
