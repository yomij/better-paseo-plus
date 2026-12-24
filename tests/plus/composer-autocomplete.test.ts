import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyComposerCompletion,
  computeNearestScrollOffset,
  detectComposerTrigger,
  filterComposerCommands,
  splitRelativePath,
} from "../../client/plus/composer-autocomplete";
import {
  indexDirectoryFiles,
  parseFrontmatterMeta,
  rankFileMatches,
} from "../../server/plus/composer-autocomplete";

describe("composer-autocomplete client helpers", () => {
  it("准确识别 @ 文件引用与 / 命令触发词，排除邮箱与普通路径", () => {
    expect(detectComposerTrigger("@", 1)).toEqual({ kind: "mention", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("帮我看下 @src/app", 13)).toEqual({
      kind: "mention",
      start: 5,
      end: 13,
      query: "src/app",
    });
    expect(detectComposerTrigger("对照（@foo", 7)).toEqual({
      kind: "mention",
      start: 3,
      end: 7,
      query: "foo",
    });
    expect(detectComposerTrigger("name@example.com", 16)).toBeNull();
    expect(detectComposerTrigger("a@b", 3)).toBeNull();

    expect(detectComposerTrigger("/", 1)).toEqual({ kind: "slash", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("请运行 /rev", 8)).toEqual({
      kind: "slash",
      start: 4,
      end: 8,
      query: "rev",
    });
    expect(detectComposerTrigger("src/index.ts", 12)).toBeNull();
    expect(detectComposerTrigger("https://example.com/a", 21)).toBeNull();
  });

  it("补全插入时自动处理尾随空格并返回准确光标位置", () => {
    const trigger = detectComposerTrigger("检查 @pick", 8)!;
    expect(applyComposerCompletion("检查 @pick", trigger, "client/picker.tsx")).toEqual({
      text: "检查 @client/picker.tsx ",
      cursor: 22,
    });

    const middle = detectComposerTrigger("检查 @pick 的逻辑", 8)!;
    expect(applyComposerCompletion("检查 @pick 的逻辑", middle, "client/picker.tsx")).toEqual({
      text: "检查 @client/picker.tsx 的逻辑",
      cursor: 21,
    });

    const slash = detectComposerTrigger("/pl", 3)!;
    expect(applyComposerCompletion("/pl", slash, "plan")).toEqual({
      text: "/plan ",
      cursor: 6,
    });
  });

  it("按精准匹配 > 前缀 > 包含 > 描述 > 模糊顺序过滤命令并拆分相对路径", () => {
    const items = [
      { name: "deploy-plan", description: "部署前计划", argumentHint: "", kind: "skill" as const },
      { name: "plan", description: "规划步骤", argumentHint: "", kind: "command" as const },
      { name: "planner", description: "规划器", argumentHint: "", kind: "skill" as const },
      { name: "audit", description: "run plan check", argumentHint: "", kind: "command" as const },
    ];
    expect(filterComposerCommands(items, "plan").map((item) => item.name)).toEqual([
      "plan",
      "planner",
      "deploy-plan",
      "audit",
    ]);

    expect(splitRelativePath("README.md")).toEqual({ name: "README.md", dir: "" });
    expect(splitRelativePath("client/plus/picker.tsx")).toEqual({
      name: "picker.tsx",
      dir: "client/plus/",
    });
  });

  it("按最近距离计算高亮项滚动偏移，已在视口内时不抖动", () => {
    // 视口 0..224，第 3 项 (y=80, h=32) 已完整可见
    expect(computeNearestScrollOffset(0, 224, 80, 32, 4)).toBeNull();
    // 向下切到超出底部的项 (y=240, h=32) -> 滚到让底部留 4px 边距
    expect(computeNearestScrollOffset(0, 224, 240, 32, 4)).toBe(52);
    // 向上切到超出顶部的项 (y=20, h=32) -> 滚回顶部留 4px 边距
    expect(computeNearestScrollOffset(120, 224, 20, 32, 4)).toBe(16);
    // 循环回到第一项 (y=4, h=32) -> 回到 0
    expect(computeNearestScrollOffset(200, 224, 4, 32, 4)).toBe(0);
  });
});

describe("composer-autocomplete server helpers", () => {
  it("按文件名匹配度与路径深度排序文件候选", () => {
    const files = [
      { path: "a/b/c/picker.tsx", kind: "file" as const },
      { path: "picker.tsx", kind: "file" as const },
      { path: "picker", kind: "dir" as const },
      { path: "client/new-conversation-picker.tsx", kind: "file" as const },
      { path: "README.md", kind: "file" as const },
    ];

    expect(rankFileMatches(files, "").map((item) => item.path).slice(0, 3)).toEqual([
      "picker.tsx",
      "README.md",
      "picker",
    ]);
    expect(rankFileMatches(files, "picker.tsx").map((item) => item.path).slice(0, 2)).toEqual([
      "picker.tsx",
      "a/b/c/picker.tsx",
    ]);
    expect(rankFileMatches(files, "ncp").map((item) => item.path)).toContain(
      "client/new-conversation-picker.tsx",
    );
  });

  it("正确解析 SKILL.md frontmatter 并忽略忽略目录遍历文件", async () => {
    expect(parseFrontmatterMeta("---\nname: \"my-skill\"\ndescription: '快速审查'\n---\n# body")).toEqual({
      name: "my-skill",
      description: "快速审查",
    });
    expect(parseFrontmatterMeta("# no frontmatter")).toEqual({});

    const root = await mkdtemp(join(tmpdir(), "paseo-plus-ac-"));
    try {
      await mkdir(join(root, "src", "nested"), { recursive: true });
      await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
      await mkdir(join(root, ".git"), { recursive: true });
      await writeFile(join(root, "README.md"), "hi");
      await writeFile(join(root, ".DS_Store"), "");
      await writeFile(join(root, "src", "index.ts"), "export {};");
      await writeFile(join(root, "src", "nested", "util.ts"), "export {};");
      await writeFile(join(root, "node_modules", "pkg", "index.js"), "");
      await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main");

      const indexed = await indexDirectoryFiles(root);
      const paths = indexed.map((item) => item.path);
      expect(paths).toContain("README.md");
      expect(paths).toContain("src/index.ts");
      expect(paths).toContain("src/nested/util.ts");
      expect(paths).toContain("src");
      expect(paths).not.toContain(".DS_Store");
      expect(paths.some((p) => p.includes("node_modules") || p.includes(".git"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
