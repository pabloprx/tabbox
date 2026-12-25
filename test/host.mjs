// tabbox-host for real: installs it with the public script, uses it, and tries to get out of it. Throwaway computer only: it writes to ~/.ssh and ~/.tabbox.
// BASE: the site. TABBOX_RELEASES: where the programs are.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile), BASE = process.env.BASE ?? "http://localhost:8790", WIN = process.platform === "win32";
const env = { ...process.env, TABBOX_URL: BASE, LEND_TEST: "secret-value-1234567890" };
const sh = async (c, more = {}) => { try { return (await run("bash", ["-c", c], { env: { ...env, ...more }, maxBuffer: 1 << 26, timeout: WIN ? 280_000 : 90_000, killSignal: "SIGKILL" })).stdout.trim(); } catch (e) { throw Object.assign(new Error(`${c.slice(0, 200)}\n${e.stdout}\n${e.stderr}`), { err: e.stderr, code: e.code }); } };
// A child that stays behind can hold the output open for ever, so a step has its own limit.
const step = async (label, f, limit = WIN ? 600_000 : 200_000) => { const t = performance.now(), r = await Promise.race([f(), new Promise((_, no) => setTimeout(() => no(new Error(`too slow: ${label}`)), limit).unref())]); console.log(`ok ${label}: ${Math.round(performance.now() - t)} ms${r ? `  ${r}` : ""}`); return r; };
const until = async (f, ms, what) => { for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 500))) { if (await f().catch(() => false)) return; if (Date.now() > end) throw new Error(`waited for: ${what}`); } };
const tb = `node ~/.ssh/tab-ssh.mjs`, host = WIN ? "~/.tabbox/tabbox-host.exe" : "~/.local/bin/tabbox-host";
const list = () => sh(`${tb} list`);

try {
  await sh(`curl -fsSL ${BASE}/setup | sh; rm -f ~/.ssh/tabbox.pool ~/.ssh/tabbox.known ~/.ssh/tabbox.direct`);
  const invited = await sh(`${tb} invite`), link = invited.match(/^http\S+#pool\S+$/m)[0];
  await step("install and join", async () => {
    // The output is shown as it comes: this is the slow part.
    const live = (cmd, args) => new Promise((ok, no) => spawn(cmd, args, { env, stdio: ["ignore", "inherit", "inherit"], timeout: 600_000 }).on("exit", (c, s) => (c === 0 ? ok() : no(new Error(`join: ${c ?? s}`)))));
    await (WIN
      ? live("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& ([scriptblock]::Create((irm ${BASE}/host.ps1))) '${link}' cpus=2 mem=2048 boxes=2 battery=yes -y; exit $LASTEXITCODE`])
      : live("bash", ["-c", `curl -fsSL ${BASE}/host | sh -s -- '${link}' cpus=2 mem=2048 boxes=2 -y`]));
  }, 700_000);
  await step("in the cloud, at full speed", () => until(async () => /online +\S+\.tab +2 CPUs, 2048 MB, \d+% busy, full speed$/m.test(await list()), 40_000, "the host in the list"));
  const name = (await list()).match(/(\S+)\.tab/)[1], ssh = `ssh ${name}.tab`;
  await step("a stranger at the relay cannot start it", async () => {
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/box/${name}/ssh`);
    await new Promise((ok, no) => { ws.onopen = () => ws.send(Buffer.from("SSH-2.0-stranger\r\n")); ws.onclose = ok; ws.onmessage = (e) => typeof e.data !== "string" && no(new Error("an answer")); });
    assert.match(await sh(`${host} status`), new RegExp(`${name} +off `));
  });
  await step("from off to a command", async () => { assert.equal(await sh(`${ssh} hostname`), name); });
  await step("a message that is too big ends only its own connection", async () => {
    const other = sh(`TABBOX_DIRECT=no ssh -o ControlPath=none ${name}.tab 'sleep 6; echo still here'`);
    await new Promise((r) => setTimeout(r, 4000));
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/box/${name}/ssh`);
    await new Promise((ok) => { ws.onopen = () => ws.send(Buffer.alloc(300_000)); ws.onclose = ok; });
    assert.equal(await other, "still here");
  });
  await step("run", async () => { assert.equal(await sh(`${tb} run nproc 2>/dev/null`), "2"); });
  await step("map: 60 jobs in order", async () => { assert.equal(await sh(`seq 60 | ${tb} map 'expr {} + {}' 2>/dev/null`), Array.from({ length: 60 }, (_, i) => (i + 1) * 2).join("\n")); });
  await step("what is in it", () => sh(`${ssh} 'node -v; python3 -V; gcc -dumpversion; git --version; df -h / | tail -1' | paste -sd, -`));
  for (const [how, more] of [["direct", {}], ["relay", { TABBOX_DIRECT: "no" }]]) {
    await step(`${how}: 3 new connections`, async () => { for (let i = 0; i < 3; i++) await sh(`ssh -o ControlPath=none ${name}.tab true`, more); });
    await step(`${how}: 32 MB in, the same bytes back`, async () => { assert.equal((await sh(`head -c 32000000 /dev/zero | ssh -o ControlPath=none ${name}.tab sha256sum`, more)).slice(0, 64), (await sh("head -c 32000000 /dev/zero | sha256sum")).slice(0, 64)); });
  }
  await step("the keys are agreed with a post-quantum method", async () => { assert.match(await sh(`ssh -v -o ControlPath=none ${name}.tab true 2>&1`), /kex: algorithm: (mlkem|sntrup)/); });

  // --- Getting out of it
  const port = await new Promise((ok) => { const s = createServer((c) => c.end("in")).listen(0, "0.0.0.0", () => { s.unref(); ok(s.address().port); }); });
  const mine = Object.values(networkInterfaces()).flat().filter((a) => a.family === "IPv4").map((a) => a.address);
  await step("it cannot reach this computer, its network or the metadata of a cloud", async () => {
    for (const ip of mine) await new Promise((ok, no) => connect(port, ip).on("data", ok).on("error", no)); // the listener is really open
    const targets = [...mine.map((ip) => [ip, port]), ["host.docker.internal", port], ["$(ip route | awk '/default/{print $3}')", port], ["169.254.169.254", 80], ["168.63.129.16", 80], ["192.168.1.1", 80], ["10.0.0.1", 80], ["100.100.100.100", 80]];
    const o = await sh(`${ssh} '${targets.map(([ip, p]) => `(timeout 3 bash -c "echo > /dev/tcp/${ip}/${p}") 2>/dev/null && echo "OPEN ${ip}"`).join("; ")}; true'`);
    assert.equal(o, "");
    return `${targets.length} targets`;
  });
  await step("it reaches the internet", async () => { assert.match(await sh(`${ssh} 'curl -sSI https://github.com | head -1; npm view is-odd version'`), /200[\s\S]*\d+\.\d+/); });
  await step("no files of this computer in it", async () => { assert.equal(await sh(`${ssh} 'mount | grep -iE " type (virtiofs|9p|drvfs|fuse)" | grep -v fusectl; ls -d /mnt/c /Users /host 2>/dev/null; true'`), ""); });
  await step("another SSH key does not get in", async () => {
    const d = mkdtempSync(join(tmpdir(), "k")).replaceAll("\\", "/");
    await sh(`ssh-keygen -q -t ed25519 -N '' -f ${d}/k`);
    await assert.rejects(sh(`ssh -F none -i ${d}/k -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ProxyCommand="node ~/.ssh/tab-ssh.mjs ${name}" root@${name}.tab true`), /Permission denied/);
  });
  const near = JSON.parse(readFileSync(join(homedir(), ".ssh/tabbox.direct"), "utf8"))[name][0].split(":");
  await step("the open port says nothing to a stranger, and hangs up", async () => {
    const heard = await Promise.all(["", "SSH-2.0-x\r\n", `TABBOX1 ${Buffer.from(JSON.stringify({ do: "ssh", name, at: Date.now(), nonce: "0123456789abcdef" })).toString("base64")} ${Buffer.alloc(64).toString("base64")}\n`, "GET / HTTP/1.1\r\n\r\n"].map((say) => new Promise((ok) => {
      let got = "";
      const s = connect(Number(near[1]), near[0], () => say && s.write(say));
      s.on("data", (b) => { got += b; }).on("error", () => {}).on("close", () => ok(got));
    })));
    assert.deepEqual(heard, ["", "", "", ""]);
  });
  await step("a changed device is not used", async () => {
    const d = mkdtempSync(join(tmpdir(), "h"));
    cpSync(join(homedir(), ".ssh"), join(d, ".ssh"), { recursive: true, filter: (f) => !/cm-/.test(f) });
    const f = join(d, ".ssh/tabbox.pool");
    writeFileSync(f, readFileSync(f, "utf8").replace(/\n\w+\n/, `\n${"a".repeat(32)}\n`));
    assert.match(await sh(`node ~/.ssh/tab-ssh.mjs list`.replace("~", homedir().replaceAll("\\", "/")), { HOME: d, USERPROFILE: d }), /NOT USED/);
  });

  // --- What the owner of the computer decides
  await step("pause stops the work at once, continue goes on with it", async () => {
    const from = performance.now();
    await sh(`${ssh} 'nohup sh -c "while :; do echo >> /tmp/t; sleep 0.2; done" >/dev/null 2>&1 & echo $! > /tmp/pid'`);
    await sh(`${host} pause`);
    await until(async () => /paused/.test(await list()), 10_000, "paused in the list");
    await assert.rejects(sh(`${tb} run true`), /no device is online/);
    await sh("sleep 4"); // nothing in it may move now
    await sh(`${host} continue`);
    await until(async () => /% busy/.test(await list()), 10_000, "shared again");
    // It writes a line each 0.2 s. While it is frozen, none.
    const lines = Number(await sh(`${ssh} 'wc -l < /tmp/t'`)), all = (performance.now() - from) / 1000;
    assert.ok(lines * 0.2 < all - 3, `it worked during the pause: ${lines} lines in ${all} s`);
    assert.equal(await sh(`${ssh} 'kill -0 $(cat /tmp/pid) && echo alive; kill $(cat /tmp/pid)'`), "alive");
  });
  await step("a lent key works for its site only, and the machine never sees it", async () => {
    await sh(`${host} lend LEND_TEST httpbingo.org; ssh -O exit ${name}.tab 2>/dev/null; sleep 1; ${host} set idle=10s`);
    await until(async () => / off /.test(await sh(`${host} status`)), 60_000, "the machine is off when idle");
    const o = await sh(`${ssh} 'echo "$LEND_TEST"; curl -s -H "X-Key: $LEND_TEST" https://httpbingo.org/headers; curl -s -H "X-Key: $LEND_TEST" https://postman-echo.com/headers; env; cat /proc/1/environ | tr "\\0" "\\n"'`);
    assert.match(o, /^SMOL_PLACEHOLDER/);
    assert.ok(!o.includes(env.LEND_TEST), "the value is in the machine");
    // Only a site that checks the key can say that it got the real one: an echo of it is masked. Then a new value for the same key.
    const up = async () => Number(await sh(`ssh -o ControlPath=none ${name}.tab 'cut -d. -f1 /proc/uptime'`)), was = await up();
    for (const pw of ["first1", "second2"]) {
      await sh(`${host} lend LEND_TEST httpbingo.org`, { LEND_TEST: Buffer.from(`u:${pw}`).toString("base64") });
      await until(async () => (await sh(`ssh -o ControlPath=none ${name}.tab 'curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Basic $LEND_TEST" https://httpbingo.org/basic-auth/u/${pw}'`)) === "200", 60_000, `the key works: ${pw}`);
    }
    assert.ok(await up() > was, "a new value needs no restart");
    await sh(`${host} set idle=10m`);
  });
  await step("a key that is taken back is gone, also from a busy machine", async () => {
    const busy = sh(`ssh -o ControlPath=none ${name}.tab 'while :; do :; done'`).catch(() => "ended");
    await sh(`sleep 2; ${host} unlend LEND_TEST`);
    assert.equal(await busy, "ended");
    await until(async () => (await sh(`ssh -o ControlPath=none ${name}.tab 'echo "[$LEND_TEST]"'`)) === "[]", 60_000, "no key");
  });
  await step("the machine dies: the next command starts it again", async () => {
    const f = join(homedir(), ".tabbox"), exe = WIN ? "smolvm" : "smolvm";
    assert.ok(existsSync(f));
    await sh(WIN ? `taskkill //F //IM ${exe}.exe` : `pkill -9 -f '^[^ ]*${exe}'`).catch(() => {});
    await until(async () => (await sh(`ssh -o ControlPath=none ${name}.tab echo back`)) === "back", 60_000, "back");
  });
  const box = await step("a new Linux", async () => (await sh(`${tb} box mem=1024 2>/dev/null`)).slice(4));
  await step("two boxes do not see each other; there is a limit", async () => {
    await sh(`ssh ${box} 'echo mine > /root/x'`);
    const b2 = (await sh(`${tb} box mem=1024 2>/dev/null`)).slice(4);
    assert.equal(await sh(`ssh ${b2} 'ls /root/x 2>/dev/null; true'`), "");
    await assert.rejects(sh(`${tb} box mem=512`), /allows 2 boxes/);
    await sh(`${tb} box rm ${b2}`);
  });
  await step("many orders at once do not pass the limit", async () => {
    await sh(`${tb} box rm ${box}`);
    const got = (await Promise.allSettled(Array.from({ length: 6 }, () => sh(`${tb} box mem=512`)))).filter((x) => x.status === "fulfilled").map((x) => x.value.match(/box-\w+/)[0]);
    assert.equal(got.length, 2);
    await Promise.all(got.map((b) => sh(`${tb} box rm ${b}`)));
    return got.join(" ");
  });
  await step("box rm", async () => { const b = (await sh(`${tb} box mem=512 2>/dev/null`)).slice(4); await sh(`${tb} box rm ${b}`); await until(async () => !(await list()).includes("box-"), 15_000, "no boxes"); });
  await step("once", async () => { assert.equal(await sh(`${tb} once 'echo hi; exit 3' 2>/dev/null; echo $?`), "hi\n3"); await until(async () => !(await list()).includes("box-"), 15_000, "no boxes"); });
  await step("the time is over: offline; more time: back", async () => {
    await sh(`${host} set for=1m`);
    await until(async () => !/online/.test(await list().catch(() => "")), 90_000, "offline");
    await until(async () => /the time is over/.test(await sh(`${host} status`)), 5000, "the status says why");
    await assert.rejects(sh(`ssh -o ControlPath=none ${name}.tab true`)); // the direct way too
    await sh(`${host} set for=20h`);
    await until(async () => (await sh(`ssh -o ControlPath=none ${name}.tab echo back`)) === "back", 40_000, "back");
  });
  await step("leave deletes everything", async () => {
    await sh(`${host} leave`);
    for (const f of ["config.json", "state", "keys", "machines.json", "base.smolmachine"]) assert.ok(!existsSync(join(homedir(), ".tabbox", f)), f);
    await until(async () => !/online/.test(await list().catch(() => "")), 20_000, "offline");
    const left = WIN ? await sh(`tasklist | grep -ci -e smolvm -e tabbox-host || true`) : await sh(`pgrep -fc '[s]molvm-bin|[t]abbox-host run' || true`);
    assert.equal(left, "0");
  });
  console.log("PASS");
  process.exit(0);
} catch (e) {
  console.log("FAIL", e.message);
  console.log(await sh(`cat ~/.tabbox/log; cat ~/.tabbox/status.json`).catch(() => "no log"));
  process.exit(1);
}
