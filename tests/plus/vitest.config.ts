import { defineConfig } from "vitest/config";
import { unitTestOptions } from "../../vitest.config";

// 复用社区对浏览器存储和网络请求的隔离；维护脚本的 .mjs 测试单独由 node --test 执行。
export default defineConfig({
  test: {
    ...unitTestOptions,
    include: ["tests/plus/*.test.ts", "tests/plus/*.test.tsx"],
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
