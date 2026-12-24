import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Paseo daemon 原生工作区标签支持的 10 种颜色标识。
 * 顺序与 Paseo 协议枚举及看板颜色表保持一致。
 */
export const WORKSPACE_LABEL_COLORS = [
  "violet",
  "sky",
  "emerald",
  "orange",
  "pink",
  "indigo",
  "teal",
  "red",
  "amber",
  "blue",
] as const;

export type WorkspaceLabelColor = (typeof WORKSPACE_LABEL_COLORS)[number];

/** 与 Paseo 标签点绘制一致的色值映射（浅色/深色主题共用）。 */
export const WORKSPACE_LABEL_COLOR_HEX: Readonly<Record<WorkspaceLabelColor, string>> = {
  violet: "#a392d5",
  sky: "#6aa6ce",
  emerald: "#6cae96",
  orange: "#cc8f64",
  pink: "#d87da3",
  indigo: "#9299d5",
  teal: "#6cacab",
  red: "#d88381",
  amber: "#b29d64",
  blue: "#7ba1d5",
};

export const WORKSPACE_LABEL_MAX_LENGTH = 64;

export const workspaceLabelColorSchema = z.enum(WORKSPACE_LABEL_COLORS);

export const workspaceLabelDefinitionSchema = z.object({
  name: z.string(),
  color: workspaceLabelColorSchema,
});

export type WorkspaceLabelDefinition = z.output<typeof workspaceLabelDefinitionSchema>;

/** 归一化标签名：折叠连续空白并去掉首尾空格，与 Paseo daemon 规则一致。 */
export function normalizeWorkspaceLabelName(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

/** 大小写与多余空白不敏感的标签唯一键，用于去重与匹配。 */
export function workspaceLabelKey(name: string): string {
  return normalizeWorkspaceLabelName(name).toLowerCase();
}

/** 将颜色名或十六进制色值转为可直接绘制的 hex 色值。 */
export function workspaceLabelHex(color: string | null | undefined): string | null {
  if (!color) return null;
  if (color.startsWith("#")) return color;
  return (WORKSPACE_LABEL_COLOR_HEX as Record<string, string | undefined>)[color] ?? null;
}

/** 根据色值反查 Paseo 颜色名，无法识别时回退为默认 violet。 */
export function workspaceLabelColorFromHex(color: string | null | undefined): WorkspaceLabelColor {
  if (!color) return "violet";
  if ((WORKSPACE_LABEL_COLORS as readonly string[]).includes(color)) {
    return color as WorkspaceLabelColor;
  }
  const lowered = color.toLowerCase();
  for (const name of WORKSPACE_LABEL_COLORS) {
    if (WORKSPACE_LABEL_COLOR_HEX[name].toLowerCase() === lowered) return name;
  }
  return "violet";
}

const labelNameInput = z
  .string()
  .transform(normalizeWorkspaceLabelName)
  .refine((value) => value.length > 0 && value.length <= WORKSPACE_LABEL_MAX_LENGTH, {
    message: "Invalid label name",
  });

const workspaceIdInput = z
  .string()
  .trim()
  .min(1)
  .max(256);

/**
 * 为工作区贴上或移除一个原生标签。
 * 若该标签在 daemon 尚不存在，会在本次调用中按指定颜色（默认 violet）自动创建。
 */
export const plusWorkspaceLabelSetRpc = defineRpc({
  name: "plus.workspace-labels.set",
  input: z.object({
    workspaceId: workspaceIdInput,
    name: labelNameInput,
    color: workspaceLabelColorSchema.optional(),
    assigned: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    label: workspaceLabelDefinitionSchema.nullable(),
    workspaceLabels: z.array(z.string()),
    error: z.string().nullable(),
  }),
});

/** 更新已有标签的名称或颜色（全局同步到所有使用该标签的工作区）。 */
export const plusWorkspaceLabelUpdateRpc = defineRpc({
  name: "plus.workspace-labels.update",
  input: z.object({
    name: labelNameInput,
    newName: labelNameInput.optional(),
    color: workspaceLabelColorSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    label: workspaceLabelDefinitionSchema.nullable(),
    affectedWorkspaceCount: z.number(),
    error: z.string().nullable(),
  }),
});

/** 预检删除某个标签会影响多少个工作区，用于删除前二次确认。 */
export const plusWorkspaceLabelInspectDeleteRpc = defineRpc({
  name: "plus.workspace-labels.inspect-delete",
  input: z.object({
    name: labelNameInput,
  }),
  output: z.object({
    ok: z.boolean(),
    affectedWorkspaceCount: z.number(),
    error: z.string().nullable(),
  }),
});

/** 从 daemon 标签库删除指定标签（同时从受影响的工作区移除）。 */
export const plusWorkspaceLabelDeleteRpc = defineRpc({
  name: "plus.workspace-labels.delete",
  input: z.object({
    name: labelNameInput,
  }),
  output: z.object({
    ok: z.boolean(),
    affectedWorkspaceCount: z.number(),
    error: z.string().nullable(),
  }),
});
