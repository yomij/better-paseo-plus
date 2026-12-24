import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";
import { execute, LauncherError } from "./requests.mjs";

const invoke = promisify(execFile);

/** 定位本机 Paseo 桌面版自带 CLI，兼容 /Applications 与用户 ~/Applications 安装位置。 */
export function resolvePaseoCli(home = homedir(), exists = existsSync) {
  const candidates = [
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
    join(home, "Applications/Paseo.app/Contents/Resources/bin/paseo"),
  ];
  return candidates.find((item) => exists(item)) ?? candidates[0];
}

function latestNvmBin(home, listDir, exists) {
  const root = join(home, ".nvm/versions/node");
  let entries;
  try {
    entries = listDir(root);
  } catch {
    return null;
  }
  const versions = entries
    .map((name) => {
      const parts = name.replace(/^v/, "").split(".").map((segment) => Number.parseInt(segment, 10));
      return parts.length && parts.every(Number.isFinite) ? { name, parts } : null;
    })
    .filter(Boolean)
    .sort((a, b) => {
      const max = Math.max(a.parts.length, b.parts.length);
      for (let i = 0; i < max; i++) {
        const diff = (b.parts[i] ?? 0) - (a.parts[i] ?? 0);
        if (diff !== 0) return diff;
      }
      return b.name.localeCompare(a.name);
    });
  for (const { name } of versions) {
    const bin = join(root, name, "bin");
    if (exists(join(bin, "node"))) return bin;
  }
  return null;
}

/** 只信任桌面版返回的当前用户 Unix socket，不回退到 listen、SSH、配对链接或 TCP。 */
export async function checkEndpoint(endpoint, stat = lstat) {
  if (typeof endpoint !== "string" || !isAbsolute(endpoint) || /[?#:\x00]|^\/\//.test(endpoint)) {
    throw new LauncherError("未找到本机 Paseo 连接，请先启动桌面版。");
  }
  const target = parseHostTarget(endpoint);
  if (target.kind !== "socket" || target.socketPath !== endpoint) {
    throw new LauncherError("只允许连接本机 Paseo。");
  }
  const socket = await stat(endpoint);
  if (!socket.isSocket() || socket.uid !== process.getuid()) {
    throw new LauncherError("Paseo 连接不属于当前用户。");
  }
  return endpoint;
}

// 登录项不经过交互式 shell。后台服务需要能找到本机的 Node、Codex 和 Claude，
// 仅补充已知安装目录（含 nvm/volta/fnm/asdf），不读取 shell 配置，也不把 Launcher 的其他环境变量传给服务。
export function daemonEnvironment(home = homedir(), { exists = existsSync, listDir = readdirSync } = {}) {
  const cli = resolvePaseoCli(home, exists);
  const nvmBin = latestNvmBin(home, listDir, exists);
  const paths = [
    "/usr/bin", "/bin", "/usr/sbin", "/sbin", dirname(process.execPath),
    ...(nvmBin ? [nvmBin] : []),
    join(home, ".volta/bin"),
    join(home, ".fnm/current/bin"),
    join(home, ".asdf/shims"),
    join(home, "Library/pnpm/bin"), join(home, "Library/pnpm"), join(home, ".local/bin"),
    "/opt/homebrew/bin", "/usr/local/bin", dirname(cli),
  ].filter(Boolean);
  return { HOME: home, PATH: [...new Set(paths)].join(":") };
}

// 使用桌面版自带的 CLI，且不从 WebView 接收任何路径、环境变量或命令参数。
// daemon start 只启动后台服务并等待就绪，不打开桌面主窗口，也不改变持久配置。
async function callCli(args, timeout) {
  const cli = resolvePaseoCli();
  const { stdout } = await invoke(cli, args, {
    cwd: "/", timeout,
    env: args[0] === "daemon" ? daemonEnvironment() : { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  return JSON.parse(stdout);
}

/** 只有明确 stopped 才允许启动。若桌面端已在启动就等待它，绝不强制重启或抢占现有实例。 */
export async function resolveEndpoint(op, ensureLocal, call = callCli, pause = delay) {
  const status = () => call(["status", "--json"], 5000);
  let state = await status();
  if (!ensureLocal || op !== "list") return state.ownerEndpoint;

  const deadline = performance.now() + 20000;
  if (state.localDaemon === "stopped" && state.pid == null && state.ownerEndpoint == null) {
    try {
      await call(["daemon", "start", "--timeout", "15", "--json"], 17000);
    } catch {
      // 桌面端可能在首次探测后抢先启动；先确认实际状态，不重复发启动命令。
    }
    state = await status();
    if (state.localDaemon === "stopped") {
      throw new LauncherError("未能启动本机 Paseo 服务，请重试或打开 Paseo 桌面版。");
    }
  }
  // CLI 返回成功不代表客户端已经可连接。认证失败、未知状态等不做重试。
  while (state.localDaemon === "not_ready"
    || (state.localDaemon === "running" && state.connectedDaemon === "unreachable")) {
    if (performance.now() >= deadline) throw new LauncherError("Paseo 服务启动超时，请稍后重试。");
    await pause(500);
    state = await status();
  }
  return state.ownerEndpoint;
}

export async function runLocal(request, ensureLocal = false) {
  let client;
  let api;
  try {
    const socket = await checkEndpoint(await resolveEndpoint(request.op, ensureLocal));
    client = createHostClient(socket, {
      clientId: `cid_better_paseo_plus_launcher_${process.pid}`, clientType: "cli",
      connectTimeoutMs: 5000, reconnect: { enabled: false },
      capabilities: { projectless_workspaces: true, workspace_archive_warnings: true },
      // stdout 专用于 JSON 协议，SDK 日志也不能把内容或本机路径写入控制台。
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await client.connect();
    api = createPaseoApi(client);
    return await execute(request, api, client);
  } catch (error) {
    if (error instanceof LauncherError) throw error;
    if (!api) throw new LauncherError("无法连接本机 Paseo，请确认桌面版正在运行。");
    if (request.op === "send") throw new LauncherError("暂未确认发送结果，请先在 Paseo 中查看，避免重复发送。");
    throw new LauncherError("无法读取 Paseo 数据，请稍后重试。");
  } finally {
    await api?.dispose().catch(() => {});
    await client?.close().catch(() => {});
  }
}
