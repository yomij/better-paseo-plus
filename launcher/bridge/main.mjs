import { runLocal } from "./local-client.mjs";
import { LauncherError, parseRequest } from "./requests.mjs";
import { runWatcher } from "./watcher.mjs";

async function main() {
  // 一次启动只处理一个 JSON。六张 10 MiB 图片编码后约 80 MiB，留出文字及协议开销。
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 88 * 1024 * 1024) throw new LauncherError("输入过大，请减少图片数量或缩短消息。");
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return runLocal(parseRequest(input), process.argv[2] === "--ensure-local");
}

function respond(result) {
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (process.argv[2] === "--watch") {
  runWatcher().catch(() => process.exit(0));
} else {
  main().then(
    (value) => respond({ ok: true, value }),
    (error) => respond({ ok: false, error: error instanceof LauncherError ? error.message : "悬浮窗请求格式不正确。" }),
  );
}
