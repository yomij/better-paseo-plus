import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../test/unit/helpers/quiet-renderer";
import { SidebarFilePanel } from "../../client/details/file-preview";
import { parseImageDataUrl, readImageFiles } from "../../client/plus/composer-images";
import { NewConversationPicker } from "../../client/plus/new-conversation-picker";
import { loadReadyProviders, sendFollowUpMessage } from "../../client/plus/new-conversation-logic";
import { DOUBLE_OPTION_MS, NewConversationShortcutHandler, newConversationShortcutBadge, newConversationShortcutHint } from "../../client/plus/new-conversation-shortcut";
import type { BoardController } from "../../client/tasks/board/use-board";
import { chatTarget, DetailChat } from "../../client/tasks/cards/detail-chat";
import { taskTokens } from "../../client/tasks/cards/tokens";
import { sampleCards } from "../../client/tasks/sample-cards";

const rpcHandlers = new Map<string, (input: unknown) => unknown>();
const rpcCallers = new Map<string, (input: unknown) => Promise<unknown>>();

vi.mock("react-native", () => import("../../test/unit/helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: { name: string }) => {
    let caller = rpcCallers.get(rpc.name);
    if (!caller) {
      caller = (input: unknown) => {
        const handler = rpcHandlers.get(rpc.name);
        return handler ? Promise.resolve(handler(input)) : Promise.resolve(undefined);
      };
      rpcCallers.set(rpc.name, caller);
    }
    return caller;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const native = await import("../../test/unit/helpers/rn-mock");
  return {
    AgentChat: (props: Record<string, unknown>) => React.createElement("AgentChat", props),
    Modal: Object.assign(native.Modal, { Content: native.View }),
    ScrollView: native.ScrollView, TextInput: native.TextInput, Icon: () => null,
  };
});

const theme = { colors: {
  surface0: "#ffffff", surface1: "#f7f7f8", surface2: "#efeff1", border: "#e2e2e6",
  foreground: "#1b1b1f", foregroundMuted: "#6b6b75", accent: "#3b6fe0", accentForeground: "#ffffff",
  statusSuccess: "#1f8a5b", statusWarning: "#a36a00", statusDanger: "#d93636",
} };
let renderer: TestRenderer.ReactTestRenderer;

beforeEach(() => {
  rpcHandlers.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__rnMockOS", "web");
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => renderer?.unmount());
});

function host(testID: string) {
  return renderer.root.find((n) => typeof n.type === "string" && n.props.testID === testID);
}

function maybeHost(testID: string) {
  return renderer.root.findAll((n) => typeof n.type === "string" && n.props.testID === testID)[0];
}

function emptyLanes(extra?: Partial<Record<"needs_input" | "running" | "review" | "done" | "archived", unknown[]>>) {
  const lane = (cards: unknown[] = []) => ({ cards, hasMore: false, loading: false, initialLoading: false });
  return {
    needs_input: lane(extra?.needs_input),
    running: lane(extra?.running),
    review: lane(extra?.review),
    done: lane(extra?.done),
    archived: lane(extra?.archived),
  };
}

it.each([false, true])("聊天沿用原会话的原生输入框，文件抽屉按主机和对话隔离（手机：%s）", async (phone) => {
  if (phone) vi.stubGlobal("__rnMockOS", "ios");
  const local = sampleCards()[0]!;
  const card = { ...local, host: { id: "remote", label: "Other", local: false, online: true } };
  expect(chatTarget(local, "local")).toBe("local");
  expect(chatTarget({ ...card, host: { ...card.host, online: false } }, "local")).toBeUndefined();
  const hostId = chatTarget(card, "local")!;
  expect(hostId).toBe("remote");
  const back = vi.fn();
  await act(async () => {
    renderer = TestRenderer.create(<DetailChat theme={theme} card={card} hostId={hostId}
      tokens={taskTokens(theme)} phone={phone} zh onBack={back} headerActions={<span />} />);
  });
  const chat = host("detail-chat");
  expect(chat.props).toMatchObject({ hostId: "remote", agentId: card.id });
  // 社区的只读预览传 composer=false，Plus 必须让宿主自动挂载输入框。
  expect(chat.props.composer).toBeUndefined();
  expect(renderer.root.findByType(SidebarFilePanel).props.taskId).toBe("remote\u0000" + card.id);
  expect(host("detail-chat-header").findByType("span")).toBeDefined();
  await act(async () => host("detail-chat-back").props.onPress());
  expect(back).toHaveBeenCalledOnce();
});

it("居中悬浮框只选本机工作区，支持输入首条消息直接开聊、兼容 available 状态且重试复用请求键", async () => {
  const create = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue({ id: "new" });
  const ref = vi.fn((id: string) => ({ id, agents: { create } }));
  const board = {
    hostId: "local", hosts: { options: [] }, language: "zh",
    params: { workspaceIds: ["remote-ws"], providers: [] },
    tasks: {
      lanes: emptyLanes(),
      workspaces: [
        { id: "local-ws", projectId: "project", projectName: "Demo", name: "Local" },
        { id: "remote-ws", projectId: "project", projectName: "Demo", name: "Remote", foreign: true },
      ],
    },
    paseo: {
      projects: { list: async () => ({ projects: [] }) },
      providers: {
        // Paseo 0.22.4 中可用服务返回 status: "available" 且 enabled 可省略。
        snapshot: async () => ({ entries: [
          { provider: "disabled-one", enabled: false, status: "available" },
          { provider: "codex", status: "available", label: "Codex" },
        ] }),
        listModels: async () => ({ models: [{ id: "gpt-default", label: "GPT Default", isDefault: true }] }),
        listModes: async () => ({ modes: [] }),
      },
      workspaces: { ref },
    },
  } as unknown as BoardController;
  const onCreated = vi.fn();
  await act(async () => {
    renderer = TestRenderer.create(
      <NewConversationPicker board={board} theme={theme} onClose={vi.fn()} onCreated={onCreated} />,
    );
  });

  await act(async () => { host("quick-composer-input").props.onChangeText("帮我看下这个问题"); });
  await act(async () => { await host("quick-composer-submit").props.onPress(); });
  expect(onCreated).not.toHaveBeenCalled();
  await act(async () => { await host("quick-composer-submit").props.onPress(); });

  expect(ref.mock.calls).toEqual([["local-ws"], ["local-ws"]]);
  const request = create.mock.calls[0]![0];
  expect(request).toEqual({
    config: { provider: "codex/gpt-default" },
    prompt: "帮我看下这个问题",
    idempotencyKey: expect.any(String),
  });
  expect(create.mock.calls[1]![0]).toEqual(request);
  expect(onCreated).toHaveBeenCalledExactlyOnceWith("new");
});

it("下方 Banner 支持切换项目、新建 Git Worktree、切模型/思考/权限并创建空对话，弹层锚定在对应胶囊内", async () => {
  const createWorkspace = vi.fn().mockResolvedValue({ id: "ws-fresh" });
  const createAgent = vi.fn().mockResolvedValue({ id: "agent-fresh" });
  const board = {
    hostId: "local-2", hosts: { options: [] }, language: "zh",
    params: { workspaceIds: [], providers: [] },
    tasks: {
      lanes: emptyLanes(),
      workspaces: [
        { id: "ws-alpha", projectId: "p1", projectName: "Alpha", name: "main", projectPath: "/tmp/alpha" },
        { id: "ws-beta", projectId: "p2", projectName: "Beta", name: "dev", projectPath: "/tmp/beta" },
      ],
    },
    paseo: {
      projects: { list: async () => ({ projects: [
        { projectId: "p1", projectDisplayName: "Alpha", projectRootPath: "/tmp/alpha", projectKind: "git" },
        { projectId: "p2", projectDisplayName: "Beta", projectRootPath: "/tmp/beta", projectKind: "git" },
      ] }) },
      providers: {
        snapshot: async () => ({ entries: [
          { provider: "codex", enabled: true, status: "available", label: "Codex" },
          { provider: "antigravity", enabled: true, status: "available", label: "Antigravity" },
        ] }),
        listModels: async (provider: string) => ({
          models: [{ id: `${provider}-m1`, label: `${provider} Model`, isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] }],
        }),
        listModes: async () => ({ modes: [{ id: "full-access", label: "Full access" }] }),
      },
      workspaces: {
        create: createWorkspace,
        ref: (id: string) => ({ id, agents: { create: createAgent } }),
      },
    },
  } as unknown as BoardController;
  const onCreated = vi.fn();
  await act(async () => {
    renderer = TestRenderer.create(
      <NewConversationPicker board={board} theme={theme} onClose={vi.fn()} onCreated={onCreated} />,
    );
  });

  // 权限弹层应锚定在权限胶囊容器下（不再错位到卡片左下角）
  await act(async () => { host("composer-mode-pill").props.onPress(); });
  const modeAnchor = host("composer-mode-pill-anchor");
  expect(modeAnchor.findAll((n) => typeof n.type === "string" && n.props.testID === "popover-mode").length).toBe(1);
  await act(async () => { host("popover-mode-opt-full-access").props.onPress(); });

  await act(async () => { host("banner-project-pill").props.onPress(); });
  await act(async () => { host("pick-project-p2").props.onPress(); });
  await act(async () => { host("banner-workspace-pill").props.onPress(); });
  await act(async () => { host("pick-workspace-new-worktree").props.onPress(); });
  await act(async () => { host("new-workspace-name").props.onChangeText("feature-x"); });

  await act(async () => { host("composer-model-pill").props.onPress(); });
  await act(async () => { host("pick-provider-antigravity").props.onPress(); });
  await act(async () => { host("pick-model-antigravity-m1").props.onPress(); });
  await act(async () => { host("composer-thinking-pill").props.onPress(); });
  await act(async () => { host("popover-thinking-opt-high").props.onPress(); });
  await act(async () => { host("composer-mode-pill").props.onPress(); });
  await act(async () => { host("popover-mode-opt-full-access").props.onPress(); });

  await act(async () => { await host("quick-composer-submit").props.onPress(); });

  expect(createWorkspace).toHaveBeenCalledWith({
    source: { kind: "worktree", projectId: "p2", cwd: "/tmp/beta", action: "branch-off" },
    title: "feature-x",
    idempotencyKey: expect.any(String),
  });
  expect(createAgent).toHaveBeenCalledWith({
    config: { provider: "antigravity/antigravity-m1", thinkingOptionId: "high", modeId: "full-access" },
    idempotencyKey: expect.any(String),
  });
  expect(onCreated).toHaveBeenCalledExactlyOnceWith("agent-fresh");
});

it("支持通过 Banner 接续之前的对话，并支持图片载荷透传", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const doneCard = sampleCards().find((item) => item.lane === "done")!;
  const runningCard = sampleCards().find((item) => item.lane === "running")!;
  const board = {
    hostId: "local-continue", hosts: { options: [] }, language: "zh",
    params: { workspaceIds: [], providers: [] },
    tasks: {
      lanes: emptyLanes({ done: [doneCard], running: [runningCard] }),
      workspaces: [{ id: "ws-1", projectId: "p1", projectName: "Demo", name: "main" }],
    },
    paseo: {
      projects: { list: async () => ({ projects: [] }) },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "available", label: "Codex" }] }),
        listModels: async () => ({ models: [{ id: "m1", isDefault: true }] }),
        listModes: async () => ({ modes: [] }),
      },
      agents: { ref: (id: string) => ({ id, send }) },
      workspaces: { ref: vi.fn() },
    },
  } as unknown as BoardController;

  const onClose = vi.fn();
  const onContinue = vi.fn();
  await act(async () => {
    renderer = TestRenderer.create(
      <NewConversationPicker board={board} theme={theme} onClose={onClose} onCreated={vi.fn()} onContinue={onContinue} />,
    );
  });

  await act(async () => { host("banner-continue-pill").props.onPress(); });
  await act(async () => { host(`continue-chat-${runningCard.id}`).props.onPress(); });
  expect(maybeHost("quick-composer-continue-bar")).toBeDefined();
  await act(async () => { host("quick-composer-input").props.onChangeText("顺便补一下测试"); });
  await act(async () => { await host("quick-composer-submit").props.onPress(); });

  expect(send).toHaveBeenCalledWith("顺便补一下测试", { activeTurnBehavior: "queue" });
  expect(onContinue).toHaveBeenCalledWith(runningCard);
  expect(onClose).toHaveBeenCalledOnce();

  // 直接验证带图片的追问载荷格式
  await sendFollowUpMessage(
    { agents: { ref: () => ({ send }) } as never },
    doneCard,
    "看截图",
    [{ data: "AAAA", mimeType: "image/png" }],
  );
  expect(send).toHaveBeenLastCalledWith("看截图", { images: [{ data: "AAAA", mimeType: "image/png" }] });
});

it("图片解析与读取正确剥离 data URI 前缀并限制单图体积", async () => {
  expect(parseImageDataUrl("data:image/jpeg;base64,/9j/4AAQ")).toEqual({ mimeType: "image/jpeg", data: "/9j/4AAQ" });
  expect(parseImageDataUrl("not-a-data-url")).toBeNull();

  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL() {
      this.result = "data:image/png;base64,iVBORw0KGgo=";
      this.onload?.();
    }
  }
  vi.stubGlobal("FileReader", FakeFileReader);
  const ok = await readImageFiles([
    { name: "shot.png", type: "image/png", size: 1024 } as File,
    { name: "huge.png", type: "image/png", size: 20 * 1024 * 1024 } as File,
    { name: "note.txt", type: "text/plain", size: 10 } as File,
  ], 0, true);
  expect(ok.added).toHaveLength(1);
  expect(ok.added[0]).toMatchObject({ name: "shot.png", mimeType: "image/png", data: "iVBORw0KGgo=" });
  expect(ok.error).toContain("10 MB");
});

async function mountShortcut() {
  vi.useFakeTimers();
  const target = new EventTarget();
  const doc = { body: { tagName: "BODY" }, activeElement: { tagName: "BODY" } };
  vi.stubGlobal("window", target);
  vi.stubGlobal("document", doc);
  const onTrigger = vi.fn();
  const rootRef = { current: { contains: () => true, querySelector: () => null } as never };
  await act(async () => {
    renderer = TestRenderer.create(<NewConversationShortcutHandler active rootRef={rootRef} onTrigger={onTrigger} />);
  });

  const fire = (type: string, code = "AltLeft", props: Partial<KeyboardEvent> = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      key: code.startsWith("Alt") ? "Alt" : code, code, altKey: type === "keydown", ...props,
    });
    target.dispatchEvent(event);
    return event;
  };
  const tap = (code = "AltLeft", duration = 30) => {
    fire("keydown", code);
    vi.advanceTimersByTime(duration);
    return fire("keyup", code);
  };
  return { onTrigger, doc, fire, tap };
}

it("看板内双击 Option 在第二次释放时触发，兼容左右键，不再拦截双空格", async () => {
  const { onTrigger, fire, tap } = await mountShortcut();
  expect(newConversationShortcutHint("zh")).toBe("双击 Option");
  expect(newConversationShortcutHint("en")).toBe("Double Option");
  expect(newConversationShortcutBadge()).toBe("⌥⌥");
  expect(tap("Space").defaultPrevented).toBe(false);
  expect(tap("Space").defaultPrevented).toBe(false);
  tap();
  vi.advanceTimersByTime(DOUBLE_OPTION_MS + 1);
  tap();
  fire("keydown", "AltRight");
  expect(onTrigger).not.toHaveBeenCalled();
  vi.advanceTimersByTime(DOUBLE_OPTION_MS);
  expect(fire("keyup", "AltRight").defaultPrevented).toBe(true);
  expect(onTrigger).toHaveBeenCalledOnce();
  tap("AltRight");
  tap("AltRight");
  expect(onTrigger).toHaveBeenCalledTimes(2);
  await act(async () => renderer.unmount());
  tap();
  tap();
  expect(onTrigger).toHaveBeenCalledTimes(2);
});

it("Mac 网页看板在悬浮窗接管焦点后取消触发，否则正常打开", async () => {
  const { onTrigger, doc, fire, tap } = await mountShortcut();
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh) Safari" });
  let focused = false;
  Object.assign(doc, { hasFocus: () => focused });
  tap();
  tap();
  vi.advanceTimersByTime(150);
  focused = true;
  tap();
  tap();
  fire("blur");
  vi.advanceTimersByTime(150);
  expect(onTrigger).not.toHaveBeenCalled();
  tap();
  tap();
  vi.advanceTimersByTime(150);
  expect(onTrigger).toHaveBeenCalledOnce();
});

it("组合、长按、重叠按键、鼠标、输入法或失焦均取消待触发的 Option", async () => {
  const { onTrigger, doc, fire, tap } = await mountShortcut();
  for (const interrupt of ["pointerdown", "wheel", "blur", "compositionstart", "visibilitychange"]) {
    tap();
    fire(interrupt);
  }
  for (const cancel of [
    () => fire("keydown", "KeyA"),
    () => fire("keydown", "AltRight"),
    () => fire("keydown", "AltLeft", { repeat: true }),
    () => fire("pointerdown"),
    () => vi.advanceTimersByTime(DOUBLE_OPTION_MS + 1),
  ]) {
    tap();
    fire("keydown");
    cancel();
    fire("keyup");
  }
  for (const props of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }]) {
    tap();
    fire("keydown", "AltLeft", props);
    fire("keyup");
  }
  doc.activeElement = { tagName: "TEXTAREA" };
  tap();
  tap();
  doc.activeElement = doc.body;
  tap();
  expect(onTrigger).not.toHaveBeenCalled();
  tap();
  expect(onTrigger).toHaveBeenCalledOnce();
});

it("加载可用 Agent 时等待懒加载并兜底 listAvailable，跳过已停用服务", async () => {
  const ready = await loadReadyProviders({
    providers: {
      snapshot: async () => ({ entries: [
        { provider: "codex", enabled: true, status: "loading", label: "Codex" },
      ] }),
      waitForReady: async () => ({ entries: [
        { provider: "claude", enabled: false, status: "available", label: "Claude" },
        { provider: "codex", status: "available", label: "Codex" },
        { provider: "copilot", enabled: true, status: "unavailable", label: "Copilot" },
      ] }),
    } as never,
  });
  expect(ready.map((item) => item.provider)).toEqual(["codex"]);

  const fallback = await loadReadyProviders({
    providers: {
      snapshot: async () => ({ entries: [
        { provider: "claude", enabled: false, status: "unavailable", label: "Claude" },
        { provider: "pi", enabled: true, status: "error", label: "Pi" },
      ] }),
      listAvailable: async () => ({ providers: [
        { provider: "claude", available: true },
        { provider: "pi", available: true },
      ] }),
    } as never,
  });
  expect(fallback).toEqual([{ provider: "pi", label: "Pi", models: undefined, modes: undefined }]);
});

it("悬浮框支持 @ 文件补全、/ 命令技能补全，以及接续对话实时命令和键盘操作", async () => {
  vi.useFakeTimers();
  const listeners = new Set<(event: KeyboardEvent) => void>();
  vi.stubGlobal("document", {
    addEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => listeners.add(fn),
    removeEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => listeners.delete(fn),
  });

  const fileRpc = vi.fn(() => ({
    files: [
      { path: "client/plus/new-conversation-picker.tsx", kind: "file" },
      { path: "client/plus", kind: "dir" },
    ],
  }));
  const commandsRpc = vi.fn(() => ({
    commands: [
      { name: "review", description: "代码审查", argumentHint: "[file]", kind: "command" },
      { name: "plan", description: "制定实施计划", argumentHint: "", kind: "skill" },
    ],
  }));
  rpcHandlers.set("plus.composer.files", fileRpc);
  rpcHandlers.set("plus.composer.commands", commandsRpc);

  const liveCommands = vi.fn().mockResolvedValue({
    commands: [{ name: "compact", description: "压缩上下文", kind: "command" }],
  });
  const doneCard = sampleCards().find((item) => item.lane === "done")!;
  const board = {
    hostId: "local-ac", hosts: { options: [] }, language: "zh",
    params: { workspaceIds: [], providers: [] },
    tasks: {
      lanes: emptyLanes({ done: [doneCard] }),
      workspaces: [{ id: "ws-ac", projectId: "p1", projectName: "Demo", name: "main", projectPath: "/tmp/demo" }],
    },
    paseo: {
      projects: { list: async () => ({ projects: [
        { projectId: "p1", projectDisplayName: "Demo", projectRootPath: "/tmp/demo", projectKind: "git" },
      ] }) },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "available", label: "Codex" }] }),
        listModels: async () => ({ models: [{ id: "m1", isDefault: true }] }),
        listModes: async () => ({ modes: [] }),
      },
      agents: { ref: (id: string) => ({ id, commands: liveCommands, send: vi.fn() }) },
      workspaces: { ref: vi.fn() },
    },
  } as unknown as BoardController;

  const onClose = vi.fn();
  await act(async () => {
    renderer = TestRenderer.create(
      <NewConversationPicker board={board} theme={theme} onClose={onClose} onCreated={vi.fn()} onContinue={vi.fn()} />,
    );
  });

  // 1) 输入 @ 触发文件补全并点击插入
  await act(async () => {
    host("quick-composer-input").props.onChangeText("帮我看下 @pick");
  });
  await act(async () => {
    vi.advanceTimersByTime(100);
    await Promise.resolve();
  });
  expect(fileRpc).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-ac", query: "pick" }));
  expect(maybeHost("composer-autocomplete-mention")).toBeDefined();

  await act(async () => {
    host("autocomplete-file-client/plus/new-conversation-picker.tsx").props.onPress();
  });
  expect(host("quick-composer-input").props.value).toBe("帮我看下 @client/plus/new-conversation-picker.tsx ");
  expect(maybeHost("composer-autocomplete-mention")).toBeUndefined();

  // 2) 输入 / 触发命令技能补全，支持键盘方向键 + Tab 插入，Esc 只关补全不关悬浮框
  await act(async () => {
    host("quick-composer-input").props.onChangeText("/");
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(commandsRpc).toHaveBeenCalledWith(expect.objectContaining({ provider: "codex", workspaceId: "ws-ac" }));
  expect(maybeHost("composer-autocomplete-slash")).toBeDefined();

  const fireKey = (key: string) => {
    const event = {
      key, shiftKey: false, repeat: false, isComposing: false, keyCode: 0,
      preventDefault: vi.fn(), stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
    for (const fn of listeners) fn(event);
    return event;
  };

  // Esc 先关闭补全菜单，不关闭整个悬浮框
  await act(async () => { fireKey("Escape"); });
  expect(maybeHost("composer-autocomplete-slash")).toBeUndefined();
  expect(onClose).not.toHaveBeenCalled();

  // 重新输入 / 并用 ArrowDown + Tab 选中第二项 `/plan`
  await act(async () => { host("quick-composer-input").props.onChangeText(""); });
  await act(async () => { host("quick-composer-input").props.onChangeText("/"); });
  await act(async () => { fireKey("ArrowDown"); });
  await act(async () => { fireKey("Tab"); });
  expect(host("quick-composer-input").props.value).toBe("/plan ");

  // 3) 切到「接续之前对话」后优先走宿主实时 agent.commands()
  await act(async () => { host("banner-continue-pill").props.onPress(); });
  await act(async () => { host(`continue-chat-${doneCard.id}`).props.onPress(); });
  await act(async () => { host("quick-composer-input").props.onChangeText("/comp"); });
  await act(async () => { await Promise.resolve(); });
  expect(liveCommands).toHaveBeenCalledOnce();
  expect(maybeHost("autocomplete-cmd-compact")).toBeDefined();
});

it("补全列表按上下键切换超出视口时会自动滚动到当前高亮项", async () => {
  vi.stubGlobal("__rnMockOS", "ios");
  const scrollTo = vi.fn();
  const { ComposerAutocompleteMenu } = await import("../../client/plus/composer-autocomplete-menu");
  const entries = Array.from({ length: 12 }, (_, idx) => ({
    kind: "file" as const,
    key: `file:src/file-${idx}.ts`,
    item: { path: `src/file-${idx}.ts`, kind: "file" as const },
  }));
  const trigger = { kind: "mention" as const, start: 0, end: 1, query: "" };
  const chrome = {
    background: "#1c1c1e", border: "#333", edge: "#333", shadow: "none",
    hover: "#2c2c2e", subtle: "#888",
  };

  await act(async () => {
    renderer = TestRenderer.create(
      <ComposerAutocompleteMenu
        open
        trigger={trigger}
        entries={entries}
        loading={false}
        activeIndex={0}
        scrollSeq={0}
        onHover={vi.fn()}
        onSelect={vi.fn()}
        zh
        theme={theme}
        chrome={chrome as never}
      />,
      {
        createNodeMock: (element) => (element.type === "ScrollView" ? { scrollTo } : null),
      },
    );
  });

  // 模拟每行高度 36px 的布局结果，并把第 9 项（y=324，超出 224px 视口）切为高亮
  await act(async () => {
    entries.forEach((entry, idx) => {
      host(`autocomplete-file-${entry.item.path}`).props.onLayout({
        nativeEvent: { layout: { x: 0, y: idx * 36 + 4, width: 400, height: 32 } },
      });
    });
  });

  await act(async () => {
    renderer.update(
      <ComposerAutocompleteMenu
        open
        trigger={trigger}
        entries={entries}
        loading={false}
        activeIndex={9}
        scrollSeq={1}
        onHover={vi.fn()}
        onSelect={vi.fn()}
        zh
        theme={theme}
        chrome={chrome as never}
      />,
    );
  });

  expect(scrollTo).toHaveBeenCalledWith({ y: 9 * 36 + 4 + 32 + 4 - 224, animated: false });

  // Web 端跳过 overflowY: visible 的内层容器，精准滚动真正的 ScrollView DOM 容器
  await act(async () => renderer.unmount());
  vi.stubGlobal("__rnMockOS", "web");
  const boundaryNode = { tagName: "DIV" };
  const scrollerNode = {
    scrollTop: 0,
    clientHeight: 224,
    scrollHeight: 500,
    parentElement: boundaryNode,
    ownerDocument: { defaultView: { getComputedStyle: (el: { _overflowY?: string }) => ({ overflowY: el._overflowY ?? "visible" }) } },
    _overflowY: "auto",
    getBoundingClientRect: () => ({ top: 100, bottom: 324, height: 224 }),
  };
  const innerContentNode = {
    scrollTop: 0,
    clientHeight: 500,
    scrollHeight: 502,
    parentElement: scrollerNode,
    ownerDocument: scrollerNode.ownerDocument,
    _overflowY: "visible",
  };
  await act(async () => {
    renderer = TestRenderer.create(
      <ComposerAutocompleteMenu
        open
        trigger={trigger}
        entries={entries}
        loading={false}
        activeIndex={9}
        scrollSeq={1}
        onHover={vi.fn()}
        onSelect={vi.fn()}
        zh
        theme={theme}
        chrome={chrome as never}
      />,
      {
        createNodeMock: (element) => {
          const testID = (element.props as { testID?: string } | undefined)?.testID;
          if (testID === "composer-autocomplete-mention") return boundaryNode;
          if (testID === "autocomplete-file-src/file-9.ts") {
            return {
              parentElement: innerContentNode,
              getBoundingClientRect: () => ({ top: 100 + 328, bottom: 100 + 360, height: 32 }),
            };
          }
          return null;
        },
      },
    );
  });
  expect(scrollerNode.scrollTop).toBe(328 + 32 + 4 - 224);
});
