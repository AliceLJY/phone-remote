// /launch：只认 APPS 白名单；启动脚本的每个字符都来自常量（APPS 表和 LAUNCH_CWD），
// 不来自请求体。LAUNCH_CWD 里有引号、$()、分号也必须被当成一个普通路径。
"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const { startServer, post } = require("./helpers/harness");

const mode = (p) => fs.statSync(p).mode & 0o777;

async function withServer(opts, fn) {
  const srv = await startServer(opts);
  try { await fn(srv); } finally { await srv.stop(); }
}

test("白名单外和原型链上的 app 一律 400，不调 open、不写启动脚本", async () => {
  await withServer({}, async (srv) => {
    for (const app of ["nope", "__proto__", "constructor", "toString", "hasOwnProperty", "", "claude", "cc;id"]) {
      const r = await post(srv, "/launch", { app });
      assert.equal(r.status, 400, JSON.stringify(app));
      assert.equal(r.json.error, "unknown app: " + app);
    }
    for (const body of [{}, { app: null }, { app: 1 }]) {
      assert.equal((await post(srv, "/launch", body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(srv.callsOf("open"), []);
    assert.equal(fs.existsSync(path.join(srv.dir, ".launch.command")), false);
  });
});

test("cc：写出固定内容的启动脚本（0700），交给 open -a Terminal", async () => {
  await withServer({ env: { LAUNCH_CWD: "/srv/work" } }, async (srv) => {
    const r = await post(srv, "/launch", { app: "cc", cmd: "rm -rf ~", label: "x" });
    assert.deepEqual([r.status, r.json], [200, { ok: true, launched: "Claude Code" }]);
    const file = path.join(srv.dir, ".launch.command");
    const calls = srv.callsOf("open");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["-a", "Terminal", file]);
    assert.equal(
      calls[0].launch,
      "#!/bin/zsh\ncd '/srv/work' || exit 1\nosascript -e 'tell application \"Terminal\" to activate' >/dev/null 2>&1\nexec claude\n",
    );
    assert.equal(mode(file), 0o700);
  });
});

test("kimi 用写死的全路径；没设 LAUNCH_CWD 时进 HOME；旧的 0644 脚本被收回到 0700", async () => {
  await withServer({ prepare: (dir) => fs.writeFileSync(path.join(dir, ".launch.command"), "old", { mode: 0o644 }) }, async (srv) => {
    const r = await post(srv, "/launch", { app: "kimi" });
    assert.deepEqual(r.json, { ok: true, launched: "Kimi" });
    const script = srv.callsOf("open")[0].launch;
    const home = path.join(srv.root, "home");
    assert.equal(script.split("\n")[1], `cd '${home}' || exit 1`);
    assert.equal(script.split("\n")[3], "exec $HOME/.kimi-code/bin/kimi");
    assert.equal(mode(path.join(srv.dir, ".launch.command")), 0o700);
  });
});

test("LAUNCH_CWD 里的单引号、$()、分号被整体当成一个路径（shell 转义正确）", async () => {
  // 标记文件放在每次新建的临时目录里：转义一旦出错，touch 会真的建出它
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-remote-marker-"));
  const marker = path.join(markerDir, "pwned");
  const evil = `/srv/a b'; touch ${marker}; echo '$(id)\`id\`"x`;
  after(() => fs.rmSync(markerDir, { recursive: true, force: true }));
  await withServer({ env: { LAUNCH_CWD: evil } }, async (srv) => {
    assert.equal((await post(srv, "/launch", { app: "codex" })).status, 200);
    const script = srv.callsOf("open")[0].launch;
    const cdLine = script.split("\n")[1];
    const m = /^cd (.*) \|\| exit 1$/.exec(cdLine);
    assert.ok(m, cdLine);
    // 让真的 shell 解析这段被引起来的参数，应当原样得到 LAUNCH_CWD
    const parsed = execFileSync("sh", ["-c", `printf %s ${m[1]}`], { encoding: "utf8" });
    assert.equal(parsed, evil);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(script.split("\n")[3], "exec codex");
  });
});

test("open 失败时回 500，带回报错", async () => {
  // 用一个会失败的 open 替身：把 bin/open 换成直接退出 1 的脚本
  await withServer({}, async (srv) => {
    const openStub = path.join(srv.root, "bin", "open");
    fs.writeFileSync(openStub, "#!/bin/sh\necho 'LSOpenURLsWithRole() failed' >&2\nexit 1\n", { mode: 0o755 });
    const r = await post(srv, "/launch", { app: "cc" });
    assert.equal(r.status, 500);
    assert.equal(r.json.error, "LSOpenURLsWithRole() failed");
    assert.ok(srv.alive());
  });
});
