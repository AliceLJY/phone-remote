// .token 的生成与复用：没有、空的、过短的都要重新生成 32 位 hex 并收紧到 0600；
// 够长的原样复用（去首尾空白），重启后不变。空 token 一旦被接受，?t= 就能直接通过校验。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { startServer, post } = require("./helpers/harness");

const mode = (p) => fs.statSync(p).mode & 0o777;

async function withServer(opts, fn) {
  const srv = await startServer(opts);
  try { await fn(srv); } finally { await srv.stop(); }
}

test("没有 .token：生成 32 位小写 hex，权限 0600，并打印在手机地址里", async () => {
  await withServer({}, async (srv) => {
    assert.match(srv.token, /^[0-9a-f]{32}$/);
    assert.equal(mode(srv.tokenPath), 0o600);
    assert.ok(srv.stdout.includes(`?t=${srv.token}`), srv.stdout);
  });
});

test("空的 .token（0644）：重新生成，权限收紧到 0600，空 t 不能通过", async () => {
  await withServer({ token: "", tokenMode: 0o644 }, async (srv) => {
    assert.match(srv.token, /^[0-9a-f]{32}$/);
    assert.equal(mode(srv.tokenPath), 0o600);
    const r = await post(srv, "/key", { action: "enter" }, "");
    assert.equal(r.status, 401);
  });
});

test("只有空白的 .token 视同空的", async () => {
  await withServer({ token: "   \n\t  \n", tokenMode: 0o644 }, async (srv) => {
    assert.match(srv.token, /^[0-9a-f]{32}$/);
    assert.equal(mode(srv.tokenPath), 0o600);
  });
});

test("长度边界：15 个字符重新生成，16 个字符原样复用", async () => {
  await withServer({ token: "a".repeat(15) }, async (srv) => {
    assert.notEqual(srv.token, "a".repeat(15));
    assert.match(srv.token, /^[0-9a-f]{32}$/);
    const r = await post(srv, "/key", { action: "enter" }, "a".repeat(15));
    assert.equal(r.status, 401, "过短的旧 token 不能再用");
  });
  await withServer({ token: "b".repeat(16) }, async (srv) => {
    assert.equal(srv.token, "b".repeat(16));
    const r = await post(srv, "/key", { action: "enter" }, "b".repeat(16));
    assert.equal(r.status, 200);
  });
});

test("已有的 token 去掉首尾空白后复用；带换行的原值不能用", async () => {
  const tok = "0123456789abcdef0123456789abcdef";
  await withServer({ token: `  ${tok}\n` }, async (srv) => {
    assert.equal(srv.token, tok);
    assert.equal((await post(srv, "/key", { action: "enter" }, tok)).status, 200);
    assert.equal((await post(srv, "/key", { action: "enter" }, `${tok}\n`)).status, 401);
    assert.ok(srv.stdout.includes(`?t=${tok}`));
  });
});
