import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const composerFileItemSchema = z.object({
  path: z.string(),
  kind: z.enum(["file", "dir"]),
});
export type ComposerFileItem = z.output<typeof composerFileItemSchema>;

/** 悬浮输入框输入 `@` 时，按本机工作区/项目目录搜索可引用的相对路径。 */
export const plusComposerFilesRpc = defineRpc({
  name: "plus.composer.files",
  input: z.object({
    workspaceId: z.string().min(1).max(256).optional(),
    projectId: z.string().min(1).max(256).optional(),
    cwd: z.string().min(1).max(1024).optional(),
    query: z.string().max(256),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  output: z.object({
    files: z.array(composerFileItemSchema),
  }),
});

export const composerCommandItemSchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string(),
  kind: z.enum(["command", "skill"]),
});
export type ComposerCommandItem = z.output<typeof composerCommandItemSchema>;

/** 悬浮输入框输入 `/` 时，拉取当前 Agent/工作区可用的 slash 命令与技能列表。 */
export const plusComposerCommandsRpc = defineRpc({
  name: "plus.composer.commands",
  input: z.object({
    agentId: z.string().min(1).max(256).optional(),
    workspaceId: z.string().min(1).max(256).optional(),
    projectId: z.string().min(1).max(256).optional(),
    cwd: z.string().min(1).max(1024).optional(),
    provider: z.string().min(1).max(128),
    model: z.string().max(256).optional(),
    modeId: z.string().max(256).optional(),
    thinkingOptionId: z.string().max(256).optional(),
  }),
  output: z.object({
    commands: z.array(composerCommandItemSchema),
  }),
});
