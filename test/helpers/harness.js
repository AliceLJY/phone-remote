// 测试用的启动器：把仓里的 server.js 和 index.html 拷进一个全新的临时目录，
// 用桩掉的 osascript / open / tailscale 起一个真进程，测试只通过 HTTP 和文件观察它。
// 不改业务代码、不联网、不碰本机真实路径（HOME 也指到临时目录）。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const { spawn } = require("child_process");

const REPO = path.resolve(__dirname, "..", "..");
const STUB_JS = path.join(__dirname, "stub.js");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// 每个桩命令都是一个 sh 小脚本，转交给 stub.js，由它记下参数和当时的中转文件内容。
function writeStubs(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of ["osascript", "open", "tailscale"]) {
    const p = path.join(binDir, name);
    fs.writeFileSync(
      p,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(STUB_JS)} ${name} "$@"\n`,
      { mode: 0o755 },
    );
  }
}

/**
 * 起一个 phone-remote 进程。
 * opts.token: 预先写进 .token 的内容（undefined 表示不建文件）
 * opts.tokenMode: .token 的初始权限
 * opts.env: 额外环境变量（HOST、LAUNCH_CWD、STUB_OSA_FAIL、STUB_OSA_SLEEP_MS ...）
 * opts.dirName: 临时目录里放服务的子目录名（测路径里带特殊字符时用）
 * opts.prepare(dir): 启动前对服务目录做的额外准备
 */
async function startServer(opts = {}) {
  // 取真实路径：macOS 的 os.tmpdir() 在 /var 下，而 /var 是指向 /private/var 的符号链接，
  // 服务里的 __dirname 是解析后的路径，不先解析的话路径比对会对不上。
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phone-remote-test-")));
  const dir = path.join(root, opts.dirName || "app");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(path.join(REPO, "server.js"), path.join(dir, "server.js"));
  fs.copyFileSync(path.join(REPO, "index.html"), path.join(dir, "index.html"));
  fs.copyFileSync(path.join(REPO, "host.js"), path.join(dir, "host.js"));
  writeStubs(bin);
  const log = path.join(root, "calls.jsonl");
  if (opts.token !== undefined) {
    fs.writeFileSync(path.join(dir, ".token"), opts.token, { mode: opts.tokenMode ?? 0o600 });
    if (opts.tokenMode !== undefined) fs.chmodSync(path.join(dir, ".token"), opts.tokenMode);
  }
  if (opts.prepare) opts.prepare(dir);

  const port = await freePort();
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    PORT: String(port),
    STUB_LOG: log,
    STUB_DIR: dir,
    ...(opts.env || {}),
  };
  const proc = spawn(process.execPath, [path.join(dir, "server.js")], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => (stdout += d));
  proc.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start\n" + stdout + stderr)), 10_000);
    const check = () => {
      if (stdout.includes("局域网也可用")) { clearTimeout(timer); resolve(); }
    };
    proc.stdout.on("data", check);
    exited.then((r) => { clearTimeout(timer); reject(new Error(`server exited early ${JSON.stringify(r)}\n${stdout}${stderr}`)); });
    check();
  });

  const tokenPath = path.join(dir, ".token");
  return {
    root, dir, port, proc, exited,
    token: fs.readFileSync(tokenPath, "utf8").trim(),
    tokenPath,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    alive: () => proc.exitCode === null && proc.signalCode === null,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    callsOf: (cmd) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.cmd === cmd) : []),
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) { proc.kill("SIGTERM"); await exited; }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

// 发一个请求。body 为对象时转 JSON，为字符串/Buffer 时原样发。
function request(port, { method = "GET", path: p = "/", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.isBuffer(body) || typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const post = (srv, p, body, token = srv.token) =>
  request(srv.port, { method: "POST", path: `${p}?t=${encodeURIComponent(token)}`, body, headers: { "content-type": "application/json" } });

module.exports = { startServer, request, post, REPO };
