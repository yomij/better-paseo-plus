import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createHostClient } from "@getpaseo/client/node";
import { checkEndpoint, resolveEndpoint } from "./local-client.mjs";

const ALLOWED_REASONS = new Set(["finished", "permission", "error"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const REASON_TITLES = {
  permission: "Paseo 需要审批权限",
  finished: "Paseo 任务已完成",
  error: "Paseo 任务执行出错",
};

const REASON_BODIES = {
  permission: "有任务正在等待你的确认，点击打开 Paseo 处理。",
  finished: "任务已执行完成，点击打开 Paseo 查看结果。",
  error: "任务遇到异常，点击打开 Paseo 查看详情。",
};

const GENERIC_TITLES = new Set([
  "agent finished",
  "permission required",
  "agent error",
  "agent needs attention",
]);

function clip(value, max = 180) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function safeId(value) {
  return typeof value === "string" && SAFE_ID.test(value) ? value : "";
}

/**
 * 将 Paseo 守护进程推送的 agent_attention_required 事件归一化为固定 JSON 通知载荷。
 * 注意：当 Paseo 桌面版关闭时，守护进程的 computeNotificationPlan 因无活跃前台客户端会把
 * WebSocket 上的 shouldNotify 置为 false（转走远程 Push）。因此后台监听不能按 shouldNotify
 * 丢弃事件，而是由 Swift 侧在 Paseo 桌面版未运行时接管本地通知，运行中则静默防重。
 */
export function formatAttentionEvent(event, fallbackServerId = "") {
  if (!event || typeof event !== "object") return null;
  const reason = ALLOWED_REASONS.has(event.reason) ? event.reason : null;
  const agentId = safeId(event.agentId || event.notification?.data?.agentId);
  if (!reason || !agentId) return null;

  const serverId = safeId(event.notification?.data?.serverId || fallbackServerId);
  const rawTitle = clip(event.notification?.title, 100);
  const rawBody = clip(event.notification?.body, 180);
  const title = REASON_TITLES[reason];
  const subtitle = rawTitle && rawTitle !== title && !GENERIC_TITLES.has(rawTitle.toLowerCase()) ? rawTitle : "";
  const body = rawBody || REASON_BODIES[reason];
  const timestamp = clip(event.timestamp, 64);

  return { type: "attention", reason, agentId, serverId, title, subtitle, body, timestamp };
}

/** 防止重连或双通道重复推送同一条注意力事件。 */
export function createAttentionDeduper(limit = 64) {
  const seen = new Set();
  return (item) => {
    const key = `${item.agentId}|${item.reason}|${item.timestamp}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > limit) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return true;
  };
}

function createWakeController() {
  let waiter = null;
  return {
    wake() {
      const resolve = waiter;
      waiter = null;
      resolve?.();
    },
    async sleep(ms, signal) {
      if (signal?.aborted) return;
      const timer = new AbortController();
      const onAbort = () => timer.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await Promise.race([
          delay(ms, undefined, { signal: timer.signal }).catch(() => {}),
          new Promise((resolve) => {
            waiter = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      } finally {
        waiter = null;
        timer.abort();
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

/**
 * 静默监听本机 Paseo 守护进程的注意力事件。
 * 绝不主动启动 Paseo：未运行时低频休眠，并在收到宿主 stdin 的 wake 信号时立即重连。
 */
export async function watchAttention({
  probeEndpoint = async () => {
    const endpoint = await resolveEndpoint("watch", false);
    return endpoint ? checkEndpoint(endpoint) : null;
  },
  connectClient = async (socket) => {
    const client = createHostClient(socket, {
      clientId: `cid_better_paseo_plus_watcher_${process.pid}`,
      clientType: "cli",
      connectTimeoutMs: 5000,
      reconnect: { enabled: false },
      // 声明支持无项目工作区，避免守护进程按工作区过滤掉此类任务的注意力事件。
      capabilities: { projectless_workspaces: true },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await client.connect();
    return client;
  },
  writeLine = (payload) => process.stdout.write(JSON.stringify(payload) + "\n"),
  sleep,
  signal,
  idleDelayMs = 25_000,
  reconnectDelayMs = 4_000,
} = {}) {
  const wake = createWakeController();
  const wait = sleep ?? ((ms) => wake.sleep(ms, signal));
  const accept = createAttentionDeduper();

  const handleWake = () => wake.wake();

  const run = (async () => {
    while (!signal?.aborted) {
      let socket = null;
      try {
        socket = await probeEndpoint();
      } catch {
        socket = null;
      }
      if (!socket) {
        await wait(idleDelayMs);
        continue;
      }

      let client;
      let subscription;
      let unsubAttention;
      let unsubStatus;
      let onAbortDisconnect;
      try {
        client = await connectClient(socket);
        const disconnected = new Promise((resolve) => {
          onAbortDisconnect = () => resolve();
          signal?.addEventListener("abort", onAbortDisconnect, { once: true });
          unsubStatus = client.subscribeConnectionStatus?.((state) => {
            if (state?.status === "disconnected" || state?.status === "disposed") resolve();
          });
        });
        unsubAttention = client.onAgentAttentionRequired((event) => {
          const serverId = client.getLastServerInfoMessage?.()?.serverId || "";
          const formatted = formatAttentionEvent(event, serverId);
          if (formatted && accept(formatted)) writeLine(formatted);
        });
        // notifications: false 避免影响桌面版/手机端的前台活跃通知规划，同时仍接收全部注意力事件。
        subscription = client.observeEvents(["agent_attention_required"], { notifications: false });
        await subscription.ready;
        await disconnected;
      } catch {
        // 守护进程重启或暂时不可用时静默回退，等待下次重连或宿主唤醒。
      } finally {
        if (onAbortDisconnect) signal?.removeEventListener("abort", onAbortDisconnect);
        try { unsubAttention?.(); } catch {}
        try { unsubStatus?.(); } catch {}
        await subscription?.release?.().catch(() => {});
        await client?.close?.().catch(() => {});
      }

      if (!signal?.aborted) await wait(reconnectDelayMs);
    }
  })();

  return { done: run, wake: handleWake };
}

export async function runWatcher() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const watcher = await watchAttention({ signal: controller.signal });
  // 宿主退出或异常崩溃时 stdin 自动到达 EOF，监听进程立即随之中止，不留孤儿进程。
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim() === "wake") watcher.wake();
  });
  rl.on("close", stop);
  process.stdin.on("error", stop);

  await watcher.done;
  rl.close();
}
