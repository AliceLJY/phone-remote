// 对外边界：默认只听本机；以及几处钉住的疑似 bug（每条都写成修好后应有的样子）。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const fs = require("fs");
const path = require("path");
const { startServer, request, post } = require("./helpers/harness");
const { knownBug } = require("./helpers/known-bug");

async function withServer(opts, fn) {
  const srv = await startServer(opts);
  try { await fn(srv); } finally { await srv.stop(); }
}

function tryConnect(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(1500);
    s.on("connect", () => { s.destroy(); resolve("connected"); });
    s.on("timeout", () => { s.destroy(); resolve("timeout"); });
    s.on("error", (e) => resolve(e.code));
  });
}

// 原样发一段 HTTP 报文，收回服务端写回的全部字节（或连接错误）。
function rawHttp(port, text) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    let out = "";
    s.setTimeout(2000);
    s.on("connect", () => s.write(text));
    s.on("data", (d) => (out += d));
    s.on("end", () => resolve(out));
    s.on("close", () => resolve(out));
    s.on("timeout", () => { s.destroy(); resolve(out); });
    s.on("error", () => resolve(out));
  });
}

// 监听地址：不实际监听任何非回环地址也能验证。
// ① 解析 HOST 配置的函数单独断言默认值；② 用 IPv6 回环 ::1 证明 server.js 确实按这个函数的结果去 listen。
const { resolveHost } = require("../host");

test("监听地址：不设 HOST（或设成空）时是 127.0.0.1，显式设了就照用", () => {
  assert.equal(resolveHost({}), "127.0.0.1");
  assert.equal(resolveHost({ HOST: "" }), "127.0.0.1");
  assert.equal(resolveHost({ HOST: "0.0.0.0" }), "0.0.0.0");
  assert.equal(resolveHost({ HOST: "100.64.0.1" }), "100.64.0.1");
});

function canListen(host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(0, host, () => s.close(() => resolve(true)));
  });
}

test("server.js 按 HOST 配置去监听：HOST=::1 时只有 ::1 能连，127.0.0.1 连不上", async (t) => {
  if (!(await canListen("::1"))) return t.skip("本机没有 IPv6 回环");
  await withServer({ env: { HOST: "::1" } }, async (srv) => {
    assert.equal(await tryConnect("::1", srv.port), "connected");
    assert.notEqual(await tryConnect("127.0.0.1", srv.port), "connected");
  });
});

test("不设 HOST 时服务监听在 127.0.0.1", async () => {
  await withServer({}, async (srv) => {
    assert.equal(await tryConnect("127.0.0.1", srv.port), "connected");
  });
});

// ── 疑似 bug ──

test("Host 头或请求行畸形时回 400，进程不退出、不需要 token 也打不掉", async () => {
  const cases = [
    "GET /health HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n",
    "GET /health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n",
    "GET /health HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n",
    "GET /health HTTP/1.1\r\nHost: a:99999\r\nConnection: close\r\n\r\n",
    "GET //[/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    "GET http://[/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    "POST /type?t=nope HTTP/1.1\r\nHost: a b\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
  ];
  await withServer({}, async (srv) => {
    for (const text of cases) {
      const reply = await rawHttp(srv.port, text);
      await new Promise((r) => setTimeout(r, 100));
      const label = JSON.stringify(text.split("\r\n").slice(0, 2));
      assert.ok(srv.alive(), "服务进程已退出：" + label + "\n" + srv.stderr.split("\n").slice(0, 3).join("\n"));
      assert.match(reply, /^HTTP\/1\.1 400 /, label);
    }
    assert.equal((await request(srv.port, { path: "/health" })).status, 200);
    assert.deepEqual(srv.callsOf("osascript"), []);
  });
});

for (const ep of ["/type", "/key", "/launch"]) {
  test(`${ep}：请求体是 JSON 但不是对象（null、数字、字符串、数组、布尔）时回 400，不调任何执行器`, async () => {
    await withServer({}, async (srv) => {
      for (const body of ["null", "123", '"str"', "[]", '["enter"]', "true"]) {
        const r = await request(srv.port, { method: "POST", path: `${ep}?t=${srv.token}`, body });
        assert.equal(r.status, 400, `${ep} ${body} 实际 ${r.status} ${r.text}`);
        assert.deepEqual(r.json, { error: "body must be a JSON object" }, `${ep} ${body}`);
      }
      assert.deepEqual(srv.callsOf("osascript"), []);
      assert.deepEqual(srv.callsOf("open"), []);
      assert.ok(srv.alive());
    });
  });
}

// 替身 osascript 等一会儿再读中转文件，模拟真实粘贴的耗时
const pasteCalls = (srv) => srv.callsOf("osascript").filter((c) => c.clipFile);

test("两条 /type 几乎同时到达：各粘各的，按到达顺序", async () => {
  await withServer({ env: { STUB_OSA_SLEEP_MS: "300" } }, async (srv) => {
    const a = post(srv, "/type", { text: "第一条：git status" });
    await new Promise((r) => setTimeout(r, 50));
    const b = post(srv, "/type", { text: "第二条：npm test" });
    await Promise.all([a, b]);
    assert.deepEqual(pasteCalls(srv).map((c) => c.clip), ["第一条：git status", "第二条：npm test"], "粘贴内容串了");
  });
});

test("三条带回车的 /type 并发：依次粘贴各自的内容，每条的回车紧跟在自己的粘贴后面", async () => {
  await withServer({ env: { STUB_OSA_SLEEP_MS: "200" } }, async (srv) => {
    const ps = [];
    for (const text of ["AAA", "BBB", "CCC"]) {
      ps.push(post(srv, "/type", { text, enter: true }));
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.deepEqual((await Promise.all(ps)).map((r) => r.status), [200, 200, 200]);
    const seq = srv.callsOf("osascript").map((c) => (c.clipFile ? "paste:" + c.clip : "enter"));
    assert.deepEqual(seq, ["paste:AAA", "enter", "paste:BBB", "enter", "paste:CCC", "enter"]);
  });
});

test("先发文字、紧接着发回车键：回车在粘贴之后执行", async () => {
  // 粘贴耗时 300ms、单发按键不等：不排队的话回车一定先落地
  await withServer({ env: { STUB_OSA_PASTE_SLEEP_MS: "300" } }, async (srv) => {
    const a = post(srv, "/type", { text: "ls" });
    await new Promise((r) => setTimeout(r, 20));
    const b = post(srv, "/key", { action: "enter" });
    await Promise.all([a, b]);
    const seq = srv.callsOf("osascript").map((c) => (c.clipFile ? "paste:" + c.clip : c.args[1]));
    assert.deepEqual(seq, ["paste:ls", 'tell application "System Events" to key code 36']);
  });
});

knownBug("请求体超过 1MB 时先断开连接再回 400，客户端收不到「body too large」，前端只会显示「连不上 mini」（server.js:190、218）", "客户端拿到的是连接错误", async () => {
  await withServer({}, async (srv) => {
    const body = JSON.stringify({ text: "y".repeat(1_100_000) });
    let r;
    try {
      r = await request(srv.port, { method: "POST", path: `/type?t=${srv.token}`, body });
    } catch (e) {
      assert.fail(`客户端拿到的是连接错误 ${e.code}，不是 400`);
    }
    assert.deepEqual([r.status, r.json], [400, { error: "body too large" }]);
  });
});

knownBug("服务所在目录的路径里有双引号时，/type 生成的 AppleScript 字符串被截断（server.js:120，路径未转义）", "路径没有转义", async () => {
  await withServer({ dirName: 'phone "remote"' }, async (srv) => {
    const r = await post(srv, "/type", { text: "hi" });
    assert.equal(r.status, 200);
    const call = srv.callsOf("osascript")[0];
    const script = call.args[1];
    // 修好后应当把 " 和 \ 转义，AppleScript 读到的仍是同一个路径
    const escaped = call.clipFile.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    assert.ok(call.clipFile.startsWith(srv.dir + path.sep), call.clipFile);
    assert.equal(script, `set the clipboard to (read POSIX file "${escaped}" as «class utf8»)`, "AppleScript 里的路径没有转义");
  });
});
