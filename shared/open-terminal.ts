import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const openTerminalRpc = defineRpc({
  name: "settings.open-terminal",
  input: z.object({
    source: z.enum(["registry", "git", "plus"]),
    latest: z.string().regex(/^[a-f0-9]{40}$/),
  }),
  output: z.object({ status: z.enum(["opened", "unsupported", "failed"]) }),
});

// Official `paseo plugin update <id>` proposes the current default HEAD and asks
// before applying. `--ref` only selects Git content at install time.
export function updateCommand(): string {
  return "paseo plugin update better-paseo-plus";
}

// 命令只使用宿主返回的安装目录和已核对的市场提交，不能由 RPC 调用方指定路径。
export function plusCommand(directory: string, latest?: string): string {
  if (/[\r\n\0]/.test(directory) || (latest !== undefined && !/^[a-f0-9]{40}$/.test(latest))) throw new Error("Invalid update target");
  const script = `${directory}/scripts/plus-maintenance.mjs`.replaceAll("'", "'\\''");
  return `node '${script}' ${latest ? `upgrade ${latest}` : "rollback"}`;
}
