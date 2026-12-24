import type { PluginServerContext } from "@getpaseo/plugin/server";
import { connectHostDaemon } from "../tasks/provider-subagents";
import {
  WORKSPACE_LABEL_COLORS,
  normalizeWorkspaceLabelName,
  plusWorkspaceLabelDeleteRpc,
  plusWorkspaceLabelInspectDeleteRpc,
  plusWorkspaceLabelSetRpc,
  plusWorkspaceLabelUpdateRpc,
  workspaceLabelKey,
  type WorkspaceLabelColor,
  type WorkspaceLabelDefinition,
} from "../../shared/plus/workspace-labels-rpc";

const DAEMON_LABEL_TIMEOUT_MS = 10_000;
const DEFAULT_NEW_LABEL_COLOR: WorkspaceLabelColor = "violet";

export interface WorkspaceLabelDaemon {
  listWorkspaceLabels?(): Promise<{ labels: Array<{ name: string; color: string }> }>;
  setWorkspaceLabel?(options: {
    workspaceId: string;
    label: { name: string; color: WorkspaceLabelColor };
    assigned: boolean;
  }): Promise<{
    label: { name: string; color: string };
    workspaceLabels: string[];
  }>;
  updateWorkspaceLabel?(options: {
    name: string;
    newName?: string;
    color?: WorkspaceLabelColor;
  }): Promise<{
    label: { name: string; color: string };
    affectedWorkspaceCount: number;
  }>;
  inspectWorkspaceLabelDelete?(options: {
    name: string;
  }): Promise<{ affectedWorkspaceCount: number }>;
  deleteWorkspaceLabel?(options: {
    name: string;
  }): Promise<{ affectedWorkspaceCount: number }>;
  close(): Promise<void>;
}

export type WorkspaceLabelDaemonConnector = () => Promise<WorkspaceLabelDaemon | null>;

function defaultConnectDaemon(): Promise<WorkspaceLabelDaemon | null> {
  return connectHostDaemon("cid_better_paseo_workspace_labels") as Promise<WorkspaceLabelDaemon | null>;
}

function asValidColor(color: string | undefined, fallback: WorkspaceLabelColor = DEFAULT_NEW_LABEL_COLOR): WorkspaceLabelColor {
  if (color && (WORKSPACE_LABEL_COLORS as readonly string[]).includes(color)) {
    return color as WorkspaceLabelColor;
  }
  return fallback;
}

function toDefinition(label: { name: string; color: string } | undefined | null): WorkspaceLabelDefinition | null {
  if (!label || typeof label.name !== "string") return null;
  const name = normalizeWorkspaceLabelName(label.name);
  if (!name) return null;
  return { name, color: asValidColor(label.color) };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error.");
}

async function withTimeout<T>(task: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out.`)), DAEMON_LABEL_TIMEOUT_MS);
    });
    return await Promise.race([task, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function withDaemon<T>(
  connect: WorkspaceLabelDaemonConnector,
  fallback: (error: string) => T,
  run: (daemon: WorkspaceLabelDaemon) => Promise<T>,
): Promise<T> {
  let daemon: WorkspaceLabelDaemon | null = null;
  try {
    daemon = await connect();
  } catch (error) {
    return fallback(errorMessage(error));
  }
  if (!daemon) return fallback("Could not reach the Paseo daemon.");
  try {
    return await run(daemon);
  } catch (error) {
    return fallback(errorMessage(error));
  } finally {
    await daemon.close().catch(() => {});
  }
}

/**
 * 注册 Plus 原生工作区标签读写 RPC。
 * 通过宿主机 daemon 的 `workspace.label.*` 协议直接读写，保证与 Paseo 侧边栏及其他客户端双向实时同步。
 */
export function registerWorkspaceLabelsServer(
  server: PluginServerContext,
  connect: WorkspaceLabelDaemonConnector = defaultConnectDaemon,
): void {
  server.handle(plusWorkspaceLabelSetRpc, async ({ workspaceId, name, color, assigned }) =>
    withDaemon(
      connect,
      (error) => ({ ok: false, label: null, workspaceLabels: [], error }),
      async (daemon) => {
        if (typeof daemon.setWorkspaceLabel !== "function") {
          return { ok: false, label: null, workspaceLabels: [], error: "Update the Paseo host to manage workspace labels." };
        }
        // 优先匹配 daemon 中已存在的标签定义（大小写不敏感），避免覆盖已有标签的颜色或大小写拼写。
        let resolvedName = name;
        let resolvedColor: WorkspaceLabelColor = color ?? DEFAULT_NEW_LABEL_COLOR;
        if (typeof daemon.listWorkspaceLabels === "function") {
          try {
            const catalog = await withTimeout(daemon.listWorkspaceLabels(), "listWorkspaceLabels");
            const targetKey = workspaceLabelKey(name);
            const existing = catalog.labels.find((item) => workspaceLabelKey(item.name) === targetKey);
            if (existing) {
              resolvedName = existing.name;
              resolvedColor = asValidColor(existing.color, resolvedColor);
            }
          } catch {
            // 读取目录失败不阻塞设置，继续使用请求传入的名称和颜色。
          }
        }
        const result = await withTimeout(
          daemon.setWorkspaceLabel({
            workspaceId,
            label: { name: resolvedName, color: resolvedColor },
            assigned,
          }),
          "setWorkspaceLabel",
        );
        return {
          ok: true,
          label: toDefinition(result.label) ?? { name: resolvedName, color: resolvedColor },
          workspaceLabels: Array.isArray(result.workspaceLabels) ? result.workspaceLabels : [],
          error: null,
        };
      },
    ),
  );

  server.handle(plusWorkspaceLabelUpdateRpc, async ({ name, newName, color }) =>
    withDaemon(
      connect,
      (error) => ({ ok: false, label: null, affectedWorkspaceCount: 0, error }),
      async (daemon) => {
        if (typeof daemon.updateWorkspaceLabel !== "function") {
          return { ok: false, label: null, affectedWorkspaceCount: 0, error: "Update the Paseo host to edit workspace labels." };
        }
        if (newName === undefined && color === undefined) {
          return { ok: false, label: null, affectedWorkspaceCount: 0, error: "Nothing to update." };
        }
        const result = await withTimeout(
          daemon.updateWorkspaceLabel({
            name,
            ...(newName !== undefined ? { newName } : {}),
            ...(color !== undefined ? { color } : {}),
          }),
          "updateWorkspaceLabel",
        );
        return {
          ok: true,
          label: toDefinition(result.label),
          affectedWorkspaceCount: typeof result.affectedWorkspaceCount === "number" ? result.affectedWorkspaceCount : 0,
          error: null,
        };
      },
    ),
  );

  server.handle(plusWorkspaceLabelInspectDeleteRpc, async ({ name }) =>
    withDaemon(
      connect,
      (error) => ({ ok: false, affectedWorkspaceCount: 0, error }),
      async (daemon) => {
        if (typeof daemon.inspectWorkspaceLabelDelete !== "function") {
          return { ok: false, affectedWorkspaceCount: 0, error: "Update the Paseo host to delete workspace labels." };
        }
        const result = await withTimeout(daemon.inspectWorkspaceLabelDelete({ name }), "inspectWorkspaceLabelDelete");
        return {
          ok: true,
          affectedWorkspaceCount: typeof result.affectedWorkspaceCount === "number" ? result.affectedWorkspaceCount : 0,
          error: null,
        };
      },
    ),
  );

  server.handle(plusWorkspaceLabelDeleteRpc, async ({ name }) =>
    withDaemon(
      connect,
      (error) => ({ ok: false, affectedWorkspaceCount: 0, error }),
      async (daemon) => {
        if (typeof daemon.deleteWorkspaceLabel !== "function") {
          return { ok: false, affectedWorkspaceCount: 0, error: "Update the Paseo host to delete workspace labels." };
        }
        const result = await withTimeout(daemon.deleteWorkspaceLabel({ name }), "deleteWorkspaceLabel");
        return {
          ok: true,
          affectedWorkspaceCount: typeof result.affectedWorkspaceCount === "number" ? result.affectedWorkspaceCount : 0,
          error: null,
        };
      },
    ),
  );
}
