import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("Launcher 只能在 macOS 上构建。");
process.chdir(fileURLToPath(new URL("../../", import.meta.url)));
const name = "Better Paseo Launcher.app";
const app = resolve("dist", name);
const run = (bin, args) => execFileSync(bin, args, { stdio: "inherit" });
const swift = ["-swift-version", "5", "-target", (process.arch === "arm64" ? "arm64" : "x86_64") + "-apple-macosx13.0"];
const sources = ["OptionGesture", "LoginItem", "NodeRuntime", "Notifications", "Panel", "Bridge", "main"].map((name) => "launcher/macos/" + name + ".swift");
const verify = (path) => run("/usr/bin/codesign", ["--verify", "--strict", path]);

// 独立的本机应用，不把 Node、工作区、设置或 Launcher 打进 Plus 插件。
async function compile() {
  const contents = join(app, "Contents");
  const mac = join(contents, "MacOS"), resources = join(contents, "Resources");
  const web = join(resources, "web");
  rmSync(app, { force: true, recursive: true });
  mkdirSync(mac, { recursive: true });
  mkdirSync(web, { recursive: true });
  for (const asset of ["index.html", "panel.css"]) copyFileSync("launcher/renderer/" + asset, join(web, asset));

  // 浏览器端仅用到共享图片模块的 Platform.OS，避免打入整个原生运行时。
  await build({
    entryPoints: ["launcher/renderer/panel.js"], bundle: true, platform: "browser", target: "safari16",
    outfile: join(web, "panel.js"),
    plugins: [{
      name: "launcher-platform",
      setup(builder) {
        builder.onResolve({ filter: /^react-native$/ }, () => ({ path: "platform", namespace: "launcher" }));
        builder.onLoad({ filter: /.*/, namespace: "launcher" }, () => ({ contents: 'export const Platform = { OS: "web" };' }));
      },
    }],
  });
  await build({
    entryPoints: ["launcher/bridge/main.mjs"], bundle: true, platform: "node", format: "cjs",
    outfile: join(resources, "bridge.cjs"),
  });
  run("/usr/bin/swiftc", [...swift, "-parse-as-library", "-O", ...sources, "-o", join(mac, "Launcher")]);
  const iconset = resolve("dist", "AppIcon.iconset");
  rmSync(iconset, { force: true, recursive: true });
  try {
    run("/usr/bin/swift", ["scripts/plus/make-launcher-icon.swift", "assets/launcher-icon.png", iconset]);
    run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", join(resources, "AppIcon.icns")]);
  } finally {
    rmSync(iconset, { force: true, recursive: true });
  }
  const plist = join(contents, "Info.plist");
  writeFileSync(plist, JSON.stringify({
    CFBundleDisplayName: "Better Paseo Launcher", CFBundleName: "Better Paseo Launcher",
    CFBundleIdentifier: "local.better-paseo.plus.launcher", CFBundleExecutable: "Launcher",
    CFBundleIconFile: "AppIcon",
    CFBundlePackageType: "APPL", CFBundleShortVersionString: "1.2", CFBundleVersion: "3",
    LSMinimumSystemVersion: "13.0", LSUIElement: true, NSHighResolutionCapable: true,
  }));
  run("/usr/bin/plutil", ["-convert", "xml1", plist]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", app]);
  verify(app);
  console.log("Built:", app);
}

// 只安装已构建并验签的副本。拒绝覆盖未知文件或正在运行的旧版本。
function install() {
  verify(app);
  const dir = join(homedir(), "Applications"), target = join(dir, name);
  mkdirSync(dir, { recursive: true });
  if (existsSync(target)) throw new Error("目标已存在，请先退出并移走旧的 " + target);
  const stage = mkdtempSync(join(dir, ".paseo-launcher-"));
  try {
    const temp = join(stage, name);
    run("/usr/bin/ditto", [app, temp]);
    verify(temp);
    renameSync(temp, target);
    console.log("Installed:", target);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

switch (process.argv[2]) {
  case "install": install(); break;
  case "test": {
    const gestureBinary = resolve("dist", "test-option-gesture");
    run("/usr/bin/swiftc", [...swift, sources[0], "tests/launcher/OptionGestureTests.swift", "-o", gestureBinary]);
    run(gestureBinary, []);
    const runtimeBinary = resolve("dist", "test-node-runtime");
    run("/usr/bin/swiftc", [...swift, "-parse-as-library", "launcher/macos/NodeRuntime.swift", "tests/launcher/NodeRuntimeTests.swift", "-o", runtimeBinary]);
    run(runtimeBinary, []);
    run(process.execPath, ["--test", "tests/launcher/bridge.test.mjs", "tests/launcher/renderer.test.mjs"]);
    break;
  }
  default: await compile();
}
