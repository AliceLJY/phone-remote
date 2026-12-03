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
before(async () => { srv = await startServer(); });
after(async () => { await srv.stop(); });

const osa = () => srv.callsOf("osascript");
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 每条请求用自己的中转文件：服务目录下的 .clip-<随机 hex>.tmp
const assertPasteArgs = (args, dir) => {
  assert.equal(args.length, 4);
  assert.equal(args[0], "-e");
  assert.match(args[1], new RegExp(`^set the clipboard to \\(read POSIX file "${reEsc(dir)}/\\.clip-[0-9a-f]+\\.tmp" as «class utf8»\\)$`));
  assert.deepEqual(args.slice(2), ["-e", 'tell application "System Events" to keystroke "v" using command down']);
};
const clipLeftovers = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith(".clip"));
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
    assert.equal(c.clipMode, 0o600, "中转文件权限 0600");
    assertPasteArgs(c.args, srv.dir);
  }
  const files = new Set(osa().map((c) => c.clipFile).filter(Boolean));
  assert.equal(files.size, texts.length, "每条请求用自己的中转文件");
  assert.deepEqual(clipLeftovers(srv.dir), [], "用完删掉");
});

test("enter: true 时先粘贴、再单独发回车", async () => {
  const n = osa().length;
  const r = await post(srv, "/type", { text: "ls -la", enter: true });
  assert.equal(r.status, 200);
  const calls = osa().slice(n);
  assert.equal(calls.length, 2);
  assertPasteArgs(calls[0].args, srv.dir);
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
  assert.deepEqual(clipLeftovers(srv.dir), []);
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
    assert.deepEqual(clipLeftovers(s2.dir), [], "粘贴失败也要删掉中转文件");
  } finally { await s2.stop(); }
});
