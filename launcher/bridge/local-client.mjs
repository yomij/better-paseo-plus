import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";
import { execute, LauncherError } from "./requests.mjs";

const status = promisify(execFile);
const cli = "/Applications/Paseo.app/Contents/Resources/bin/paseo";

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

export async function runLocal(request) {
  let client;
  let api;
  try {
    // 不经 shell；只请求状态。面板不能指定可执行文件、参数、环境或主机。
    const { stdout } = await status(cli, ["status", "--json"], {
      timeout: 5000, cwd: "/", env: { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    const socket = await checkEndpoint(JSON.parse(stdout).ownerEndpoint);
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
