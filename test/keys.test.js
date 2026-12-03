// /key：只认 KEYS 白名单里的名字，原型链上的键（__proto__、constructor ...）不能混进来；
// 认得的名字翻译成固定的 AppleScript，交给 osascript。
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, post } = require("./helpers/harness");

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.stop(); });

const osaCalls = () => srv.callsOf("osascript");

test("白名单外和原型链上的名字一律 400，不调 osascript", async () => {
  const before = osaCalls().length;
  const bad = ["nope", "__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "", "ENTER", "enter ", "ctrl-c; rm -rf ~"];
  for (const action of bad) {
    const r = await post(srv, "/key", { action });
    assert.equal(r.status, 400, JSON.stringify(action));
    assert.equal(r.json.error, "unknown action: " + action);
  }
  for (const body of [{}, { action: null }, { action: 13 }, { action: {} }]) {
    const r = await post(srv, "/key", body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(osaCalls().length, before);
});

test("认得的名字生成固定的 AppleScript", async () => {
  const cases = [
    ["enter", 'tell application "System Events" to key code 36'],
    ["up", 'tell application "System Events" to key code 126'],
    ["ctrl-c", 'tell application "System Events" to keystroke "c" using {control down}'],
    ["cmd-shift-z", 'tell application "System Events" to keystroke "z" using {command down, shift down}'],
    ["cmd-tab", 'tell application "System Events" to key code 48 using {command down}'],
    ["opt-left", 'tell application "System Events" to key code 123 using {option down}'],
  ];
  for (const [action, script] of cases) {
    const n = osaCalls().length;
    const r = await post(srv, "/key", { action });
    assert.deepEqual([r.status, r.json], [200, { ok: true }], action);
    const calls = osaCalls();
    assert.equal(calls.length, n + 1, action);
    assert.deepEqual(calls.at(-1).args, ["-e", script], action);
  }
});

test("osascript 失败（比如没给辅助功能权限）时回 500，把报错原样带回", async () => {
  const s2 = await startServer({ env: { STUB_OSA_FAIL: "execution error: not allowed to send keystrokes. (-1719)" } });
  try {
    const r = await post(s2, "/key", { action: "enter" });
    assert.equal(r.status, 500);
    assert.equal(r.json.error, "execution error: not allowed to send keystrokes. (-1719)");
    assert.ok(s2.alive());
  } finally { await s2.stop(); }
});
