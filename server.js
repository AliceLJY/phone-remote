#!/usr/bin/env node
// phone-remote —— 把手机当 Mac(mini) 的无线键盘 + 快捷键遥控面板 + CLI 启动器
//
// 原理：手机浏览器打开本服务的网页，文本框用手机输入法(含语音)输入，
// 快捷键做成按钮。指令发到本服务后，在 *本机* 用 osascript 合成键盘事件，
// 打进当前最前的窗口。因为是本机注入、不是远程软件跨机转发，
// 中文和组合键都不受 UU 远程那类工具的 IME 转发限制。
//
// 安全：
//  - 仅 Tailscale/局域网可达 + token 校验（无 token 的请求一律 401）。
//  - 文本经临时文件中转、osascript 读文件写剪贴板再 Cmd+V；快捷键走白名单映射。
//    用户输入绝不拼进 osascript 脚本，杜绝命令注入。

const http = require("http");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = Number(process.env.PORT) || 8787;
const HOST = require("./host").resolveHost(process.env); // 默认只听本机；要给手机用，显式传 HOST=0.0.0.0 或 Tailscale IP
const DIR = __dirname;
// 文本中转文件：每条请求一个 .clip-<随机>.tmp，用完即删（已 gitignore）
// 一键打开的启动脚本：每次 /launch 一个 .launch-<随机>.command（已 gitignore），见 launchApp
const LAUNCH_SCRIPT_RE = /^\.launch-[0-9a-f]{16}\.command$/;
const LAUNCH_LEGACY = ".launch.command"; // 旧版本覆盖写的固定文件名，升级后由清理顺手收掉
const LAUNCH_SCRIPT_MAX_AGE_MS = 10 * 60 * 1000;

// ── 持久 token（首次生成写入 .token，重启后 URL 不变）──
const tokenFile = path.join(DIR, ".token");
let TOKEN = "";
try {
  TOKEN = fs.readFileSync(tokenFile, "utf8").trim();
} catch {}
// 空的或过短的 .token 视同没有：否则空 token 会让 ?t= 直接通过校验
if (TOKEN.length < 16) {
  TOKEN = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600); // 文件原本就在（空的）时 mode 不生效
}
const TOKEN_BUF = Buffer.from(TOKEN);
const tokenOk = (given) => {
  const buf = Buffer.from(String(given ?? ""));
  return buf.length === TOKEN_BUF.length && crypto.timingSafeEqual(buf, TOKEN_BUF);
};

const INDEX = fs.readFileSync(path.join(DIR, "index.html"));

// ── 快捷键白名单：前端传 action 名，后端查表，查不到即拒绝 ──
// 每项：{ code:<AppleScript key code> } 或 { char:"<单字符>" }，可选 mods:[修饰键]
const MODS = { cmd: "command down", ctrl: "control down", opt: "option down", shift: "shift down" };
const KEYS = {
  // 导航
  up: { code: 126 }, down: { code: 125 }, left: { code: 123 }, right: { code: 124 },
  home: { code: 115 }, end: { code: 119 }, pageup: { code: 116 }, pagedown: { code: 121 },
  // 编辑
  tab: { code: 48 }, enter: { code: 36 }, esc: { code: 53 },
  backspace: { code: 51 }, fdelete: { code: 117 }, space: { code: 49 },
  // 终端常用（Ctrl 组合）
  "ctrl-c": { char: "c", mods: ["ctrl"] }, "ctrl-d": { char: "d", mods: ["ctrl"] },
  "ctrl-r": { char: "r", mods: ["ctrl"] }, "ctrl-l": { char: "l", mods: ["ctrl"] },
  "ctrl-u": { char: "u", mods: ["ctrl"] }, "ctrl-a": { char: "a", mods: ["ctrl"] },
  "ctrl-e": { char: "e", mods: ["ctrl"] }, "ctrl-k": { char: "k", mods: ["ctrl"] },
  "ctrl-w": { char: "w", mods: ["ctrl"] }, "ctrl-z": { char: "z", mods: ["ctrl"] },
  // 系统 Cmd 组合
  "cmd-c": { char: "c", mods: ["cmd"] }, "cmd-v": { char: "v", mods: ["cmd"] },
  "cmd-x": { char: "x", mods: ["cmd"] }, "cmd-z": { char: "z", mods: ["cmd"] },
  "cmd-shift-z": { char: "z", mods: ["cmd", "shift"] }, "cmd-a": { char: "a", mods: ["cmd"] },
  "cmd-s": { char: "s", mods: ["cmd"] }, "cmd-f": { char: "f", mods: ["cmd"] },
  "cmd-w": { char: "w", mods: ["cmd"] }, "cmd-t": { char: "t", mods: ["cmd"] },
  "cmd-tab": { code: 48, mods: ["cmd"] }, "cmd-left": { code: 123, mods: ["cmd"] },
  "cmd-right": { code: 124, mods: ["cmd"] }, "opt-left": { code: 123, mods: ["opt"] },
  "opt-right": { code: 124, mods: ["opt"] },
};

// ── 应用白名单：一键在新终端窗口里启动某个 CLI ──
// 同 KEYS 的思路：前端只传 key 名，命令字符串写死在这里，用户输入永远进不来。
// 想加工具就在这里补一行，再去 index.html 的「一键打开」区加个按钮。
const APPS = {
  cc: { label: "Claude Code", cmd: "claude" },
  codex: { label: "Codex", cmd: "codex" },
  kimi: { label: "Kimi", cmd: "$HOME/.kimi-code/bin/kimi" }, // 不在 PATH，得写全路径
};
// 新终端的工作目录。默认 home；想固定到某个项目就给服务设环境变量 LAUNCH_CWD。
const LAUNCH_CWD = process.env.LAUNCH_CWD || os.homedir();

function buildKeyScript(k) {
  const target = k.char !== undefined ? `keystroke "${k.char}"` : `key code ${k.code}`;
  const using = k.mods && k.mods.length
    ? ` using {${k.mods.map((m) => MODS[m]).join(", ")}}`
    : "";
  return `tell application "System Events" to ${target}${using}`;
}

// 执行 osascript。scriptLines: 字符串或数组（每项一个 -e）。
function osa(scriptLines) {
  const lines = Array.isArray(scriptLines) ? scriptLines : [scriptLines];
  const args = [];
  for (const l of lines) args.push("-e", l);
  return new Promise((resolve, reject) => {
    execFile("osascript", args, { timeout: 5000 }, (err, _out, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve();
    });
  });
}

// 文本注入：写临时文件 → osascript 读文件写剪贴板(AppKit) → Cmd+V。
// 为什么不用 pbcopy：后台/非 Aqua 会话里 pbcopy 命令常连不到 GUI pasteboard
//   （写入后 pbpaste 读回空，已实测），而 osascript 的 `the clipboard` 走 AppKit 正常。
// 为什么走文件而非 system attribute 传参：后者对中文报 -1700。
// 文本走文件、路径为固定常量，绝不拼进脚本，杜绝注入；read as «class utf8» 保证中文正确。
// simplified: 覆盖 mini 当前剪贴板。
async function typeText(text) {
  const file = path.join(DIR, `.clip-${crypto.randomBytes(8).toString("hex")}.tmp`);
  fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await osa([
      `set the clipboard to (read POSIX file "${file}" as «class utf8»)`,
      'tell application "System Events" to keystroke "v" using command down',
    ]);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// 所有 osascript 动作（输入文字、按键）排进同一个队列，按到达顺序逐个执行：
// 剪贴板和键盘焦点是全机共享的，两个动作交错就会串字或乱序。前一个失败不影响后一个。
let osaQueue = Promise.resolve();
function enqueue(job) {
  const run = osaQueue.then(job);
  osaQueue = run.catch(() => {});
  return run;
}

// shell 单引号转义：把值裹进单引号，内部的单引号按 '"'"' 的老办法拆开。
const shq = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";

// 一键启动：写一个 .command 脚本，交给 open 让 Terminal 跑起来。
// 为什么不用 `tell application "Terminal" to do script`：那条路走 Apple Events，
//   需要单独的「自动化」TCC 授权，而本服务由 launchd 后台拉起，授权弹窗未必有人看得见。
//   open 走 LaunchServices，不需要额外授权 —— 实测从非 GUI 会话也能开出窗口并执行脚本。
// 脚本内容全部来自 APPS 表、LAUNCH_CWD 和服务自己生成的脚本路径，没有一个字符来自请求体，无注入面。
// simplified: 用 exec，CLI 退出后窗口即完；要接着干就再点一次按钮。
//
// 窗口抢焦点这件事放在脚本里做，不在服务端做：本服务由 launchd 拉起、无 UI，
// 系统不让它把别的 app 提到前台（实测 open 出来的窗口停在后台）。而脚本是
// Terminal 自己的子进程，activate 由它发出就能生效，也不需要给本服务申请
// 「自动化」授权。失败就静默跳过——窗口照样开着，只是得手点一下。
//
// 每次一个随机文件名：open 返回时 Terminal 还没读脚本，共用一个文件的话，
// 两次很快的 /launch 会互相覆盖，两个窗口都开成后一个应用。
// 清理分两层，服务端都不在 open 返回后立刻删（那时 Terminal 还没读）：
//  1. 脚本第一行删掉自己：此时 shell 已经打开了脚本文件，删目录项不影响它往下读。
//     路径用 shq 引起来，带空格、引号、$ 都只删这一个文件。
//  2. 没被跑起来的（open 失败、Terminal 没读）靠按年龄清：服务启动时和每次 /launch 前，
//     删掉超过 10 分钟的旧脚本。10 分钟远长于 Terminal 读脚本要的时间，删不到还没读的。
function sweepLaunchScripts(now = Date.now()) {
  let names;
  try { names = fs.readdirSync(DIR); } catch { return; }
  for (const name of names) {
    if (name !== LAUNCH_LEGACY && !LAUNCH_SCRIPT_RE.test(name)) continue;
    const file = path.join(DIR, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && now - st.mtimeMs > LAUNCH_SCRIPT_MAX_AGE_MS) fs.rmSync(file, { force: true });
    } catch {} // 清理失败不影响启动，下次再清
  }
}

function launchApp(key) {
  const app = APPS[key];
  sweepLaunchScripts();
  const file = path.join(DIR, `.launch-${crypto.randomBytes(8).toString("hex")}.command`);
  const script = `#!/bin/zsh\nrm -f -- ${shq(file)}\ncd ${shq(LAUNCH_CWD)} || exit 1\nosascript -e 'tell application "Terminal" to activate' >/dev/null 2>&1\nexec ${app.cmd}\n`;
  fs.writeFileSync(file, script, { mode: 0o700, flag: "wx" }); // wx：万一撞名也不覆盖别人的脚本
  fs.chmodSync(file, 0o700); // umask 可能削掉 mode 里的位，补一刀
  return new Promise((resolve, reject) => {
    execFile("open", ["-a", "Terminal", file], { timeout: 5000 }, (err, _out, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve();
    });
  });
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", (c) => { n += c.length; if (n > limit) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

function send(res, code, obj) {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(code, { "content-type": typeof obj === "string" ? "text/plain; charset=utf-8" : "application/json" });
  res.end(body);
}

async function handle(req, res) {
  // Host 头或请求行畸形（如 Host: a b、GET //[/）时 new URL 会抛错：回 400 结束这一个请求
  let url;
  try { url = new URL(req.url, `http://${req.headers.host}`); } catch { return send(res, 400, { error: "bad request" }); }

  // 首页：返回遥控器网页（页面本身无秘密，token 由访问者从 URL 带入）
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(INDEX);
  }
  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });

  // 以下为注入类接口，一律校验 token
  if (req.method === "POST" && (url.pathname === "/type" || url.pathname === "/key" || url.pathname === "/launch")) {
    if (!tokenOk(url.searchParams.get("t"))) return send(res, 401, { error: "bad token" });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: String(e.message) }); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body must be a JSON object" });
    try {
      if (url.pathname === "/type") {
        const text = typeof body.text === "string" ? body.text : "";
        // 粘贴和它的回车放在同一个队列任务里，中间不会插进别的动作
        await enqueue(async () => {
          if (text) await typeText(text);
          if (body.enter) await osa(buildKeyScript(KEYS.enter));
        });
        return send(res, 200, { ok: true });
      } else if (url.pathname === "/key") {
        const k = Object.hasOwn(KEYS, body.action) ? KEYS[body.action] : undefined;
        if (!k) return send(res, 400, { error: "unknown action: " + body.action });
        await enqueue(() => osa(buildKeyScript(k)));
        return send(res, 200, { ok: true });
      } else {
        if (!Object.hasOwn(APPS, body.app)) return send(res, 400, { error: "unknown app: " + body.app });
        await launchApp(body.app);
        return send(res, 200, { ok: true, launched: APPS[body.app].label });
      }
    } catch (e) {
      // 最常见：辅助功能权限未授予 → osascript 报 -1719 / -25211 / not allowed。原样回给前端。
      return send(res, 500, { error: String(e.message) });
    }
  }

  send(res, 404, { error: "not found" });
}

// 兜底：处理函数里任何没预料到的异常都只结束这一个请求（回 500），进程不退出。
// 日志只记方法、不带查询串的路径和错误类型：查询串里有 token，错误消息可能带出请求体。
const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const p = String(req.url || "").split("?")[0];
    console.error(`phone-remote: 未预料的错误 ${(e && e.name) || "Error"}，${req.method} ${p}`);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
    else res.destroy();
  });
});

sweepLaunchScripts(); // 收掉上次运行留下、早已超时的启动脚本

server.listen(PORT, HOST, () => {
  execFile("tailscale", ["ip", "-4"], (err, out) => {
    const ip = (!err && out.trim().split("\n")[0]) || "<本机IP>";
    console.log(`phone-remote 已启动`);
    console.log(`  手机访问: http://${ip}:${PORT}/?t=${TOKEN}`);
    console.log(`  局域网也可用 ${os.hostname()}:${PORT}`);
  });
});
