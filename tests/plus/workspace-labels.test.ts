import { describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  WORKSPACE_LABEL_COLOR_HEX,
  normalizeWorkspaceLabelName,
  plusWorkspaceLabelDeleteRpc,
  plusWorkspaceLabelInspectDeleteRpc,
  plusWorkspaceLabelSetRpc,
  plusWorkspaceLabelUpdateRpc,
  workspaceLabelColorFromHex,
  workspaceLabelHex,
  workspaceLabelKey,
} from "../../shared/plus/workspace-labels-rpc";
import {
  assignedLabelKeySet,
  buildLabelCatalog,
  creatableLabelName,
  diffWorkspaceLabelAssignments,
  filterLabelCatalog,
  makePendingLabel,
  pickDefaultNewLabelColor,
  shouldDismissPopoverOnFocus,
  shouldDismissPopoverOnPointer,
  validateRenamedLabel,
} from "../../client/plus/workspace-labels-logic";
import { registerWorkspaceLabelsServer, type WorkspaceLabelDaemon } from "../../server/plus/workspace-labels";

type RegisteredHandler = (input: unknown, ctx: unknown) => Promise<unknown>;

function createFakeServer() {
  const handlers = new Map<string, RegisteredHandler>();
  const server = {
    handle(rpc: { name: string }, handler: RegisteredHandler) {
      handlers.set(rpc.name, handler);
    },
  } as unknown as PluginServerContext;
  return {
    server,
    call<TInput, TOutput>(rpc: { name: string; input: { parse(v: unknown): TInput } }, rawInput: unknown): Promise<TOutput> {
      const handler = handlers.get(rpc.name);
      if (!handler) throw new Error(`Missing handler for ${rpc.name}`);
      const parsed = rpc.input.parse(rawInput);
      return handler(parsed, {}) as Promise<TOutput>;
    },
  };
}

describe("workspace-labels shared & client logic", () => {
  it("归一化标签名称并完成颜色名与 hex 的双向解析", () => {
    expect(normalizeWorkspaceLabelName("  Need   Review  ")).toBe("Need Review");
    expect(workspaceLabelKey("  Need   Review  ")).toBe("need review");
    expect(workspaceLabelHex("emerald")).toBe(WORKSPACE_LABEL_COLOR_HEX.emerald);
    expect(workspaceLabelHex("#123456")).toBe("#123456");
    expect(workspaceLabelColorFromHex(WORKSPACE_LABEL_COLOR_HEX.sky)).toBe("sky");
    expect(workspaceLabelColorFromHex("orange")).toBe("orange");
    expect(workspaceLabelColorFromHex("unknown")).toBe("violet");
  });

  it("合并目录时 daemon 定义优先，过滤时已贴标签排在前面", () => {
    const catalog = buildLabelCatalog({
      daemonLabels: [
        { name: "Bug", color: "red" },
        { name: "Feature", color: "emerald" },
      ],
      boardLabels: [
        { name: "bug", color: "#000000" },
        { name: "Docs", color: WORKSPACE_LABEL_COLOR_HEX.sky },
      ],
      assignedNames: ["Docs", "Adhoc"],
    });
    expect(catalog.map((item) => [item.name, item.color])).toEqual([
      ["Adhoc", "violet"],
      ["Bug", "red"],
      ["Docs", "sky"],
      ["Feature", "emerald"],
    ]);

    const assigned = assignedLabelKeySet(["feature", "docs"]);
    const ordered = filterLabelCatalog(catalog, "", assigned);
    expect(ordered.map((item) => item.name)).toEqual(["Docs", "Feature", "Adhoc", "Bug"]);
    expect(filterLabelCatalog(catalog, "fe", assigned).map((item) => item.name)).toEqual(["Feature"]);
  });

  it("校验新建与重命名标签，拒绝空白、超长与重名（大小写不敏感）", () => {
    const catalog = buildLabelCatalog({
      daemonLabels: [
        { name: "Bug", color: "red" },
        { name: "Release", color: "blue" },
      ],
    });
    expect(creatableLabelName("  bug ", catalog)).toBeNull();
    expect(creatableLabelName("   ", catalog)).toBeNull();
    expect(creatableLabelName("  Hot  Fix  ", catalog)).toBe("Hot Fix");

    expect(validateRenamedLabel("Bug", "   ", catalog)).toEqual({ ok: false, reason: "empty" });
    expect(validateRenamedLabel("Bug", "release", catalog)).toEqual({ ok: false, reason: "duplicate" });
    expect(validateRenamedLabel("Bug", "BUG", catalog)).toEqual({ ok: true, normalized: "BUG" });
    expect(validateRenamedLabel("Bug", "Critical Bug", catalog)).toEqual({ ok: true, normalized: "Critical Bug" });
  });

  it("计算 Quick Composer 的标签变更 diff 并为新标签挑选较少使用的颜色", () => {
    const ops = diffWorkspaceLabelAssignments(
      ["Bug", "Docs"],
      [makePendingLabel("docs", "sky"), makePendingLabel("Urgent", "red")],
    );
    expect(ops).toEqual([
      { name: "Urgent", color: "red", assigned: true },
      { name: "Bug", assigned: false },
    ]);

    const catalog = buildLabelCatalog({
      daemonLabels: [{ name: "One", color: "violet" }],
    });
    expect(pickDefaultNewLabelColor(catalog)).toBe("sky");
  });
});

describe("workspace-labels server RPCs", () => {
  it("贴上已有标签时复用 daemon 颜色，新建标签时使用请求颜色，并总是关闭 daemon 连接", async () => {
    const close = vi.fn(async () => {});
    const setWorkspaceLabel = vi.fn(async ({ label, assigned }: { workspaceId: string; label: { name: string; color: string }; assigned: boolean }) => ({
      label,
      workspaceLabels: assigned ? [label.name] : [],
    }));
    const daemon: WorkspaceLabelDaemon = {
      listWorkspaceLabels: vi.fn(async () => ({ labels: [{ name: "Backend", color: "emerald" }] })),
      setWorkspaceLabel,
      close,
    };

    const fake = createFakeServer();
    registerWorkspaceLabelsServer(fake.server, async () => daemon);

    const existingResult = await fake.call<unknown, { ok: boolean; label: { name: string; color: string }; workspaceLabels: string[] }>(
      plusWorkspaceLabelSetRpc,
      { workspaceId: "ws-1", name: "  backend ", color: "red", assigned: true },
    );
    expect(existingResult).toEqual({
      ok: true,
      label: { name: "Backend", color: "emerald" },
      workspaceLabels: ["Backend"],
      error: null,
    });
    expect(setWorkspaceLabel).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      label: { name: "Backend", color: "emerald" },
      assigned: true,
    });

    const createdResult = await fake.call<unknown, { ok: boolean; label: { name: string; color: string }; workspaceLabels: string[] }>(
      plusWorkspaceLabelSetRpc,
      { workspaceId: "ws-1", name: "  QA  Pass ", color: "pink", assigned: true },
    );
    expect(createdResult).toEqual({
      ok: true,
      label: { name: "QA Pass", color: "pink" },
      workspaceLabels: ["QA Pass"],
      error: null,
    });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("支持标签重命名、改色、删除前影响预检与删除", async () => {
    const close = vi.fn(async () => {});
    const updateWorkspaceLabel = vi.fn(async () => ({
      label: { name: "Priority", color: "orange" },
      affectedWorkspaceCount: 3,
    }));
    const inspectWorkspaceLabelDelete = vi.fn(async () => ({ affectedWorkspaceCount: 2 }));
    const deleteWorkspaceLabel = vi.fn(async () => ({ affectedWorkspaceCount: 2 }));
    const daemon: WorkspaceLabelDaemon = {
      updateWorkspaceLabel,
      inspectWorkspaceLabelDelete,
      deleteWorkspaceLabel,
      close,
    };

    const fake = createFakeServer();
    registerWorkspaceLabelsServer(fake.server, async () => daemon);

    const updated = await fake.call(plusWorkspaceLabelUpdateRpc, { name: "Bug", newName: "Priority", color: "orange" });
    expect(updated).toEqual({
      ok: true,
      label: { name: "Priority", color: "orange" },
      affectedWorkspaceCount: 3,
      error: null,
    });

    const inspected = await fake.call(plusWorkspaceLabelInspectDeleteRpc, { name: "Priority" });
    expect(inspected).toEqual({ ok: true, affectedWorkspaceCount: 2, error: null });

    const deleted = await fake.call(plusWorkspaceLabelDeleteRpc, { name: "Priority" });
    expect(deleted).toEqual({ ok: true, affectedWorkspaceCount: 2, error: null });
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("旧版 daemon 缺少标签写接口或连不上 daemon 时返回可读错误", async () => {
    const close = vi.fn(async () => {});
    const fakeOld = createFakeServer();
    registerWorkspaceLabelsServer(fakeOld.server, async () => ({ close }));
    const oldRes = await fakeOld.call<{ workspaceId: string; name: string; assigned: boolean }, { ok: boolean; error: string }>(
      plusWorkspaceLabelSetRpc,
      { workspaceId: "ws-1", name: "Bug", assigned: true },
    );
    expect(oldRes.ok).toBe(false);
    expect(oldRes.error).toContain("workspace labels");
    expect(close).toHaveBeenCalledTimes(1);

    const fakeDown = createFakeServer();
    registerWorkspaceLabelsServer(fakeDown.server, async () => null);
    const downRes = await fakeDown.call<{ name: string }, { ok: boolean; error: string }>(
      plusWorkspaceLabelDeleteRpc,
      { name: "Bug" },
    );
    expect(downRes.ok).toBe(false);
    expect(downRes.error).toContain("Paseo daemon");
  });

  it("下拉弹层在点击外部或焦点移出时自动关闭，点击内部或遮罩层时不误触发", () => {
    const inside = { id: "inside" };
    const promptInput = { id: "prompt", closest: () => null };
    const backdrop = { id: "backdrop", closest: (sel: string) => (sel.includes("new-conversation-backdrop") ? {} : null) };
    const anchor = { contains: (node: unknown) => node === inside };

    expect(shouldDismissPopoverOnPointer(anchor, inside)).toBe(false);
    expect(shouldDismissPopoverOnPointer(anchor, backdrop)).toBe(false);
    expect(shouldDismissPopoverOnPointer(anchor, promptInput)).toBe(true);

    expect(shouldDismissPopoverOnFocus(anchor, inside)).toBe(false);
    expect(shouldDismissPopoverOnFocus(anchor, promptInput)).toBe(true);
  });
});
