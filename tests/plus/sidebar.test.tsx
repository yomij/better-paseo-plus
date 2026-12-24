import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../test/unit/helpers/quiet-renderer";
import { SidebarFilePanel } from "../../client/details/file-preview";
import { NewTaskDialog } from "../../client/tasks/board/new-task";
import type { BoardController } from "../../client/tasks/board/use-board";
import { chatTarget, DetailChat } from "../../client/tasks/cards/detail-chat";
import { taskTokens } from "../../client/tasks/cards/tokens";
import { sampleCards } from "../../client/tasks/sample-cards";

vi.mock("react-native", () => import("../../test/unit/helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const native = await import("../../test/unit/helpers/rn-mock");
  return {
    AgentChat: (props: Record<string, unknown>) => React.createElement("AgentChat", props),
    Modal: Object.assign(native.Modal, { Content: native.View }),
    ScrollView: native.ScrollView, TextInput: native.TextInput, Icon: () => null,
  };
});
// 表单字段的样式/菜单不是测试对象；保留真实对话框、异步加载和提交逻辑。
vi.mock("../../client/model-settings-controls", () => ({ ModelSettingsControls: () => null }));
vi.mock("../../client/settings-choice-menu", () => ({ ChoiceMenuSelect: () => null }));
vi.mock("../../client/settings-controls", () => ({
  PlainButton: () => null, SettingRow: ({ control }: { control: React.ReactNode }) => control,
}));

const theme = { colors: {
  surface0: "#ffffff", surface1: "#f7f7f8", surface2: "#efeff1", border: "#e2e2e6",
  foreground: "#1b1b1f", foregroundMuted: "#6b6b75", accent: "#3b6fe0", accentForeground: "#ffffff",
  statusSuccess: "#1f8a5b", statusWarning: "#a36a00", statusDanger: "#d93636",
} };
let renderer: TestRenderer.ReactTestRenderer;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__rnMockOS", "web");
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
});

function host(testID: string) {
  return renderer.root.find((n) => typeof n.type === "string" && n.props.testID === testID);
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

it("新建对话只选本机工作区，重试复用请求键且不发送消息", async () => {
  const create = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue({ id: "new" });
  const ref = vi.fn((id: string) => ({ id, agents: { create } }));
  const board = {
    hostId: "local", hosts: { options: [] }, language: "zh",
    params: { workspaceIds: ["remote-ws"], providers: [] },
    tasks: { workspaces: [
      { id: "local-ws", projectId: "project", projectName: "Demo", name: "Local" },
      { id: "remote-ws", projectId: "project", projectName: "Demo", name: "Remote", foreign: true },
    ] },
    paseo: {
      projects: { list: async () => ({ projects: [] }) },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "sample", enabled: true, status: "ready" }] }),
        listModels: async () => ({ models: [{ id: "default" }] }),
        listModes: async () => ({ modes: [] }),
      },
      workspaces: { ref },
    },
  } as unknown as BoardController;
  const onCreated = vi.fn();
  await act(async () => {
    renderer = TestRenderer.create(<NewTaskDialog board={board} theme={theme} onClose={vi.fn()} onCreated={onCreated} />);
  });
  const submit = () => host("new-task-submit").props;
  expect(submit().disabled).toBe(false);
  await act(async () => submit().onPress());
  expect(onCreated).not.toHaveBeenCalled();
  await act(async () => submit().onPress());
  expect(ref.mock.calls).toEqual([["local-ws"], ["local-ws"]]);
  const request = create.mock.calls[0]![0];
  expect(request).toEqual({ config: { provider: "sample/default" }, idempotencyKey: expect.any(String) });
  expect(create.mock.calls[1]![0]).toEqual(request);
  expect(onCreated).toHaveBeenCalledExactlyOnceWith("new");
});
