// /type：文本只经临时文件中转，绝不拼进 osascript 的脚本参数里；
// 中转文件按字节原样写入、权限 0600；enter 在粘贴之后单独发。
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { startServer, request, post } = require("./helpers/harness");

const mode = (p) => fs.statSync(p).mode & 0o777;

let srv;
before(async () => {
  // 预先放一个 0644 的旧中转文件，确认会被收回到 0600
  srv = await startServer({ prepare: (dir) => fs.writeFileSync(path.join(dir, ".clip.tmp"), "old", { mode: 0o644 }) });
});
after(async () => { await srv.stop(); });

const osa = () => srv.callsOf("osascript");
const pasteScript = (dir) => [
  "-e", `set the clipboard to (read POSIX file "${path.join(dir, ".clip.tmp")}" as «class utf8»)`,
  "-e", 'tell application "System Events" to keystroke "v" using command down',
];
const ENTER = ["-e", 'tell application "System Events" to key code 36'];

test("各种难缠的文本：中转文件内容逐字节一致，脚本参数里没有一个字来自用户", async () => {
  const texts = [
    "你好，世界",
    "emoji 👍🏽 和 ‍ 零宽字符",
    '" & do shell script "touch /tmp/pwned" & "',
    "end tell\ntell application \"Finder\" to delete every item of home",
    "反斜杠 \\ 和 \\\" 和 $(id) `id` ; | &&",
    "x".repeat(50_000),
  ];
  for (const text of texts) {
    const n = osa().length;
    const r = await post(srv, "/type", { text });
    assert.deepEqual([r.status, r.json], [200, { ok: true }]);
    const calls = osa();
    assert.equal(calls.length, n + 1, "只粘贴一次，不回车");
    const c = calls.at(-1);
    assert.equal(c.clip, text, "osascript 运行时中转文件里是原文");
    assert.deepEqual(c.args, pasteScript(srv.dir));
  }
  assert.equal(mode(path.join(srv.dir, ".clip.tmp")), 0o600);
});

test("enter: true 时先粘贴、再单独发回车", async () => {
  const n = osa().length;
  const r = await post(srv, "/type", { text: "ls -la", enter: true });
  assert.equal(r.status, 200);
  const calls = osa().slice(n);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, pasteScript(srv.dir));
  assert.deepEqual(calls[1].args, ENTER);
});

test("空文本：只回车时只发回车；什么都没有时什么都不调", async () => {
  let n = osa().length;
  assert.equal((await post(srv, "/type", { text: "", enter: true })).status, 200);
  assert.deepEqual(osa().slice(n).map((c) => c.args), [ENTER]);
  n = osa().length;
  assert.equal((await post(srv, "/type", { text: "" })).status, 200);
  assert.equal((await post(srv, "/type", {})).status, 200);
  assert.equal(osa().length, n);
});

test("text 不是字符串（数字、对象、数组）时不粘贴", async () => {
  const n = osa().length;
  for (const text of [42, { a: 1 }, ["a"], true]) {
    assert.equal((await post(srv, "/type", { text })).status, 200, JSON.stringify(text));
  }
  assert.equal(osa().length, n);
});

test("坏 JSON 回 400，不调 osascript", async () => {
  const n = osa().length;
  const r = await request(srv.port, { method: "POST", path: `/type?t=${srv.token}`, body: '{"text": "a"' });
  assert.equal(r.status, 400);
  assert.equal(osa().length, n);
});

test("超过 1MB 的请求体：不粘贴、不写中转文件，服务照常活着", async () => {
  const before = fs.readFileSync(path.join(srv.dir, ".clip.tmp"), "utf8");
  const n = osa().length;
  const big = JSON.stringify({ text: "y".repeat(1_100_000) });
  let status;
  try {
    status = (await request(srv.port, { method: "POST", path: `/type?t=${srv.token}`, body: big })).status;
  } catch (e) {
    status = e.code; // 服务端 destroy 了连接，客户端可能直接拿到 ECONNRESET/EPIPE
  }
  assert.notEqual(status, 200);
  assert.equal(osa().length, n);
  assert.equal(fs.readFileSync(path.join(srv.dir, ".clip.tmp"), "utf8"), before);
  const h = await request(srv.port, { path: "/health" });
  assert.equal(h.status, 200);
});

test("osascript 粘贴失败时回 500，且不再发回车", async () => {
  const s2 = await startServer({ env: { STUB_OSA_FAIL: "System Events got an error (-25211)" } });
  try {
    const r = await post(s2, "/type", { text: "hi", enter: true });
    assert.equal(r.status, 500);
    assert.equal(r.json.error, "System Events got an error (-25211)");
    assert.equal(s2.callsOf("osascript").length, 1);
  } finally { await s2.stop(); }
});
