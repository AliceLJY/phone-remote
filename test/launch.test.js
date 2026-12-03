// /launch：只认 APPS 白名单；启动脚本的每个字符都来自常量（APPS 表、LAUNCH_CWD、服务自己生成的脚本路径），
// 不来自请求体。LAUNCH_CWD 里有引号、$()、分号也必须被当成一个普通路径。
// 每次 /launch 写自己的随机脚本文件；旧脚本按年龄清理，刚写出、终端还没读的不能被删。
"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const { startServer, post } = require("./helpers/harness");

const mode = (p) => fs.statSync(p).mode & 0o777;
const SCRIPT_RE = /^\.launch-[0-9a-f]{16}\.command$/;
const scripts = (dir) => fs.readdirSync(dir).filter((f) => SCRIPT_RE.test(f)).sort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ELEVEN_MIN_AGO = () => new Date(Date.now() - 11 * 60 * 1000);
const ONE_MIN_AGO = () => new Date(Date.now() - 60 * 1000);
const fakeName = (c) => `.launch-${c.repeat(16)}.command`;

// 在服务目录里放一个文件并把它的修改时间拨到 when
function plant(dir, name, when, content = "old") {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, { mode: 0o700 });
  fs.utimesSync(p, when, when);
  return p;
}

async function withServer(opts, fn) {
  const srv = await startServer(opts);
  try { await fn(srv); } finally { await srv.stop(); }
}

// 等后台「Terminal」读完 n 个脚本
async function terminalReads(srv, n) {
  for (let i = 0; i < 100; i++) {
    const reads = srv.callsOf("terminal-read");
    if (reads.length >= n) return reads;
    await sleep(50);
  }
  throw new Error(`等不到 ${n} 次终端读取：` + JSON.stringify(srv.callsOf("terminal-read")));
}

const expectedScript = (file, cwd, cmd) =>
  `#!/bin/zsh\nrm -f -- '${file}'\ncd '${cwd}' || exit 1\nosascript -e 'tell application "Terminal" to activate' >/dev/null 2>&1\nexec ${cmd}\n`;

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
    assert.deepEqual(fs.readdirSync(srv.dir).filter((f) => f.startsWith(".launch")), []);
  });
});

test("cc：写出自己的随机启动脚本（0700，开头先删掉自己），交给 open -a Terminal", async () => {
  await withServer({ env: { LAUNCH_CWD: "/srv/work" } }, async (srv) => {
    const r = await post(srv, "/launch", { app: "cc", cmd: "rm -rf ~", label: "x" });
    assert.deepEqual([r.status, r.json], [200, { ok: true, launched: "Claude Code" }]);
    const calls = srv.callsOf("open");
    assert.equal(calls.length, 1);
    const file = calls[0].launchFile;
    assert.equal(path.dirname(file), srv.dir);
    assert.match(path.basename(file), SCRIPT_RE);
    assert.deepEqual(calls[0].args, ["-a", "Terminal", file]);
    assert.equal(calls[0].launch, expectedScript(file, "/srv/work", "claude"));
    assert.equal(calls[0].launchMode, 0o700);
    // open 返回之后服务端不删它：留给终端去读
    assert.deepEqual(scripts(srv.dir), [path.basename(file)]);
    assert.equal(mode(file), 0o700);
  });
});

test("每次 /launch 换一个新文件名，不覆盖上一次的脚本", async () => {
  await withServer({}, async (srv) => {
    for (const app of ["cc", "codex", "cc"]) assert.equal((await post(srv, "/launch", { app })).status, 200);
    const files = srv.callsOf("open").map((c) => c.launchFile);
    assert.equal(new Set(files).size, 3, JSON.stringify(files));
    assert.deepEqual(scripts(srv.dir), files.map((f) => path.basename(f)).sort());
    assert.deepEqual(files.map((f) => fs.readFileSync(f, "utf8").split("\n")[4]), ["exec claude", "exec codex", "exec claude"]);
  });
});

test("kimi 用写死的全路径；没设 LAUNCH_CWD 时进 HOME", async () => {
  await withServer({}, async (srv) => {
    const r = await post(srv, "/launch", { app: "kimi" });
    assert.deepEqual(r.json, { ok: true, launched: "Kimi" });
    const script = srv.callsOf("open")[0].launch;
    const home = path.join(srv.root, "home");
    assert.equal(script.split("\n")[2], `cd '${home}' || exit 1`);
    assert.equal(script.split("\n")[4], "exec $HOME/.kimi-code/bin/kimi");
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
    const cdLine = script.split("\n")[2];
    const m = /^cd (.*) \|\| exit 1$/.exec(cdLine);
    assert.ok(m, cdLine);
    // 让真的 shell 解析这段被引起来的参数，应当原样得到 LAUNCH_CWD
    const parsed = execFileSync("sh", ["-c", `printf %s ${m[1]}`], { encoding: "utf8" });
    assert.equal(parsed, evil);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(script.split("\n")[4], "exec codex");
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

test("两次并发的 /launch：终端在 open 返回之后才读，各自读到各自的命令", async () => {
  await withServer({ env: { STUB_OPEN_READ_DELAY_MS: "300" } }, async (srv) => {
    const [a, b] = await Promise.all([post(srv, "/launch", { app: "cc" }), post(srv, "/launch", { app: "codex" })]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    const opened = srv.callsOf("open");
    assert.equal(opened.length, 2);
    const reads = await terminalReads(srv, 2);
    const execLine = (c) => (c && (/^exec .*$/m.exec(c) || [null])[0]);
    const got = reads.map((r) => execLine(r.content)).sort();
    assert.deepEqual(got, ["exec claude", "exec codex"], "终端读到的命令被另一次 /launch 覆盖了");
    const files = opened.map((c) => c.launchFile);
    assert.equal(new Set(files).size, 2, "两次 /launch 交给 open 的是同一个文件：" + JSON.stringify(files));
    // 每个文件被读到的，正是 open 时交给它的那条命令
    assert.deepEqual(
      reads.map((r) => [r.file, r.content]).sort(),
      opened.map((c) => [c.launchFile, c.launch]).sort(),
    );
  });
});

test("/launch 时清掉超过 10 分钟的旧脚本，不碰刚写出的、别的文件和其他名字", async () => {
  await withServer({ env: { STUB_OPEN_READ_DELAY_MS: "300" } }, async (srv) => {
    // 服务起来之后再放，避开启动时那次清理
    const old = plant(srv.dir, fakeName("a"), ELEVEN_MIN_AGO());
    const legacy = plant(srv.dir, ".launch.command", ELEVEN_MIN_AGO());
    const young = plant(srv.dir, fakeName("b"), ONE_MIN_AGO(), "young");
    const keep = [
      plant(srv.dir, ".launch-xyz.command", ELEVEN_MIN_AGO()),
      plant(srv.dir, `${fakeName("c")}.bak`, ELEVEN_MIN_AGO()),
      plant(srv.dir, "notes.command", ELEVEN_MIN_AGO()),
      plant(srv.dir, ".clip-0000.tmp", ELEVEN_MIN_AGO()),
    ];
    assert.equal((await post(srv, "/launch", { app: "cc" })).status, 200);
    // 第二次 /launch 的清理发生在第一次的终端读取之前
    assert.equal((await post(srv, "/launch", { app: "codex" })).status, 200);
    assert.equal(fs.existsSync(old), false, "超时的旧脚本应被清掉");
    assert.equal(fs.existsSync(legacy), false, "老版本留下的 .launch.command 超时也应清掉");
    assert.equal(fs.readFileSync(young, "utf8"), "young", "没超时的脚本不能动");
    for (const p of keep) assert.ok(fs.existsSync(p), "不该碰：" + path.basename(p));
    assert.ok(fs.existsSync(path.join(srv.dir, ".token")));
    const reads = await terminalReads(srv, 2);
    assert.deepEqual(reads.map((r) => r.content === null), [false, false], "刚写出的脚本在终端读之前被删了");
  });
});

test("服务启动时清掉上次留下的超时脚本，没超时的留着", async () => {
  let old, legacy, young, other;
  await withServer({
    prepare: (dir) => {
      old = plant(dir, fakeName("d"), ELEVEN_MIN_AGO());
      legacy = plant(dir, ".launch.command", ELEVEN_MIN_AGO());
      young = plant(dir, fakeName("e"), ONE_MIN_AGO());
      other = plant(dir, "keep.command", ELEVEN_MIN_AGO());
    },
  }, async (srv) => {
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(legacy), false);
    assert.ok(fs.existsSync(young));
    assert.ok(fs.existsSync(other));
    assert.deepEqual(srv.callsOf("open"), []);
  });
});

test("脚本运行时只删它自己（目录名带空格和引号也转义对），然后照常 cd、exec", async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phone-remote-cwd-")));
  after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await withServer({ dirName: `app dir 'q' $x`, env: { LAUNCH_CWD: cwd } }, async (srv) => {
    assert.equal((await post(srv, "/launch", { app: "codex" })).status, 200);
    const file = srv.callsOf("open")[0].launchFile;
    const sibling = plant(srv.dir, fakeName("f"), new Date(), "sibling");
    // 替身 codex：记下自己在哪个目录被拉起。PATH 里替身目录排第一，真的 codex（如果有）轮不到。
    const bin = path.join(srv.root, "bin");
    const ran = path.join(srv.root, "codex-ran");
    fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\npwd > ${JSON.stringify(ran)}\n`, { mode: 0o755 });
    // CI 的 Linux 上不一定有 zsh，用 sh 跑；脚本里没有 zsh 专有语法
    execFileSync("sh", [file], {
      env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: path.join(srv.root, "home"), STUB_LOG: path.join(srv.root, "calls.jsonl") },
      stdio: "ignore",
    });
    assert.equal(fs.existsSync(file), false, "脚本没删掉自己");
    assert.equal(fs.readFileSync(sibling, "utf8"), "sibling", "脚本删到了别的文件");
    assert.equal(fs.readFileSync(ran, "utf8").trim(), cwd, "脚本删完自己后没有照常 cd 并 exec");
    assert.ok(fs.existsSync(path.join(srv.dir, "server.js")));
  });
});
