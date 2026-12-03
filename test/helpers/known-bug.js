// 钉住疑似 bug，效果同 test.failing，但只认预期的失败原因：
//   - 测试体按「修好之后应有的行为」写断言；
//   - 现在以预期的原因失败 → 这条记为通过（bug 还在，被钉住了）；
//   - 以别的原因失败（harness 起不来、断言写错……）→ 原样抛出，测试变红；
//   - 哪天断言通过了 → 这条变红，提醒把 knownBug 改回普通 test。
// expected：错误消息里应出现的片段（字符串）、匹配消息的正则，或错误类型（构造函数）。
// node:test 在 Node 22 没有 test.failing，所以自己包一层。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");

function matches(err, expected) {
  const msg = String(err && err.message);
  if (typeof expected === "string") return msg.includes(expected);
  if (expected instanceof RegExp) return expected.test(msg);
  if (typeof expected === "function") return err instanceof expected;
  throw new TypeError("knownBug 的 expected 必须是字符串、正则或错误类型");
}

function knownBug(name, expected, fn) {
  return test(`[疑似 bug] ${name}`, async (t) => {
    let err;
    try { await fn(t); } catch (e) { err = e; }
    if (!err) assert.fail("这条疑似 bug 的断言已经通过，看起来修好了：请把 knownBug 改回普通 test");
    if (!matches(err, expected)) throw err;
    t.diagnostic("仍按预期失败：" + String(err.message).split("\n")[0]);
  });
}

module.exports = { knownBug };
