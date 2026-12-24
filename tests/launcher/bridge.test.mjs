import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { dirname } from "node:path";
import { checkEndpoint, daemonEnvironment, resolveEndpoint, resolvePaseoCli } from "../../launcher/bridge/local-client.mjs";
import { execute, parseRequest } from "../../launcher/bridge/requests.mjs";
import { createAttentionDeduper, formatAttentionEvent, watchAttention } from "../../launcher/bridge/watcher.mjs";

const first = { id: "w", workspaceDirectory: "/fixture", projectDisplayName: "项目", name: "主目录" };
const agent = { id: "a", workspaceId: first.id, title: "会话", status: "running", provider: "p" };
const provider = { provider: "p", label: "本机", status: "available" };
const model = {
  id: "family/model", label: "模型", isDefault: true, thinkingOptions: [{ id: "low" }],
};
const image = { data: "AQ==", mimeType: "image/png" };
const send = {
  op: "send", workspaceId: first.id, provider: provider.provider, model: model.id,
  text: "测试", requestId: "retry-id",
};
const suggest = { op: "suggest", workspaceId: first.id, provider: provider.provider, query: "" };

/** 所有写入操作都只落入 calls，绝不调用真实的 Paseo 或供应商。 */
function fixture() {
  const calls = [];
  const workspace = {
    refresh: async () => first,
    agents: { create: async (options) => { calls.push(["create", options]); return { id: "created" }; } },
  };
  const conversation = {
    refresh: async () => ({ agent }),
    send: async (...args) => { calls.push(["send", ...args]); },
  };
  const api = {
    providers: {
      snapshot: async () => ({ entries: [provider] }),
      listModels: async () => ({ models: [model, { id: "hidden", isSelectable: false }] }),
      listModes: async () => ({ modes: [{ id: "ask", label: "先询问" }] }),
    },
    workspaces: { ref: () => workspace, list: async () => ({ entries: [first] }) },
    agents: { ref: () => conversation, list: async () => ({ entries: [{ agent }] }) },
  };
  const client = {
    invokePluginRpc: async (...args) => {
      calls.push(["rpc", ...args]);
      return {
        files: [{ path: "src/main.ts", kind: "file" }, { path: "../outside" }, { path: "/outside" }],
        commands: [{ name: "check", description: "测试" }, { name: "other", description: "" }],
      };
    },
  };
  return { api, calls, workspace, conversation, call: async (r) => execute(parseRequest(r), api, client) };
}

test("仅接受当前用户的绝对 Unix socket 路径；拒绝网络、普通文件和其他用户", async () => {
  const stat = async () => ({ uid: process.getuid(), isSocket: () => true });
  assert.equal(await checkEndpoint("/fixture/socket", stat), "/fixture/socket");
  for (const target of ["localhost:3333", "ws://localhost", "ssh://other", "//machine", "./file", "/x#connect=test"]) {
    await assert.rejects(checkEndpoint(target, stat));
  }
  await assert.rejects(checkEndpoint("/x", async () => ({ uid: process.getuid(), isSocket: () => false })));
  await assert.rejects(checkEndpoint("/x", async () => ({ uid: process.getuid() + 1, isSocket: () => true })));
});

test("非法输入仅返回一条中文 JSON 错误，不泄露数据，不运行其他操作", () => {
  for (const input of ["{", '{"op":"list","cwd":"private-string"}', '{"op":"shell"}']) {
    const res = spawnSync(process.execPath, ["launcher/bridge/main.mjs"], { input, encoding: "utf8" });
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    const result = JSON.parse(res.stdout);
    assert.equal(result.ok, false);
    assert.match(result.error, /请求格式/);
    assert.doesNotMatch(res.stdout, /private-string/);
  }
});

test("工作区分页、按活跃度排序，剔除后台、归档和不属于当前工作区列表的对话", async () => {
  const { api, call } = fixture();
  const other = { ...first, id: "other", title: "已命名", projectCustomName: "自定义", activityAt: "2024-01-31" };
  api.workspaces.list = async ({ page }) => page.cursor
    ? { entries: [first, { ...first, id: "hidden", background: true }] }
    : { entries: [other, { ...first, id: "old", archivingAt: "now" }], pageInfo: { nextCursor: "next" } };
  api.agents.list = async () => ({ entries: [
    { ...agent, id: "previous", workspaceId: other.id, status: "idle", updatedAt: "2024-01-01" },
    { ...agent, id: "old", archivedAt: "now" },
    { ...agent, id: "hidden", workspaceId: "hidden" },
    { ...agent, id: "child", labels: { "paseo.parent-agent-id": "a" } },
    { ...agent, updatedAt: "2024-02-01" },
  ].map((agent) => ({ agent })) });
  assert.deepEqual(await call({ op: "list" }), {
    workspaces: [
      { id: "w", name: "主目录", project: "项目" },
      { id: "other", name: "已命名", project: "自定义" },
    ],
    providers: [{ id: "p", label: "本机" }],
    recent: [
      { id: "a", title: "会话", workspaceId: "w", provider: "p", running: true },
      { id: "previous", title: "会话", workspaceId: "other", provider: "p", running: false },
    ],
  });
});

test("懒加载超时后回退可用服务商，但绝不重新启用禁用项", async () => {
  const { api, call } = fixture();
  api.providers.snapshot = async () => ({ entries: [
    { ...provider, status: "loading" }, { provider: "off", enabled: false },
  ] });
  api.providers.waitForReady = async () => { throw new Error("timeout"); };
  api.providers.listAvailable = async () => ({ providers: [
    { provider: "p", available: true }, { provider: "off", available: true },
  ] });
  const list = await call({ op: "list" });
  assert.deepEqual(list.providers, [{ id: "p", label: "本机" }]);
});

test("模型目录仅返回可选模型和最小必要字段", async () => {
  const { call } = fixture();
  assert.deepEqual(await call({ op: "catalog", provider: "p" }), {
    models: [{ ...model, thinkingOptions: [{ id: "low", label: "low" }] }],
    modes: [{ id: "ask", label: "先询问" }],
  });
  await assert.rejects(call({ op: "catalog", provider: "off" }), /服务商/);
});

test("新会话保留工作区、图片、已选模式与重试键，不自动指定权限", async () => {
  const { call, calls } = fixture();
  const input = { ...send, text: "", images: [image], thinking: "low", mode: "ask" };
  assert.deepEqual(await call(input), { id: "created" });
  await call(input);
  assert.deepEqual(calls[0], ["create", {
    config: { provider: "p/family/model", modeId: "ask", thinkingOptionId: "low" },
    prompt: "", images: [image], idempotencyKey: send.requestId,
  }]);
  assert.deepEqual(calls[1], calls[0]);
  await call({ ...send, mode: "", thinking: "" });
  assert.deepEqual(calls[2][1].config, { provider: "p/family/model" });
});

test("不允许以已失效或面板伪造的配置创建会话", async () => {
  const { call, calls } = fixture();
  for (const invalid of [
    { provider: "off" }, { model: "hidden" }, { mode: "full" }, { thinking: "new" },
    { requestId: "" }, { cwd: "/extra" }, { text: " " }, { images: Array(7).fill(image) },
    { images: [{ ...image, data: "file:///foo" }] }, { images: [{ ...image, mimeType: "text/plain" }] },
  ]) await assert.rejects(call({ ...send, ...invalid }));
  assert.equal(calls.length, 0);
});

test("接续仅发送到原会话，不覆盖配置、不打断进行中的任务；失败不自动重发", async () => {
  const { call, calls, conversation } = fixture();
  const input = { ...send, agentId: "a", provider: "other", model: "other", mode: "full", images: [image] };
  assert.deepEqual(await call(input), { id: "a" });
  assert.deepEqual(calls, [["send", "测试", {
    messageId: "retry-id", activeTurnBehavior: "steer", images: [image],
  }]]);
  conversation.send = async () => { calls.push(["attempt"]); throw new Error("unsupported"); };
  await assert.rejects(call(input));
  assert.equal(calls.length, 2);
});

test("归档、移走和前缀 ID 匹配的会话均不可发送或补全", async () => {
  const { call, calls, workspace, conversation } = fixture();
  for (const invalid of [{ id: "a-long" }, { workspaceId: "other" }, { archivedAt: "now" }, { background: true }]) {
    conversation.refresh = async () => ({ agent: { ...agent, ...invalid } });
    await assert.rejects(call({ ...send, agentId: "a" }), /对话/);
    await assert.rejects(call({ ...suggest, agentId: "a", kind: "slash" }), /对话/);
  }
  workspace.refresh = async () => ({ ...first, archivingAt: "now" });
  await assert.rejects(call(send), /工作区/);
  assert.equal(calls.length, 0);
});

test("补全仅调用两个固定的 Plus RPC，禁止指定扫描目录、返回上级和绝对路径", async () => {
  const { call, calls } = fixture();
  await assert.rejects(call({ ...suggest, kind: "mention", cwd: "/" }));
  assert.deepEqual(await call({ ...suggest, kind: "mention" }), [{ name: "src/main.ts", description: "文件" }]);
  assert.deepEqual(await call({ ...suggest, kind: "slash", agentId: "a", query: "CHE" }), [
    { name: "check", description: "测试" },
  ]);
  assert.deepEqual(calls, [
    ["rpc", "better-paseo-plus", "plus.composer.files", { workspaceId: "w", query: "", limit: 20 }],
    ["rpc", "better-paseo-plus", "plus.composer.commands", { workspaceId: "w", provider: "p", agentId: "a" }],
  ]);
});

test("锁定 SDK + 假守护进程：工作区与含斜线的模型名、首条消息、追问和幂等键正确透传", async () => {
  const { createPaseoApi } = await import("@getpaseo/client");
  const recorded = [];
  const daemon = {
    getLastServerInfoMessage: () => ({ serverId: "fixture" }),
    getProvidersSnapshot: async () => ({ entries: [provider] }),
    listProviderModels: async () => ({ models: [model] }),
    listProviderModes: async () => ({ modes: [] }),
    findWorkspace: async () => first,
    fetchAgent: async () => ({ agent }),
    createAgent: async (args) => { recorded.push(args); return agent; },
    sendAgentMessage: async (...args) => { recorded.push(args); },
  };
  const api = createPaseoApi(daemon);
  try {
    await execute(parseRequest(send), api, daemon);
    await execute(parseRequest({
      op: "send", text: "追问", requestId: "follow-up", agentId: agent.id, workspaceId: first.id,
    }), api, daemon);
    assert.deepEqual(recorded, [
      {
        workspaceId: first.id, initialPrompt: send.text, idempotencyKey: send.requestId,
        config: { provider: provider.provider, model: model.id, cwd: first.workspaceDirectory },
      },
      [agent.id, "追问", { messageId: "follow-up", activeTurnBehavior: "steer" }],
    ]);
  } finally {
    await api.dispose();
  }
});

test("登录启动不依赖 shell：只传 HOME 和固定 PATH，覆盖 nvm/volta/fnm/pnpm 与用户目录 Paseo CLI", () => {
  const fakeHome = "/Users/example";
  const env = daemonEnvironment(fakeHome, {
    listDir: () => ["v9.9.0", "v20.18.1", "v26.13.1"],
    exists: (p) => p === `${fakeHome}/.nvm/versions/node/v26.13.1/bin/node`
      || p === `${fakeHome}/Applications/Paseo.app/Contents/Resources/bin/paseo`,
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
  assert.equal(env.HOME, fakeHome);
  const paths = env.PATH.split(":");
  assert.ok(paths.includes(dirname(process.execPath)));
  assert.ok(paths.includes(`${fakeHome}/.nvm/versions/node/v26.13.1/bin`));
  assert.ok(paths.includes(`${fakeHome}/.volta/bin`));
  assert.ok(paths.includes(`${fakeHome}/Library/pnpm/bin`));
  assert.equal(paths.includes(""), false);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(
    resolvePaseoCli(fakeHome, (p) => p === `${fakeHome}/Applications/Paseo.app/Contents/Resources/bin/paseo`),
    `${fakeHome}/Applications/Paseo.app/Contents/Resources/bin/paseo`,
  );

  // 已构建 App 的 Info.plist 严禁写死编译机 Node 或用户目录路径，并包含图标声明。
  const plist = readFileSync(new URL("../../dist/Better Paseo Launcher.app/Contents/Info.plist", import.meta.url), "utf8");
  assert.equal(plist.includes("LauncherNode"), false);
  assert.equal(plist.includes("/Users/"), false);
  assert.equal(plist.includes("AppIcon"), true);
  const icns = readFileSync(new URL("../../dist/Better Paseo Launcher.app/Contents/Resources/AppIcon.icns", import.meta.url));
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
});

const stopped = { localDaemon: "stopped", pid: null };
const running = { localDaemon: "running", connectedDaemon: "reachable", ownerEndpoint: "/fixture/socket" };

// 只模拟自带 CLI，校验具体命令、等待顺序和启动次数；不启动开发机上的后台服务。
function localProbe(...states) {
  const calls = [];
  async function cli(args, timeout) {
    calls.push(args[0]);
    if (args[0] === "daemon") {
      calls.push(...args.slice(1), timeout);
      return {};
    }
    assert.deepEqual(args, ["status", "--json"]);
    return states.shift();
  }
  return { calls, read: (op = "list", enabled = true) => resolveEndpoint(op, enabled, cli, async () => calls.push("pause")) };
}

test("冷启动仅一次，等待可连接；已在运行的服务复用原端点", async () => {
  const cold = localProbe(stopped, { localDaemon: "not_ready" }, { ...running, connectedDaemon: "unreachable" }, running);
  assert.equal(await cold.read(), running.ownerEndpoint);
  assert.deepEqual(cold.calls, ["status", "daemon", "start", "--timeout", "15", "--json", 17000, "status", "pause", "status", "pause", "status"]);
  for (const state of [running, { localDaemon: "not_ready" }]) {
    const warm = localProbe(state, running);
    assert.equal(await warm.read(), running.ownerEndpoint);
    assert.equal(warm.calls.includes("daemon"), false);
  }
});

test("只读检查、补全、发送、状态异常或已有进程均不启动服务", async () => {
  for (const [op, enabled, state] of [
    ["list", false, stopped], ["catalog", true, stopped], ["suggest", true, stopped], ["send", true, stopped],
    ["list", true, {}], ["list", true, { ...stopped, pid: 1 }], ["list", true, { ...running, connectedDaemon: "auth_failed" }],
  ]) {
    const probe = localProbe(state);
    await probe.read(op, enabled);
    assert.deepEqual(probe.calls, ["status"]);
  }
});

test("启动失败提示重试，不重复启动；与桌面版并发时重新检查实际连接", async () => {
  const failed = localProbe(stopped, stopped);
  await assert.rejects(failed.read(), /未能启动.*重试/);
  assert.deepEqual(failed.calls, ["status", "daemon", "start", "--timeout", "15", "--json", 17000, "status"]);
  const sequence = [stopped, running];
  const racing = async ([action]) => {
    if (action === "daemon") throw new Error("instance race");
    return sequence.shift();
  };
  assert.equal(await resolveEndpoint("list", true, racing), running.ownerEndpoint);
});

test("后台通知事件格式化：覆盖桌面关闭时 shouldNotify=false 场景，过滤非法 ID 与通用英文副标题并去重", () => {
  assert.equal(formatAttentionEvent({ agentId: "a1", reason: "unknown", shouldNotify: true }), null);
  assert.equal(formatAttentionEvent({ agentId: "../bad", reason: "permission", shouldNotify: true }), null);

  const permission = formatAttentionEvent({
    agentId: "agent_1",
    reason: "permission",
    timestamp: "2026-12-24T11:30:00Z",
    shouldNotify: false,
    notification: {
      title: "Permission required",
      body: "需要允许运行 shell 命令",
      data: { serverId: "srv_abc123", agentId: "agent_1", reason: "permission" },
    },
  });
  assert.deepEqual(permission, {
    type: "attention",
    reason: "permission",
    agentId: "agent_1",
    serverId: "srv_abc123",
    title: "Paseo 需要审批权限",
    subtitle: "",
    body: "需要允许运行 shell 命令",
    timestamp: "2026-12-24T11:30:00Z",
  });

  const fallback = formatAttentionEvent({ agentId: "agent_2", reason: "finished", shouldNotify: false }, "srv_local");
  assert.equal(fallback.title, "Paseo 任务已完成");
  assert.equal(fallback.serverId, "srv_local");
  assert.match(fallback.body, /打开 Paseo/);

  const accept = createAttentionDeduper(2);
  assert.equal(accept(permission), true);
  assert.equal(accept(permission), false);
  assert.equal(accept(fallback), true);
});

test("后台监听订阅 agent_attention_required（不干扰前台通知规划）并在断连/中止时干净释放", async () => {
  const emitted = [];
  let attentionHandler;
  let statusHandler;
  let released = false;
  let closed = false;
  const controller = new AbortController();

  const watcher = await watchAttention({
    signal: controller.signal,
    probeEndpoint: async () => "/fixture/socket",
    connectClient: async () => ({
      getLastServerInfoMessage: () => ({ serverId: "srv_test" }),
      onAgentAttentionRequired(handler) {
        attentionHandler = handler;
        return () => {};
      },
      subscribeConnectionStatus(handler) {
        statusHandler = handler;
        return () => {};
      },
      observeEvents(events, options) {
        assert.deepEqual(events, ["agent_attention_required"]);
        assert.deepEqual(options, { notifications: false });
        return {
          ready: Promise.resolve({}),
          release: async () => { released = true; },
        };
      },
      close: async () => { closed = true; },
    }),
    writeLine: (line) => emitted.push(line),
    sleep: async () => {},
  });

  for (let i = 0; i < 20 && !attentionHandler; i++) await new Promise((r) => setTimeout(r, 5));
  attentionHandler({ agentId: "a1", reason: "finished", timestamp: "t1", shouldNotify: false });
  attentionHandler({ agentId: "a1", reason: "finished", timestamp: "t1", shouldNotify: false });
  attentionHandler({ agentId: "a2", reason: "error", timestamp: "t2", shouldNotify: false });
  controller.abort();
  statusHandler?.({ status: "disconnected" });
  await watcher.done;

  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].agentId, "a1");
  assert.equal(emitted[0].serverId, "srv_test");
  assert.equal(emitted[1].agentId, "a2");
  assert.equal(released, true);
  assert.equal(closed, true);
});
