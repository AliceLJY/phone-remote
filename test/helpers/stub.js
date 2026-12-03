// osascript / open / tailscale 的替身：记下被调用时的参数，以及那一刻中转文件的内容。
// 环境变量：
//   STUB_OSA_FAIL=<msg>      osascript 以退出码 1 结束，stderr 写 msg
//   STUB_OSA_SLEEP_MS=<n>    osascript 先等 n 毫秒再读中转文件（模拟真实粘贴的耗时）
//   STUB_OSA_PASTE_SLEEP_MS=<n>  只对粘贴脚本生效的等待，覆盖上一项（真实粘贴比单发一个按键慢）
"use strict";
const fs = require("fs");
const path = require("path");

const [cmd, ...args] = process.argv.slice(2);
const dir = process.env.STUB_DIR;
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return null; } };

// 粘贴脚本里写着要读的中转文件路径：照着它读，记下那一刻的内容和权限。
// 路径按 AppleScript 字符串的规则去掉 \" 和 \\ 转义（服务端将来转义了也能读对）。
function clipInfo() {
  if (cmd !== "osascript") return {};
  const m = /read POSIX file "(.*)" as «class utf8»\)$/.exec(args[1] || "");
  if (!m) return {};
  const file = m[1].replace(/\\(["\\])/g, "$1");
  try { return { clipFile: file, clip: fs.readFileSync(file, "utf8"), clipMode: fs.statSync(file).mode & 0o777 }; }
  catch { return { clipFile: file, clip: null, clipMode: null }; }
}

function record() {
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cmd, args, ...clipInfo(), launch: read(".launch.command"), at: Date.now() }) + "\n");
}

if (cmd === "tailscale") { record(); process.exit(1); }
if (cmd === "osascript") {
  const isPaste = /read POSIX file/.test(args[1] || "");
  const sleep = Number((isPaste && process.env.STUB_OSA_PASTE_SLEEP_MS) || process.env.STUB_OSA_SLEEP_MS || 0);
  setTimeout(() => {
    record();
    if (process.env.STUB_OSA_FAIL) { process.stderr.write(process.env.STUB_OSA_FAIL + "\n"); process.exit(1); }
    process.exit(0);
  }, sleep);
} else {
  record();
  process.exit(0);
}
