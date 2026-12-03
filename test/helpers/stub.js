// osascript / open / tailscale 的替身：记下被调用时的参数，以及那一刻中转文件的内容。
// 环境变量：
//   STUB_OSA_FAIL=<msg>      osascript 以退出码 1 结束，stderr 写 msg
//   STUB_OSA_SLEEP_MS=<n>    osascript 先等 n 毫秒再读中转文件（模拟真实粘贴的耗时）
//   STUB_OSA_PASTE_SLEEP_MS=<n>  只对粘贴脚本生效的等待，覆盖上一项（真实粘贴比单发一个按键慢）
//   STUB_OPEN_READ_DELAY_MS=<n>  open 照常立刻返回，另起一个后台进程过 n 毫秒再读 open 拿到的脚本文件，
//                                记一条 cmd 为 "terminal-read" 的记录：模拟真实的 Terminal
//                                在 open 返回之后才去读 .command 文件
"use strict";
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const [cmd, ...args] = process.argv.slice(2);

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

// open 拿到的最后一个参数就是启动脚本：记下那一刻它的内容（文件不在时为 null）
function launchInfo() {
  if (cmd !== "open") return {};
  const file = args[args.length - 1];
  try { return { launchFile: file, launch: fs.readFileSync(file, "utf8"), launchMode: fs.statSync(file).mode & 0o777 }; }
  catch { return { launchFile: file, launch: null, launchMode: null }; }
}

function record(extra = {}) {
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cmd, args, ...clipInfo(), ...launchInfo(), ...extra, at: Date.now() }) + "\n");
}

// 后台「Terminal」：等一会儿再读脚本。测试目录可能已被删掉，写不进日志就算了。
if (cmd === "terminal-read") {
  const file = args[0];
  setTimeout(() => {
    let content = null;
    try { content = fs.readFileSync(file, "utf8"); } catch {}
    try { fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cmd, file, content, at: Date.now() }) + "\n"); } catch {}
  }, Number(process.env.STUB_OPEN_READ_DELAY_MS || 0));
  return;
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
  if (cmd === "open" && process.env.STUB_OPEN_READ_DELAY_MS) {
    spawn(process.execPath, [__filename, "terminal-read", args[args.length - 1]], { detached: true, stdio: "ignore" }).unref();
  }
  process.exit(0);
}
