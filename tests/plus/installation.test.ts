import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { pluginDataDir } from "../../server/plugin-data";
import { createUpdateCheck } from "../../server/update-check";
import { hasUpdate, updateCheckRpc } from "../../shared/update-check";

const root = process.cwd();
const json = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const plusId = "better-paseo-plus";

it("Plus 使用独立的插件 ID 和存储，社区基准与包版本一致", () => {
  vi.stubEnv("PASEO_HOME", root);
  expect(json("paseo-plugin.json").id).toBe(plusId);
  expect(pluginDataDir()).toBe(join(root, "plugin-data", plusId));
  const { version, build } = json("package.json");
  expect(json("server/plus-base.json")).toMatchObject({ version, build, hash: expect.stringMatching(/^[a-f0-9]{40}$/) });
});

it.each([false, true])("按 Plus 的社区基准判定更新，而不是其他同机安装（有更新：%s）", async (newer) => {
  const base = json("server/plus-base.json");
  const latest = newer ? { ...base, hash: "a".repeat(40), build: base.build + 1 } : base;
  // 原版已升级，而本地 Plus 包可能仍基于旧提交；不从真实守护进程或市场读取任何信息。
  const remote = "https://github.com/RoundRedDot/better-paseo.git";
  const listPlugins = async () => [
    { id: "better-paseo", installation: { identity: { kind: "git", remote }, currentRevision: latest.hash } },
    { id: plusId, installation: { identity: { kind: "directory", path: root } } },
  ];
  const close = vi.fn(async () => {});
  const check = createUpdateCheck({
    connect: async () => ({ listPlugins, close }) as never,
    fetchVersion: async (input) => {
      const url = String(input);
      if (url.includes("plugins.paseo.sh")) return Response.json({
        id: "roundreddot/better-paseo", artifact: { kind: "git", remote, commit: latest.hash },
      });
      if (url.endsWith("versions.json")) return Response.json({ releases: [latest] });
      return new Response(null, { status: 404 });
    },
  });
  check("check");
  await vi.waitFor(() => expect(check("status").state).toBe("done"));
  const result = updateCheckRpc.output.parse(check("status"));
  expect(result).toMatchObject({
    source: "plus", current: base.hash, latest: latest.hash, matches: !newer,
    versions: { current: base.version, currentBuild: base.build, latestBuild: latest.build },
  });
  expect(hasUpdate(result)).toBe(newer);
  expect(close).toHaveBeenCalledOnce();
});
