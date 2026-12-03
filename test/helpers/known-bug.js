// 钉住疑似 bug，效果同 test.failing：
//   - 测试体按「修好之后应有的行为」写断言；
//   - 现在断言失败 → 这条记为通过（bug 还在，被钉住了）；
//   - 哪天断言通过了 → 这条变红，提醒把 knownBug 改回普通 test。
// node:test 在 Node 22 没有 test.failing，所以自己包一层。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");

function knownBug(name, fn) {
  return test(`[疑似 bug] ${name}`, async (t) => {
    let err;
    try { await fn(t); } catch (e) { err = e; }
    if (!err) assert.fail("这条疑似 bug 的断言已经通过，看起来修好了：请把 knownBug 改回普通 test");
    t.diagnostic("仍按预期失败：" + String(err.message).split("\n")[0]);
  });
}

module.exports = { knownBug };
