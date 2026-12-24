import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";

const entry = new URL("../../dist/Better Paseo Launcher.app/Contents/Resources/web/index.html", import.meta.url);
let browser;
before(async () => { browser = await chromium.launch({ channel: "chrome", headless: true }); });
after(async () => { await browser?.close(); });

// 只替换 WKWebView 的消息入口，加载打包后的真实 HTML、样式与脚本。每个用例独占
// 无网络连接的页面，不接触本机 daemon、真实剪贴板或用户数据。
function installBridge() {
  window.fixtureList = {
    workspaces: [
      { id: "w1", name: "主目录", project: "项目" },
      { id: "w2", name: "分支", project: "项目" },
    ],
    recent: [
      { id: "a1", title: "上次对话", workspaceId: "w1", provider: "p", running: true },
      { id: "a2", title: "另一会话", workspaceId: "w2", provider: "p", running: false },
    ],
    providers: [{ id: "p", label: "本机" }, { id: "q", label: "备用" }],
  };
  window.modes = [{ id: "ask", label: "先询问" }];
  window.calls = [];
  window.webkit = { messageHandlers: { paseo: { async postMessage(request) {
    window.calls.push(request);
    switch (request.op) {
      case "list": return { ok: true, value: structuredClone(window.fixtureList) };
      case "catalog": return { ok: true, value: {
        models: [
          { id: "basic", label: "默认模型", isDefault: true },
          { id: request.provider + "/pro", label: "高级模型", thinkingOptions: [{ id: "high", label: "深入" }] },
        ],
        modes: structuredClone(window.modes),
      } };
      case "suggest": return { ok: true, value: request.kind === "mention"
        ? [{ name: "src/main.ts", description: "文件" }] : [{ name: "check", description: "命令" }] };
      case "send":
        // 在测试主动回包前保持发送中，确保能确定性地检查重复回车和失败重试。
        return new Promise((resolve) => { window.reply = resolve; });
      case "hide":
        window.launcherHide();
        return { ok: true };
      case "open":
        window.launcherHide();
        return { ok: true };
      default: throw Error("未知消息：" + request.op);
    }
  } } } };
}

async function openPanel(t) {
  const page = await browser.newPage({ viewport: { width: 670, height: 320 }, offline: true, serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(5000);
  await page.addInitScript(installBridge);
  await page.goto(entry.href);
  await page.evaluate(() => window.launcherShow());
  await page.locator('body[data-ready="yes"]').waitFor();
  assert.equal(await page.locator("#prompt:focus").count(), 1);
  assert.ok(await page.isDisabled("#send"));
  return page;
}

function sent(page) {
  return page.evaluate(() => window.calls.filter((r) => r.op === "send"));
}

test("切换工作区和模型；输入法确认、长按回车和换行不发送，单次 Enter 只提交一次", async (t) => {
  const page = await openPanel(t);
  await page.click("#workspace");
  await page.fill("#search", "分支");
  await page.keyboard.press("Enter");
  assert.equal(await page.textContent("#workspace"), "项目 · 分支");
  await page.selectOption("#provider", "q");
  await page.selectOption("#model", "q/pro");
  await page.selectOption("#thinking", "high");
  await page.selectOption("#mode", "ask");
  await page.keyboard.insertText("第一行");
  for (const flag of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await page.dispatchEvent("#prompt", "keydown", { key: "Enter", ...flag });
  }
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.insertText("第二行");
  assert.deepEqual(await sent(page), []);
  await page.keyboard.press("Enter");
  assert.ok(await page.isDisabled("#send"));
  await page.keyboard.press("Enter");
  const calls = await sent(page);
  assert.equal(calls.length, 1);
  const { requestId, ...body } = calls[0];
  assert.ok(requestId);
  assert.deepEqual(body, {
    op: "send", workspaceId: "w2", provider: "q", model: "q/pro", thinking: "high", mode: "ask",
    text: "第一行\n第二行", images: [],
  });
  await page.evaluate(() => window.reply({ ok: true }));
  await page.waitForFunction(() => window.calls.at(-1).op === "hide");
  assert.equal(await page.inputValue("#prompt"), "");
});

test("只接续当前工作区的最近对话，不覆盖原会话模型或权限", async (t) => {
  const page = await openPanel(t);
  await page.selectOption("#mode", "ask");
  await page.click("#thread");
  assert.deepEqual(await page.locator("#results span").allTextContents(), ["＋ 新对话", "上次对话"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.ok(await page.isHidden("#settings"));
  assert.match(await page.textContent("#resume"), /进行中/);
  await page.keyboard.insertText("再检查一次");
  await page.click("#send");
  const [{ requestId, ...body }] = await sent(page);
  assert.ok(requestId);
  assert.deepEqual(body, { op: "send", workspaceId: "w1", agentId: "a1", text: "再检查一次", images: [] });
});

for (const [key, target] of [["recent", "会话"], ["workspaces", "工作区"], ["providers", "服务商"], ["modes", "权限模式"]]) {
  test(target + "消失，重试和再次唤起都不改投其他目标，直到显式选择工作区", async (t) => {
    const page = await openPanel(t);
    if (key === "recent") {
      await page.click("#thread");
      await page.getByText("上次对话").click();
    } else if (key === "modes") await page.selectOption("#mode", "ask");
    const draft = "只发给原目标的草稿";
    await page.fill("#prompt", draft);
    assert.ok(await page.isEnabled("#send"));
    await page.keyboard.press("Escape");
    await page.evaluate((key) => {
      if (key === "modes") window.modes = [];
      else window.fixtureList[key].shift();
      window.launcherShow();
    }, key);

    for (const stage of ["目标消失", "重试", "重新打开"]) {
      if (stage === "重试") await page.click("#retry");
      if (stage === "重新打开") {
        await page.keyboard.press("Escape");
        await page.evaluate(() => window.launcherShow());
      }
      assert.ok(await page.isDisabled("#send"), stage);
      assert.ok(await page.isVisible("#retry"), stage);
      await page.press("#prompt", "Enter");
      assert.equal(await page.inputValue("#prompt"), draft);
      assert.deepEqual(await sent(page), []);
    }
    await page.click("#workspace");
    await page.getByText("分支", { exact: true }).click();
    await page.locator('body[data-ready="yes"]').waitFor();
    assert.ok(await page.isEnabled("#send"));
    assert.equal(await page.inputValue("#prompt"), draft);
  });
}

test("@ 引用和 / 命令回车或 Tab 补全；Esc 优先关闭候选，再收起并保留草稿", async (t) => {
  const page = await openPanel(t);
  await page.fill("#prompt", "查看 @mai");
  await page.locator("#results button").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), {
    op: "suggest", workspaceId: "w1", provider: "p", model: "basic", kind: "mention", query: "mai",
  });
  await page.keyboard.press("Enter");
  assert.equal(await page.inputValue("#prompt"), "查看 @src/main.ts ");
  await page.keyboard.insertText("/ch");
  await page.locator("#results button").waitFor();
  await page.keyboard.press("Tab");
  assert.equal(await page.inputValue("#prompt"), "查看 @src/main.ts /check ");
  await page.keyboard.insertText("@");
  await page.locator("#results button").waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await page.isHidden("#chooser"));
  assert.equal(await page.evaluate(() => window.calls.some((r) => r.op === "hide" || r.op === "send")), false);
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.calls.at(-1).op), "hide");
  await page.evaluate(() => window.launcherShow());
  assert.equal(await page.inputValue("#prompt"), "查看 @src/main.ts /check @");
});

test("粘贴和拖入图片；发送失败保留草稿及图片，重试复用请求 ID，成功后清空", async (t) => {
  const page = await openPanel(t);
  for (const type of ["paste", "drop"]) {
    await page.locator("#prompt").evaluate(async (input, type) => {
      const transfer = new DataTransfer();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const png = await new Promise((resolve) => canvas.toBlob(resolve));
      transfer.items.add(new File([png], type + ".png", { type: "image/png" }));
      const init = { bubbles: true, cancelable: true };
      if (type === "paste") {
        input.dispatchEvent(new ClipboardEvent(type, { ...init, clipboardData: transfer }));
      } else {
        input.dispatchEvent(new DragEvent("dragenter", { ...init, dataTransfer: transfer }));
        input.dispatchEvent(new DragEvent(type, { ...init, dataTransfer: transfer }));
      }
    }, type);
    await page.getByAltText(type + ".png").waitFor();
  }
  assert.equal(await page.locator("body.drag").count(), 0);
  assert.ok(await page.isEnabled("#send"));
  await page.getByTitle("移除 drop.png").click();
  await page.fill("#prompt", "看图");
  await page.keyboard.press("Enter");
  const [first] = await sent(page);
  assert.equal(first.images.length, 1);
  assert.equal(first.images[0].mimeType, "image/png");
  assert.match(first.images[0].data, /^iVBOR/);
  await page.evaluate(() => window.reply({ ok: false, error: "暂时离线" }));
  await page.getByText("暂时离线").waitFor();
  assert.equal(await page.inputValue("#prompt"), "看图");
  assert.ok(await page.getByAltText("paste.png").isVisible());
  assert.equal(await page.evaluate(() => window.calls.at(-1).op), "send");
  await page.click("#send");
  assert.deepEqual(await sent(page), [first, first]);
  await page.evaluate(() => window.reply({ ok: true }));
  await page.waitForFunction(() => window.calls.at(-1).op === "hide");
  assert.equal(await page.locator("#images img").count(), 0);
  assert.equal(await page.inputValue("#prompt"), "");
});

test("启动中快速收起再唤起共用一次请求，失败重试保留草稿且不自动发送", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => {
    const bridge = window.webkit.messageHandlers.paseo;
    const original = bridge.postMessage;
    window.starts = 0;
    bridge.postMessage = (request) => {
      if (request.op !== "list") return original(request);
      window.starts++;
      return new Promise((resolve) => { window.releaseList = resolve; });
    };
    window.launcherHide();
    window.launcherShow();
    window.launcherHide();
    window.launcherShow();
  });
  assert.equal(await page.evaluate(() => window.starts), 1);
  // 初始化加载期间不弹提示横幅，仅禁用相关选择框与发送按钮。
  assert.ok(await page.isHidden("#notice"));
  assert.ok(await page.isDisabled("#workspace"));
  assert.ok(await page.isDisabled("#provider"));
  assert.ok(await page.isDisabled("#model"));
  await page.fill("#prompt", "等服务就绪再发");
  assert.ok(await page.isDisabled("#send"));
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.releaseList({ ok: false, error: "启动超时" }));
  assert.ok(await page.isVisible("#notice"));
  await page.click("#retry");
  assert.ok(await page.isHidden("#notice"));
  assert.equal(await page.evaluate(() => window.starts), 2);
  await page.evaluate(() => window.releaseList({ ok: true, value: structuredClone(window.fixtureList) }));
  await page.locator('body[data-ready="yes"]').waitFor();
  assert.ok(await page.isEnabled("#send"));
  assert.equal(await page.inputValue("#prompt"), "等服务就绪再发");
  assert.deepEqual(await sent(page), []);
});

test("切换服务商加载模型时不弹加载横幅，仅禁用模型/思考/权限与发送按钮", async (t) => {
  const page = await openPanel(t);
  await page.fill("#prompt", "切换一下模型");
  assert.ok(await page.isEnabled("#send"));
  await page.evaluate(() => {
    const bridge = window.webkit.messageHandlers.paseo;
    const original = bridge.postMessage;
    bridge.postMessage = (request) => {
      if (request.op !== "catalog") return original(request);
      return new Promise((resolve) => { window.releaseCatalog = resolve; });
    };
  });
  await page.selectOption("#provider", "q");
  assert.ok(await page.isHidden("#notice"));
  assert.ok(await page.isDisabled("#model"));
  assert.ok(await page.isDisabled("#thinking"));
  assert.ok(await page.isDisabled("#mode"));
  assert.ok(await page.isDisabled("#send"));
  await page.evaluate(() => window.releaseCatalog({
    ok: true,
    value: { models: [{ id: "q/pro", label: "高级模型", isDefault: true }], modes: [] },
  }));
  await page.locator('body[data-ready="yes"]').waitFor();
  assert.ok(await page.isEnabled("#model"));
  assert.ok(await page.isEnabled("#send"));
});

test("点击底部 Paseo 按钮发送 open 指令打开桌面版查看进度", async (t) => {
  const page = await openPanel(t);
  await page.click("#open-paseo");
  await page.waitForFunction(() => window.calls.at(-1).op === "open");
});
