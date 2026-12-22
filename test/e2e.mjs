// End to end: a real Chrome tab, the real ssh and scp. BASE=https://... tests a deployed site; default: wrangler dev.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

const run = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), "tabbox-"));
const BASE = process.env.BASE ?? "http://localhost:8790";
// The site's ACCESS_KEY. Local runs always use one, so the lock is tested too.
const KEY = process.env.KEY ?? randomBytes(12).toString("hex");
const children = [];
const cleanup = () => children.forEach((c) => { try { process.kill(-c.pid); } catch {} });
process.on("exit", cleanup);

if (!process.env.BASE) {
  children.push(spawn("npx", ["wrangler", "dev", "--port", "8790", "--var", `ACCESS_KEY:${KEY}`], { detached: true, stdio: ["ignore", "ignore", "inherit"] }));
  for (let i = 0; !(await fetch(BASE).then((r) => r.ok, () => false)); i++) { assert(i < 60, "wrangler dev did not start"); await new Promise((r) => setTimeout(r, 500)); }
}
for (const k of ["good", "bad"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, k)]);
const pub = readFileSync(join(dir, "good.pub"), "utf8").split(" ").slice(0, 2).join(" ");
writeFileSync(join(dir, "tab-ssh.mjs"), await (await fetch(`${BASE}/tab-ssh.mjs`)).text());

const name = `e2e-${randomBytes(6).toString("hex")}`;
const opts = (key = "good") => ["-F", "none", "-i", join(dir, key), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${dir}/kh`,
  "-o", "StrictHostKeyChecking=accept-new", "-o", "LogLevel=ERROR", "-o", `ProxyCommand=node ${dir}/tab-ssh.mjs %h`];
const link = (n, gh = "tester", more = "") => `${BASE}/#name=${n}&gh=${gh}&key=${KEY}${more}`;
const ssh = async (cmd, key, to = name) => (await run("ssh", [...opts(key), `root@${to}.tab`, cmd], { maxBuffer: 1 << 26 })).stdout.trim();
const step = async (label, f) => { const t = performance.now(); const r = await f(); console.log(`ok ${label}: ${Math.round(performance.now() - t)} ms${r ? `  ${r}` : ""}`); return r; };

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome" });
const context = await browser.newContext();
const page = await context.newPage();
page.on("pageerror", (e) => console.log("page error:", e.message));
await context.route("**/keys/*", (r) => r.fulfill({ contentType: "text/plain", body: `${pub}\ncommand="evil" ${pub}\n` }));
const open = async (p = page) => { await p.waitForFunction(() => /shared|not |Could|cannot|stopped/i.test(document.getElementById("state").textContent), null, { timeout: 120_000 }); assert.equal(await p.textContent("#state"), "This tab is shared", await p.textContent("#note")); };

try {
  await page.goto(link(name));
  await page.waitForSelector("#share:visible");
  assert.equal((await (await fetch(`${BASE}/box/${name}`)).json()).online, false);
  assert(await page.isVisible("#share"), "a stranger's link must ask first");
  await step("first start (download, boot, install sshd)", async () => { await page.click("#share"); await open(); return page.textContent("#hostkey"); });
  await step("ssh uname", () => ssh("uname -srm; id -un"));
  await step("only the plain key line was installed", async () => assert.equal(await ssh("grep -c . /root/.ssh/authorized_keys; grep -c evil /root/.ssh/authorized_keys || true"), "1\n0"));
  await step("ssh true x5, one by one", async () => { for (let i = 0; i < 5; i++) await ssh("true"); });
  await step("8 sessions at once", async () => assert.deepEqual(await Promise.all([...Array(8).keys()].map((i) => ssh(`echo ${i}`))), [...Array(8).keys()].map(String)));
  const big = randomBytes(10 << 20);
  writeFileSync(join(dir, "big"), big);
  await step("scp 10 MB up", () => run("scp", [...opts(), join(dir, "big"), `root@${name}.tab:/root/big`]).then(() => {}));
  await step("scp 10 MB down, same bytes", async () => { await run("scp", [...opts(), `root@${name}.tab:/root/big`, join(dir, "back")]); const h = (b) => createHash("sha256").update(b).digest("hex"); assert.equal(h(readFileSync(join(dir, "back"))), h(big)); });
  await step("exit codes pass through", () => assert.rejects(ssh("exit 7"), { code: 7 }));
  await step("apk add python3", () => ssh("apk add -q python3 && python3 -V"));
  await step("port forward to a server in the box", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const p = spawn("ssh", [...opts(), "-L", `${port}:127.0.0.1:8000`, `root@${name}.tab`, "cd /etc && exec python3 -m http.server 8000 --bind 127.0.0.1"], { detached: true, stdio: "ignore" });
    children.push(p);
    let body = "";
    for (let i = 0; i < 60 && !body; i++) { await new Promise((r) => setTimeout(r, 250)); body = await fetch(`http://127.0.0.1:${port}/alpine-release`).then((r) => r.text(), () => ""); }
    p.kill();
    assert.match(body, /^3\.\d+/);
    return `Alpine ${body.trim()}`;
  });
  await step("CPU: python loop", () => ssh(`python3 -c "import time;t=time.time();s=sum(i*i for i in range(3000000));print('3M iterations %.2f s'%(time.time()-t))"`));
  await step("wrong key is refused", () => assert.rejects(ssh("true", "bad"), /Permission denied/));
  await step("another computer cannot take the name", async () => {
    const other = await (await browser.newContext()).newPage();
    await other.goto(BASE);
    const code = await other.evaluate(([n, k]) => new Promise((r) => { const w = new WebSocket(`${location.origin.replace(/^http/, "ws")}/box/${n}/host`, ["tabbox", "x".repeat(32), k]); w.onclose = (e) => r(e.code); }), [name, KEY]);
    assert.equal(code, 4403);
    await other.close();
    assert.equal(await ssh("echo still"), "still");
  });
  await step("without the site key: no page, no sharing, no proxy", async () => {
    const other = await (await browser.newContext()).newPage();
    await other.goto(BASE);
    await other.waitForSelector("#private:visible");
    await other.goto("about:blank");
    await other.goto(`${BASE}/#name=stranger-12345&gh=tester`);
    await other.waitForFunction(() => /not valid/.test(document.getElementById("state").textContent));
    const opened = await other.evaluate(() => Promise.all(["/wisp/", "/wisp/wrongkey/", "/box/stranger-12345/host"].map((p) => new Promise((r) => {
      const w = new WebSocket(location.origin.replace(/^http/, "ws") + p, ["tabbox", "x".repeat(32)]); w.onopen = () => r(true); w.onerror = () => r(false); }))));
    assert.deepEqual(opened, [false, false, false]);
    await other.close();
  });
  await step("same name for another GitHub user: refused; another size: asks again", async () => {
    const other = await context.newPage();
    await other.goto(link(name, "mallory"));
    await other.waitForFunction(() => /belongs to @tester/.test(document.getElementById("note").textContent));
    await other.goto("about:blank");
    await other.goto(link(name, "tester", "&mem=4096"));
    await other.waitForSelector("#share:visible");
    await other.close();
    assert.equal(await ssh("echo still"), "still");
  });
  await step("npm: add a package and run it", () => ssh("apk add -q nodejs npm && mkdir -p /root/app && cd /root/app && npm init -y >/dev/null && npm install --no-fund --no-audit express >/dev/null && node -e 'console.log(\"express\", require(\"express/package.json\").version)'"));
  await step("a second tab on the same computer, both work at once", async () => {
    const two = `${name}-2`, other = await context.newPage();
    await other.goto(link(two));
    await other.click("#share");
    await open(other);
    const work = "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done; hostname";
    const time = async (f) => { const t = performance.now(); await f(); return ((performance.now() - t) / 1000).toFixed(1); };
    const one = await time(() => ssh(work));
    const both = await time(async () => assert.deepEqual(await Promise.all([ssh(work), ssh(work, "good", two)]), [name, two]));
    await other.close();
    return `one job ${one} s, two jobs in two tabs ${both} s`;
  });
  await ssh("echo kept > /root/kept; sync");
  await step("reload: starts alone, same host key, same files", async () => { await page.reload(); await open(); assert.equal(await ssh("cat /root/kept"), "kept"); });
  const long = ssh("echo in; sleep 60").then(() => "ended", (e) => e.stderr || "ended");
  await new Promise((r) => setTimeout(r, 2000));
  await page.close();
  await step("tab closed during a session: ssh ends", async () => String(await Promise.race([long, new Promise((_, no) => setTimeout(no, 20_000, new Error("ssh still hangs")))])).trim().split("\n")[0]);
  await step("tab closed: ssh says so", () => assert.rejects(ssh("true"), /offline/));
  console.log("PASS");
} catch (e) {
  console.log("FAIL", e.message, "\npage:", await page.textContent("#running").catch(() => "closed"));
  process.exitCode = 1;
} finally {
  await browser.close();
  cleanup();
}
process.exit();
