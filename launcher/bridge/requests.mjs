import { z } from "zod";

export class LauncherError extends Error {}

const id = z.string().min(1).max(256);
const selection = {
  workspaceId: id,
  agentId: id.optional(),
  provider: z.string().max(128).optional(),
  model: z.string().max(256).optional(),
};

const image = z.strictObject({
  // 与看板的 FileReader 输出一致，只收纯 Base64，不能让面板指定磁盘路径或 URL。
  data: z.base64().min(1).refine((s) => Buffer.byteLength(s, "base64") <= 10 * 1024 * 1024),
  mimeType: z.string().max(96).regex(/^image\/[a-z0-9.+-]+$/i),
});

const schema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("catalog"), provider: id }),
  z.strictObject({
    op: z.literal("suggest"), ...selection,
    kind: z.enum(["mention", "slash"]), query: z.string().max(256),
  }),
  z.strictObject({
    op: z.literal("send"), ...selection,
    mode: z.string().max(256).optional(), thinking: z.string().max(256).optional(),
    text: z.string().max(1_000_000), images: z.array(image).max(6).optional(), requestId: id,
  }),
]);

/** 只接收面板约定的四种请求，先校验，后连接；不接受任意命令、主机、RPC 或 cwd。 */
export function parseRequest(input) {
  const result = schema.safeParse(input);
  if (!result.success) throw new LauncherError("悬浮窗请求格式不正确，请检查输入和图片。");
  const request = result.data;
  if (request.op === "send") {
    if (!request.text.trim() && !request.images?.length) throw new LauncherError("请输入消息或添加图片。");
    if (!request.agentId && (!request.provider || !request.model)) {
      throw new LauncherError("请选择可用的服务商和模型。");
    }
  }
  return request;
}

// 与看板一致：兼容旧版 ready、新版 available，显式禁用的服务商不能被兜底逻辑重新启用。
async function availableProviders(api) {
  let { entries } = await api.providers.snapshot();
  if (entries.some((p) => p.enabled !== false && p.status === "loading")) {
    const ready = await api.providers.waitForReady({ timeoutMs: 3500 }).catch(() => null);
    if (ready) entries = ready.entries;
  }
  const enabled = (p) => p.enabled !== false;
  const ready = entries.filter((p) => enabled(p) && [undefined, "ready", "available"].includes(p.status));
  if (ready.length) return ready;
  const fallback = await api.providers.listAvailable().catch(() => null);
  return (fallback?.providers ?? [])
    .filter((p) => p.available)
    .map((p) => entries.find((e) => e.provider === p.provider) ?? p)
    .filter(enabled);
}

function option({ id, label }) {
  return { id, label: label || id };
}

async function catalog(api, entry) {
  const [models, modes] = await Promise.all([
    api.providers.listModels(entry.provider).catch(() => null),
    api.providers.listModes(entry.provider).catch(() => null),
  ]);
  const rawModels = models?.models?.length ? models.models : entry.models ?? [];
  const rawModes = modes?.modes?.length ? modes.modes : entry.modes ?? [];
  return {
    models: rawModels.filter((model) => model.isSelectable !== false).map((model) => ({
      ...option(model),
      isDefault: Boolean(model.isDefault),
      thinkingOptions: (model.thinkingOptions ?? []).map(option),
    })),
    modes: rawModes.map(option),
  };
}

function isVisible(item) {
  return item && !item.archivedAt && !item.archivingAt && !item.background && !item.internal;
}

function isWorkspace(ws) {
  return isVisible(ws) && ws.workspaceDirectory && !ws.foreign;
}

function isConversation(agent) {
  return isVisible(agent) && !agent.providerUnavailable && !agent.labels?.["paseo.parent-agent-id"];
}

function isRunning(agent) {
  return agent.status === "running" || Boolean(agent.activeTurn);
}

async function allWorkspaces(api) {
  const items = new Map();
  const cursors = new Set();
  let cursor;
  do {
    const page = await api.workspaces.list({ page: { limit: 200, cursor } });
    for (const ws of page.entries) if (isWorkspace(ws)) items.set(ws.id, ws);
    cursor = page.pageInfo?.nextCursor;
    if (cursors.has(cursor)) throw new LauncherError("工作区列表读取异常，请重新打开悬浮窗。");
    cursors.add(cursor);
  } while (cursor);
  return items;
}

function time(item) {
  return Date.parse(item.activityAt || item.updatedAt || item.createdAt || "") || 0;
}

/** 工作区取全量；最近对话只取一页摘要，不订阅消息，不读取时间线。 */
async function list(api, providersPromise) {
  const [spaces, { entries }, providers] = await Promise.all([
    allWorkspaces(api),
    api.agents.list({ sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } }),
    providersPromise,
  ]);
  const available = new Set(providers.map((p) => p.provider));
  const activity = new Map([...spaces].map(([id, ws]) => [id, time(ws)]));
  const recent = entries.map((e) => e.agent)
    .filter((a) => isConversation(a) && spaces.has(a.workspaceId) && available.has(a.provider))
    .sort((a, b) => time(b) - time(a))
    .map((a) => {
      activity.set(a.workspaceId, Math.max(activity.get(a.workspaceId), time(a)));
      return {
        id: a.id, title: a.title?.trim() || spaces.get(a.workspaceId).name,
        workspaceId: a.workspaceId, provider: a.provider, running: isRunning(a),
      };
    });
  const workspaces = [...spaces.values()]
    .sort((a, b) => activity.get(b.id) - activity.get(a.id) || a.name.localeCompare(b.name))
    .map((ws) => ({
      id: ws.id, name: ws.title?.trim() || ws.name,
      project: ws.projectCustomName?.trim() || ws.projectDisplayName || "无项目",
    }));
  return {
    workspaces, providers: providers.map((p) => option({ id: p.provider, label: p.label })), recent,
  };
}

async function suggest(client, request, agent) {
  const { workspaceId, query } = request;
  // 由现有插件按已登记的工作区解析目录；这里只传 ID，不接收或拼装文件系统路径。
  if (request.kind === "mention") {
    const { files } = await client.invokePluginRpc("better-paseo-plus", "plus.composer.files", {
      workspaceId, query, limit: 20,
    });
    return files
      .filter(({ path }) => path && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes(".."))
      .map((f) => ({ name: f.path, description: f.kind === "dir" ? "目录" : "文件" }));
  }
  const { commands } = await client.invokePluginRpc("better-paseo-plus", "plus.composer.commands", {
    workspaceId, provider: agent?.provider ?? request.provider,
    ...(agent ? { agentId: agent.id } : request.model ? { model: request.model } : {}),
  });
  const needle = query.toLowerCase().trim();
  return commands
    .filter((c) => c.name.toLowerCase().includes(needle) || c.description?.toLowerCase().includes(needle))
    .slice(0, 20)
    .map((c) => ({ name: c.name, description: c.description || c.argumentHint || "" }));
}

export async function execute(request, api, client) {
  const { op, workspaceId, agentId, provider, model, mode, thinking, text, images, requestId } = request;
  if (op === "list") return list(api, availableProviders(api));

  const providers = await availableProviders(api);
  const entry = providers.find((p) => p.provider === provider);
  if (op === "catalog") {
    if (!entry) throw new LauncherError("该服务商暂不可用，请重新选择。");
    return catalog(api, entry);
  }

  // 面板打开后，工作区可能已归档、会话可能被移动。只接受精确 ID，不接受宿主支持的前缀/标题匹配。
  const workspace = api.workspaces.ref(workspaceId);
  const ws = await workspace.refresh();
  if (!isWorkspace(ws) || ws.id !== workspaceId) throw new LauncherError("工作区已不可用，请重新选择。");
  const handle = agentId ? api.agents.ref(agentId) : null;
  const agent = handle ? (await handle.refresh())?.agent : null;
  if (agentId) {
    if (!isConversation(agent) || agent.id !== agentId || agent.workspaceId !== workspaceId) {
      throw new LauncherError("该对话不可用或已移出当前工作区，请重新选择。");
    }
    if (!providers.some((p) => p.provider === agent.provider)) throw new LauncherError("原对话服务商暂不可用。");
  } else if (!entry && request.kind !== "mention") {
    throw new LauncherError("该服务商暂不可用，请重新选择。");
  }

  if (op === "suggest") return suggest(client, request, agent);

  const attachments = images?.length ? { images } : {};
  if (handle) {
    // 不覆盖原模型和权限。锁定的 0.16 SDK 不支持 queue；使用 steer，
    // 即使刷新后才开始新一轮也不默认打断，失败不自动重发。
    await handle.send(text, { messageId: requestId, activeTurnBehavior: "steer", ...attachments });
    return { id: agentId };
  }

  // 服务商、模型和权限可能在面板打开后改变，绝不因为选项失效自动换成别的模式。
  const { models, modes } = await catalog(api, entry);
  const chosen = models.find((m) => m.id === model);
  if (!chosen) throw new LauncherError("模型已不可用，请重新选择。");
  if (mode && !modes.some((m) => m.id === mode)) throw new LauncherError("权限模式已不可用，请重新选择。");
  if (thinking && !chosen.thinkingOptions.some((o) => o.id === thinking)) {
    throw new LauncherError("思考选项已不可用，请重新选择。");
  }
  const created = await workspace.agents.create({
    config: {
      provider: `${provider}/${model}`,
      ...(mode ? { modeId: mode } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
    },
    prompt: text, ...attachments, idempotencyKey: requestId,
  });
  return { id: created.id };
}
