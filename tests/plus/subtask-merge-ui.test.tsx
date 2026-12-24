import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../test/unit/helpers/quiet-renderer";
import { TaskCardView } from "../../client/tasks/cards/task-card";
import { permissionButtons } from "../../client/tasks/actions";
import { NO_SELECTION, selectionReducer } from "../../client/tasks/board/sidebar-model";
import { CARD_PRESETS } from "../../shared/tasks-settings";
import type { TaskCard, TaskChild, TaskPermission } from "../../client/tasks/model";
import { sampleCards } from "../../client/tasks/sample-cards";

vi.mock("react-native", () => import("../../test/unit/helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn().mockResolvedValue(undefined),
  usePaseo: () => ({}),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const native = await import("../../test/unit/helpers/rn-mock");
  return {
    Icon: () => null,
    Modal: Object.assign(native.Modal, { Content: native.View }),
    ScrollView: native.ScrollView,
    useToast: () => ({ show: vi.fn(), error: vi.fn() }),
    copyText: vi.fn().mockResolvedValue(undefined),
  };
});

const theme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f7f7f8",
    surface2: "#efeff1",
    border: "#e2e2e6",
    foreground: "#1b1b1f",
    foregroundMuted: "#6b6b75",
    accent: "#3b6fe0",
    accentForeground: "#ffffff",
    statusSuccess: "#1f8a5b",
    statusWarning: "#a36a00",
    statusDanger: "#d93636",
  },
};

const fields = { ...CARD_PRESETS.standard.fields, labelLimit: CARD_PRESETS.standard.labelLimit };
const baseCard = sampleCards().find((card) => card.lane === "done")!;
let renderer: TestRenderer.ReactTestRenderer;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__rnMockOS", "web");
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
});

function findByTestID(testID: string) {
  return renderer.root.findAll((node) => typeof node.type === "string" && node.props.testID === testID)[0];
}

function makePermission(overrides?: Partial<TaskPermission>): TaskPermission {
  return {
    requestId: "req-sub-1",
    kind: "tool",
    title: "Run tests",
    summary: "npm run verify:plus",
    actions: [
      { id: "allow", label: "允许", behavior: "allow", variant: "primary" },
      { id: "deny", label: "拒绝", behavior: "deny", variant: "danger" },
    ],
    remaining: 0,
    ...overrides,
  };
}

describe("归并态父卡片与树形子项 UI", () => {
  it("折叠态自动展开待输入与失败子项，并支持直接在父卡片审批、标已读与按直接父 ID 跳转", async () => {
    const permission = makePermission();
    const childWaitingCard: TaskCard = {
      ...baseCard,
      id: "child-wait",
      title: "待审批子代理",
      lane: "needs_input",
      status: "needs_input",
      permission,
      children: [],
    };
    const childFailedCard: TaskCard = {
      ...baseCard,
      id: "child-fail",
      title: "失败子代理",
      lane: "review",
      status: "failed",
      readable: true,
      error: "Typecheck failed",
      children: [],
    };
    const grandProviderCard: TaskCard = {
      ...baseCard,
      id: "grand-prov",
      title: "孙级搜索子代理",
      lane: "review",
      status: "failed",
      readable: true,
      parent: { id: "mid-child", title: "中间子代理", missing: false, archived: false },
      subagent: { subtitle: "Explore", type: "Explore" },
      children: [],
    };

    const parentCard: TaskCard = {
      ...baseCard,
      id: "root",
      title: "主任务",
      lane: "needs_input",
      status: "needs_input",
      bubbledFromChild: true,
      permission: null,
      children: [
        {
          id: "child-wait",
          title: "待审批子代理",
          status: "needs_input",
          lane: "needs_input",
          depth: 0,
          parentId: "root",
          permission,
        },
        {
          id: "child-fail",
          title: "失败子代理",
          status: "failed",
          lane: "review",
          depth: 1,
          parentId: "mid-child",
          error: "Typecheck failed",
        },
        {
          id: "grand-prov",
          title: "孙级搜索子代理",
          kind: "provider",
          status: "failed",
          lane: "review",
          depth: 1,
          parentId: "mid-child",
          subtitle: "Explore",
          subagentType: "Explore",
        },
        {
          id: "child-done",
          title: "正常完成子代理",
          status: "done",
          lane: "done",
          depth: 0,
          parentId: "root",
        },
      ],
    };

    const cardMap = new Map<string, TaskCard>([
      ["agent:child-wait", childWaitingCard],
      ["agent:child-fail", childFailedCard],
      ["provider:mid-child:grand-prov", grandProviderCard],
    ]);
    const resolveChildCard = (child: TaskChild) =>
      cardMap.get(child.kind === "provider" ? `provider:${child.parentId}:${child.id}` : `agent:${child.id}`);

    const onPermission = vi.fn();
    const onRead = vi.fn();
    const onReveal = vi.fn();
    const onOpen = vi.fn();

    await act(async () => {
      renderer = TestRenderer.create(
        <TaskCardView
          card={parentCard}
          fields={fields}
          theme={theme}
          compact={false}
          language="zh"
          subtasksExpanded={false}
          permissionButtons={[]}
          resolveChildCard={resolveChildCard}
          buttonsFor={(card) => (card.permission ? permissionButtons(card.permission, "zh", true) : [])}
          onPermission={onPermission}
          onRead={onRead}
          onReveal={onReveal}
          onOpen={onOpen}
          stopPhase="idle"
          focused={false}
          highlighted={false}
          animated={false}
          now={Date.parse("2026-12-24T10:05:00.000Z")}
        />,
      );
    });

    // 折叠态：自动展开异常子项，不展示正常的已完成子项
    expect(findByTestID("task-card-urgent-subtasks")).toBeDefined();
    expect(findByTestID("urgent-subtask-child-wait")).toBeDefined();
    expect(findByTestID("urgent-subtask-child-fail")).toBeDefined();
    expect(findByTestID("urgent-subtask-child-done")).toBeUndefined();

    // 孙级子项带缩进引导线，顶层子项不带
    expect(findByTestID("urgent-subtask-indent-child-wait")).toBeUndefined();
    expect(findByTestID("urgent-subtask-indent-child-fail")).toBeDefined();

    // 直接在父卡片点击「允许」按钮 -> 精准回调待审批子代理卡片
    const allowBtn = findByTestID("merged-subtask-action-child-wait-allow");
    expect(allowBtn).toBeDefined();
    await act(async () => allowBtn!.props.onPress({ stopPropagation: vi.fn() }));
    expect(onPermission).toHaveBeenCalledTimes(1);
    expect(onPermission.mock.calls[0]![0]).toBe(childWaitingCard);
    expect(onPermission.mock.calls[0]![1].key).toBe("allow");

    // 直接点击失败子项的「标为已读」按钮 -> 精准回调失败子代理卡片
    const readBtn = findByTestID("merged-subtask-read-child-fail");
    expect(readBtn).toBeDefined();
    await act(async () => readBtn!.props.onPress({ stopPropagation: vi.fn() }));
    expect(onRead).toHaveBeenCalledWith(childFailedCard);

    // 点击孙级 Provider 子代理：reveal 用直接父 ID（mid-child）作为 subagentParentId，返回锚点为 root
    await act(async () => findByTestID("urgent-subtask-grand-prov")!.props.onPress());
    expect(onReveal).toHaveBeenCalledWith("grand-prov", "root", undefined, "mid-child");

    // 点击孙级 Provider 子代理的打开父标签按钮 -> 打开直接父节点 mid-child
    await act(async () => findByTestID("urgent-subtask-parent-tab-grand-prov")!.props.onPress());
    expect(onOpen).toHaveBeenCalledWith("mid-child");
  });

  it("展开完整子任务面板后隐藏折叠态自动展开区（避免重复渲染），并保留树形全量与内嵌审批", async () => {
    const permission = makePermission();
    const childWaitingCard: TaskCard = {
      ...baseCard,
      id: "child-wait",
      title: "待审批子代理",
      lane: "needs_input",
      status: "needs_input",
      permission,
      children: [],
    };
    const parentCard: TaskCard = {
      ...baseCard,
      id: "root",
      title: "主任务",
      lane: "needs_input",
      status: "needs_input",
      bubbledFromChild: true,
      children: [
        { id: "child-wait", title: "待审批子代理", status: "needs_input", lane: "needs_input", depth: 0, parentId: "root", permission },
        { id: "child-done", title: "正常完成子代理", status: "done", lane: "done", depth: 0, parentId: "root" },
      ],
    };

    await act(async () => {
      renderer = TestRenderer.create(
        <TaskCardView
          card={parentCard}
          fields={fields}
          theme={theme}
          compact={false}
          language="zh"
          subtasksExpanded
          permissionButtons={[]}
          resolveChildCard={(child) => (child.id === "child-wait" ? childWaitingCard : undefined)}
          buttonsFor={(card) => (card.permission ? permissionButtons(card.permission, "zh", true) : [])}
          onPermission={vi.fn()}
          onReveal={vi.fn()}
          stopPhase="idle"
          focused={false}
          highlighted={false}
          animated={false}
          now={Date.parse("2026-12-24T10:05:00.000Z")}
        />,
      );
    });

    expect(findByTestID("task-card-urgent-subtasks")).toBeUndefined();
    expect(findByTestID("subtask-child-wait")).toBeDefined();
    expect(findByTestID("subtask-child-done")).toBeDefined();
    expect(findByTestID("merged-subtask-permission-child-wait")).toBeDefined();
  });

  it("侧边栏 selectionReducer 的 jump 支持 Provider 子代理身份并在 back 时完整恢复", () => {
    const s1 = selectionReducer(NO_SELECTION, { type: "click", id: "root", host: null, subagentParentId: null });
    const s2 = selectionReducer(s1, { type: "jump", id: "grand-prov", subagentParentId: "mid-child" });
    expect(s2.id).toBe("grand-prov");
    expect(s2.subagentParentId).toBe("mid-child");
    expect(s2.back).toEqual([{ id: "root", tab: "messages", subagentParentId: null }]);

    const s3 = selectionReducer(s2, { type: "back" });
    expect(s3.id).toBe("root");
    expect(s3.subagentParentId).toBeNull();
    expect(s3.back).toEqual([]);
  });
});
