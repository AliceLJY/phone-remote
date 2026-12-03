// osascript / open / tailscale 的替身：记下被调用时的参数，以及那一刻中转文件的内容。
// 环境变量：
//   STUB_OSA_FAIL=<msg>      osascript 以退出码 1 结束，stderr 写 msg
//   STUB_OSA_SLEEP_MS=<n>    osascript 先等 n 毫秒再读中转文件（模拟真实粘贴的耗时）
"use strict";
const fs = require("fs");
const path = require("path");

const [cmd, ...args] = process.argv.slice(2);
const dir = process.env.STUB_DIR;
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return null; } };

function record() {
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cmd, args, clip: read(".clip.tmp"), launch: read(".launch.command"), at: Date.now() }) + "\n");
}

if (cmd === "tailscale") { record(); process.exit(1); }
if (cmd === "osascript") {
  const sleep = Number(process.env.STUB_OSA_SLEEP_MS || 0);
  setTimeout(() => {
    record();
    if (process.env.STUB_OSA_FAIL) { process.stderr.write(process.env.STUB_OSA_FAIL + "\n"); process.exit(1); }
    process.exit(0);
  }, sleep);
} else {
  record();
  process.exit(0);
}
