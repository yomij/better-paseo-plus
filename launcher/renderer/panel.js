import { applyComposerCompletion, detectComposerTrigger } from "../../client/plus/composer-autocomplete";
import { bindComposerImageEvents, readImageFiles } from "../../client/plus/composer-images";

const $ = (id) => document.getElementById(id);
const input = $("prompt");
const hint = "@ 引用文件   ·   / 命令   ·   粘贴或拖入图片   ·   ⇧↵ 换行";
let workspaces = [], recent = [], models = [], workspace, agent;
let images = [], pendingImages = 0, sending = false, attempt, visible = false;
let revision = 0, loading = false, ready = false, refreshing = false;
let targetLost = false;
let suggestionTimer, suggestionVersion = 0, menu, rows = [], selected = 0;

async function rpc(request) {
  const reply = await window.webkit.messageHandlers.paseo.postMessage(request);
  if (!reply?.ok) throw new Error(reply?.error || "操作没有完成，请重试。");
  return reply.value;
}

function status(text = hint, error = false, retry = false) {
  $("status").textContent = text;
  $("status").title = text;
  $("status").classList.toggle("error", error);
  $("retry").hidden = !retry;
}

function sync() {
  document.body.dataset.ready = ready ? "yes" : "no";
  input.readOnly = sending;
  $("send").disabled = !ready || sending || pendingImages > 0 || !(input.value.trim() || images.length);
  $("send").textContent = sending ? "发送中…" : "发送 ↵";
  $("workspace").disabled = sending || refreshing || !workspaces.length;
  $("thread").disabled = sending || refreshing || !workspace;
  $("provider").disabled = sending || refreshing || targetLost || !workspace;
  for (const id of ["model", "thinking", "mode"]) $(id).disabled = loading || sending || !ready;
  $("settings").hidden = Boolean(agent);
  $("resume").hidden = !agent;
  $("workspace").textContent = workspace
    ? (workspace.name === workspace.project ? workspace.name : workspace.project + " · " + workspace.name)
    : "选择工作区";
  $("workspace").title = $("workspace").textContent;
  $("thread").textContent = agent?.title || "新对话";
  $("thread").title = agent?.title || "选择已有对话";
  if (agent) $("resume").textContent = agent.provider + "  ·  沿用原对话设置" + (agent.running ? "  ·  任务进行中，发送补充指令" : "");
}

function options(id, items, preferred, placeholder) {
  const choices = items.map((m) => new Option(m.label, m.id));
  if (placeholder) choices.unshift(new Option(placeholder, ""));
  $(id).replaceChildren(...choices);
  if (items.some((m) => m.id === preferred)) $(id).value = preferred;
}

function updateThinking(preferred) {
  const choices = models.find((m) => m.id === $("model").value)?.thinkingOptions || [];
  options("thinking", choices, preferred, "默认思考");
  $("thinking").hidden = !choices.length;
}

function fail(error) {
  status(error.message || "连接失败，请重新打开悬浮窗。", true, true);
  refreshing = loading = ready = false;
  sync();
}

// 每次刷新或更换服务商生成新编号，慢请求不能覆盖后一次选择；草稿不写磁盘。
async function loadSettings(preserve = false) {
  const current = ++revision;
  ready = Boolean(workspace && agent);
  loading = !ready;
  status(ready ? hint : "正在获取可用模型…");
  sync();
  if (ready) return;
  const previous = preserve ? [$("model").value, $("thinking").value, $("mode").value] : [];
  const provider = $("provider").value;
  if (!preserve) for (const id of ["model", "thinking", "mode"]) $(id).replaceChildren();
  try {
    const catalog = await rpc({ op: "catalog", provider });
    if (current !== revision) return;
    models = catalog.models;
    if (!models.length) throw new Error("没有可用模型，请更换服务商。");
    // 面板隐藏期间设置也可能被替换。只有用户重新选择工作区/会话才接受新默认值。
    const oldModel = models.find((m) => m.id === previous[0]);
    if ((previous[0] && !oldModel)
        || (previous[1] && !oldModel?.thinkingOptions?.some((item) => item.id === previous[1]))
        || (previous[2] && !catalog.modes.some((item) => item.id === previous[2]))) {
      targetLost = true;
      throw new Error("原模型或权限已不可用，请重新选择工作区或对话。");
    }
    options("model", models, previous[0] || models.find((m) => m.isDefault)?.id);
    updateThinking(previous[1]);
    options("mode", catalog.modes, previous[2], "默认权限");
    $("mode").hidden = !catalog.modes.length;
    loading = false;
    ready = Boolean(workspace);
    status();
    sync();
  } catch (error) {
    if (current === revision) fail(error);
  }
}


// 同名目标显示足以区分彼此的短 ID，选择列表和已选标题始终使用同一名称。
function distinguish(items, key, field) {
  const groups = new Map();
  for (const item of items) {
    const group = key(item);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    let n = 6;
    const ids = group.map((item) => item.id);
    while (n < 256 && new Set(ids.map((id) => id.slice(-n))).size < ids.length) n++;
    for (const item of group) item[field] = "[" + item.id.slice(-n) + "] " + item[field];
  }
}

async function refresh() {
  if (sending) return;
  const current = ++revision;
  ready = false;
  refreshing = loading = true;
  status("正在连接本机 Paseo…");
  sync();
  try {
    const list = await rpc({ op: "list" });
    if (current !== revision) return;
    refreshing = false;
    const previousProvider = $("provider").value;
    const previousWorkspace = workspace;
    const previousAgent = agent;
    ({ workspaces, recent } = list);
    distinguish(workspaces, (w) => JSON.stringify([w.project, w.name]), "name");
    distinguish(recent, (a) => JSON.stringify([a.workspaceId, a.title]), "title");
    workspace = previousWorkspace ? workspaces.find((w) => w.id === previousWorkspace.id)
      : targetLost ? null : workspaces[0];
    agent = recent.find((a) => a.id === previousAgent?.id && a.workspaceId === workspace?.id);
    const preferred = recent.find((a) => a.workspaceId === workspace?.id)?.provider;
    options("provider", list.providers, previousProvider || preferred);
    // 重试、隐藏再打开也不能解除锁定，否则原草稿可能被误发到新目标。
    if ((previousWorkspace && !workspace) || (previousAgent && !agent)
        || (!agent && previousProvider && previousProvider !== $("provider").value)) targetLost = true;
    if (!workspaces.length) throw new Error("请先在 Paseo 中创建工作区。");
    if (!list.providers.length) throw new Error("请先在 Paseo 中启用服务商。");
    if (targetLost) throw new Error("原目标已不可用，请重新选择工作区或对话。");
    await loadSettings(true);
  } catch (error) {
    if (current === revision) fail(error);
  }
}

function selection() {
  return agent ? { workspaceId: workspace.id, agentId: agent.id }
    : { workspaceId: workspace.id, provider: $("provider").value, model: $("model").value };
}

function closeMenu() {
  clearTimeout(suggestionTimer);
  ++suggestionVersion;
  menu = null;
  $("chooser").hidden = true;
  $("results").replaceChildren();
  rows = [];
}

function point(index) {
  if (!rows.length) return;
  $("results").children[selected]?.classList.remove("active");
  selected = (index + rows.length) % rows.length;
  const item = $("results").children[selected];
  item.classList.add("active");
  item.scrollIntoView({ block: "nearest" });
}

function choose(index) {
  const item = rows[index];
  const active = menu;
  if (!item || !active) return;
  closeMenu();
  if (active.trigger) {
    const result = applyComposerCompletion(input.value, active.trigger, item.name);
    input.value = result.text;
    input.setSelectionRange(result.cursor, result.cursor);
    sync();
  } else {
    if (active.kind === "workspace") {
      workspace = item.value;
      agent = null;
    } else {
      agent = item.value;
    }
    targetLost = false;
    // 切换工作区或会话后回到默认权限；不要沿用上次显式选择的授权。
    loadSettings();
  }
  input.focus();
}

function renderRows() {
  const query = $("search").value.trim().toLowerCase();
  rows = menu.items.filter((item) => (item.name + " " + item.description).toLowerCase().includes(query));
  const list = $("results");
  list.replaceChildren();
  if (!rows.length) list.textContent = "没有匹配项";
  rows.forEach((item, index) => {
    const button = document.createElement("button");
    const name = document.createElement("span"), detail = document.createElement("small");
    name.textContent = item.name;
    detail.textContent = item.description;
    button.append(name, detail);
    button.tabIndex = -1;
    button.onmousedown = (event) => event.preventDefault();
    button.onclick = () => choose(index);
    list.append(button);
  });
  selected = 0;
  point(0);
}

function showMenu(config) {
  menu = config;
  $("chooser").hidden = false;
  $("chooser").classList.toggle("suggest", Boolean(menu.trigger));
  $("search").hidden = Boolean(menu.trigger);
  $("search").value = "";
  if (!menu.trigger) {
    $("search").placeholder = menu.kind === "workspace" ? "搜索项目或工作区" : "搜索当前工作区的最近对话";
    $("search").focus();
  }
  renderRows();
}

$("workspace").onclick = () => {
  closeMenu();
  showMenu({ kind: "workspace", items: workspaces.map((w) => ({ name: w.name, description: w.project, value: w })) });
};
$("thread").onclick = () => {
  closeMenu();
  const items = recent.filter((a) => a.workspaceId === workspace.id)
    .map((a) => ({ name: a.title, description: a.provider + (a.running ? " · 进行中" : ""), value: a }));
  showMenu({ kind: "thread", items: [{ name: "＋ 新对话", description: workspace.name, value: null }, ...items] });
};
$("search").oninput = renderRows;
$("provider").onchange = () => { loadSettings(); input.focus(); };
$("model").onchange = () => { updateThinking(); input.focus(); };
$("mode").onchange = $("thinking").onchange = () => input.focus();

function suggest() {
  closeMenu();
  if (!ready || sending || input.selectionStart !== input.selectionEnd) return;
  const trigger = detectComposerTrigger(input.value, input.selectionStart);
  if (!trigger || trigger.query.length > 256) return;
  const version = suggestionVersion;
  suggestionTimer = setTimeout(async () => {
    try {
      const items = await rpc({ op: "suggest", ...selection(), kind: trigger.kind, query: trigger.query });
      if (items.length && version === suggestionVersion && trigger.end === input.selectionStart && visible) {
        showMenu({ trigger, items });
      }
    } catch (error) {
      if (version === suggestionVersion) status(error.message, true);
    }
  }, 240);
}

input.oninput = (event) => {
  if (ready) status();
  sync();
  if (event.isComposing) closeMenu(); else suggest();
};
input.onclick = suggest;
input.oncompositionstart = closeMenu;
input.onblur = () => { if (!menu || menu.trigger) closeMenu(); };

function drawImages() {
  $("images").replaceChildren(...images.map((file) => {
    const button = document.createElement("button"), thumb = document.createElement("img");
    thumb.src = file.previewUri;
    thumb.alt = file.name;
    button.title = "移除 " + file.name;
    button.append(thumb);
    button.onclick = () => {
      if (sending) return;
      images = images.filter((image) => image !== file);
      drawImages();
      input.focus();
    };
    return button;
  }));
  sync();
}

bindComposerImageEvents(document.body, {
  onDragChange(active) { document.body.classList.toggle("drag", active); },
  async onFiles(files) {
    if (sending || pendingImages) return;
    pendingImages++;
    closeMenu();
    sync();
    try {
      const result = await readImageFiles(files, images.length, true);
      images.push(...result.added);
      if (result.error) status(result.error, true);
    } finally {
      pendingImages--;
      drawImages();
      input.focus();
    }
  },
});

async function send() {
  if ($("send").disabled || !visible || sending) return;
  closeMenu();
  const body = { op: "send", ...selection(), text: input.value.trim() };
  if (!agent && $("mode").value) body.mode = $("mode").value;
  if (!agent && $("thinking").value) body.thinking = $("thinking").value;
  // 重试同一份草稿复用请求 ID；文件用内存中的唯一 ID，避免将 Base64 再序列化一次。
  const signature = JSON.stringify([body, images.map((image) => image.id)]);
  if (signature !== attempt?.signature) attempt = { signature, id: crypto.randomUUID() };
  sending = true;
  sync();
  status("正在发送…");
  try {
    await rpc({ ...body, requestId: attempt.id, images: images.map(({ data, mimeType }) => ({ data, mimeType })) });
    input.value = "";
    images = [];
    agent = attempt = null;
    $("mode").value = "";
    ready = false;
    drawImages();
    if (visible) await rpc({ op: "hide" });
  } catch (error) {
    status(error.message || "未确认发送结果，请先查看 Paseo。", true);
  } finally {
    sending = false;
    sync();
    if (visible) input.focus();
  }
}

$("send").onclick = send;
$("close").onclick = () => rpc({ op: "hide" });
$("retry").onclick = () => { refresh(); input.focus(); };
document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  const key = event.key;
  if (key === "Escape") {
    event.preventDefault();
    if (menu) { closeMenu(); input.focus(); } else rpc({ op: "hide" });
  } else if (menu && (key === "ArrowUp" || key === "ArrowDown")) {
    event.preventDefault();
    point(selected + (key === "ArrowUp" ? -1 : 1));
  } else if (menu && (key === "Tab" || key === "Enter") && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) choose(selected);
  } else if (event.target === input && key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) send();
  } else if (event.target === input && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) {
    closeMenu();
  }
});

window.launcherShow = () => {
  visible = true;
  input.focus();
  refresh();
};
window.launcherHide = () => {
  visible = false;
  closeMenu();
  if (!sending) ++revision;
  document.body.classList.remove("drag");
};
