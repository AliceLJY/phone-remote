// 鉴权：三个注入接口（/type /key /launch）不带对的 token 一律 401，
// 且 401 时什么都不能发生（不调 osascript/open、不写中转文件、不先解析请求体）。
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { startServer, request, post } = require("./helpers/harness");

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.stop(); });

const ENDPOINTS = [
  ["/type", { text: "hello", enter: true }],
  ["/key", { action: "enter" }],
  ["/launch", { app: "cc" }],
];

test("首页和 /health 不需要 token", async () => {
  const home = await request(srv.port, { path: "/" });
  assert.equal(home.status, 200);
  assert.match(home.headers["content-type"], /text\/html/);
  assert.equal(home.text, fs.readFileSync(path.join(srv.dir, "index.html"), "utf8"));
  const health = await request(srv.port, { path: "/health" });
  assert.deepEqual([health.status, health.json], [200, { ok: true }]);
});

for (const [ep, body] of ENDPOINTS) {
  test(`${ep}：各种错 token 都是 401，且没有任何副作用`, async () => {
    const t = srv.token;
    const flipped = t.slice(0, -1) + (t.at(-1) === "0" ? "1" : "0");
    const bad = [
      ["不带 t", `${ep}`],
      ["t 为空", `${ep}?t=`],
      ["同长度错一位", `${ep}?t=${flipped}`],
      ["少一位（前缀）", `${ep}?t=${t.slice(0, -1)}`],
      ["多一位", `${ep}?t=${t}0`],
      ["大写", `${ep}?t=${t.toUpperCase()}`],
      ["前后带空格", `${ep}?t=%20${t}`],
      ["多个 t，错的在前", `${ep}?t=${flipped}&t=${t}`],
      ["字符数相同的非 ASCII", `${ep}?t=${encodeURIComponent("é".repeat(t.length))}`],
      ["token 放在别的参数名", `${ep}?token=${t}`],
    ];
    for (const [label, p] of bad) {
      const r = await request(srv.port, { method: "POST", path: p, body, headers: { "content-type": "application/json" } });
      assert.equal(r.status, 401, label);
      assert.deepEqual(r.json, { error: "bad token" }, label);
    }
    assert.deepEqual(srv.calls().filter((c) => c.cmd !== "tailscale"), [], "401 时不应调用 osascript/open");
    assert.deepEqual(fs.readdirSync(srv.dir).filter((f) => f.startsWith(".clip")), [], "401 时不应写中转文件");
    assert.equal(fs.existsSync(path.join(srv.dir, ".launch.command")), false, "401 时不应写 .launch.command");
    assert.ok(srv.alive(), "服务不应因错 token 退出");
  });
}

test("token 校验在解析请求体之前：错 token + 坏 JSON 回 401 而不是 400", async () => {
  for (const [ep] of ENDPOINTS) {
    const r = await request(srv.port, { method: "POST", path: `${ep}?t=nope`, body: "{not json" });
    assert.equal(r.status, 401, ep);
  }
});

test("对的 token 能过（作为上面那些 401 的对照）", async () => {
  const r = await post(srv, "/key", { action: "esc" });
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.equal(srv.callsOf("osascript").length, 1);
});

test("GET 方式访问注入接口是 404，不会绕过 token 去执行", async () => {
  for (const [ep] of ENDPOINTS) {
    const r = await request(srv.port, { path: `${ep}?t=${srv.token}` });
    assert.equal(r.status, 404, ep);
  }
  const r = await post(srv, "/nope", {});
  assert.equal(r.status, 404);
});
