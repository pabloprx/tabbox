// The `tabbox` command against real tabs, as somebody without the site key: two devices in one cloud. Installs the setup in this computer's ~/.ssh, so run it on a throwaway one.
// PART=a or b runs one half. At the same time they need two users: both write to ~/.ssh.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

const run = promisify(execFile), BASE = process.env.BASE ?? "http://localhost:8790", KEY = process.env.KEY ?? "";
const part = (p) => !process.env.PART || process.env.PART === p;
const env = { ...process.env, TABBOX_URL: BASE, TABBOX_KEY: KEY };
const sh = async (c) => (await run("bash", ["-c", c], { env, maxBuffer: 1 << 26 })).stdout.trim();
const step = async (label, f) => { const t = performance.now(); const r = await f(); console.log(`ok ${label}: ${Math.round(performance.now() - t)} ms${r ? `  ${r}` : ""}`); return r; };
const tb = `node ${homedir()}/.ssh/tab-ssh.mjs`;
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome" });
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const devices = [{ viewport: { width: 760, height: 640 } }, { viewport: { width: 390, height: 780 }, userAgent: PHONE }];
let shots = Promise.resolve();
// One at a time and in front: Chrome cannot capture a page behind another one.
const shot = (p, n) => process.env.SHOTS && (shots = shots.then(async () => { 
  // While another page starts, Chrome sometimes refuses.
  for (let i = 0; i < 5; i++) try { await p.bringToFront(); return void (await p.screenshot({ path: `${process.env.SHOTS}/${n}.png` })); } catch { await new Promise((r) => setTimeout(r, 1000)); }
}));
try {
  await sh(`curl -fsSL ${BASE}/setup | sh; : > ~/.ssh/tabbox.names; rm -f ~/.ssh/tabbox.pool`);
  await step("no devices: list says what to do", () => assert.rejects(sh(`${tb} list`), /tabbox invite/));
  const invited = await sh(`${tb} invite cpus=1 mem=512`), url = invited.match(/^http\S+#pool\S+$/m)[0], watchLine = invited.split("\n").at(-1);
  assert.equal(await sh(`${tb} invite cpus=1 mem=512`), invited, "one link for all devices");
  await step("invite in a terminal: a QR code", async () => { const o = await sh(`script -qec '${tb} invite' /dev/null`); assert.match(o, /[█▀▄]{4}/); });
  const viewer = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
  viewer.on("pageerror", (e) => console.log("page error:", e.message));
  await viewer.goto(watchLine.replace("Watch your devices: ", ""));
  await viewer.waitForFunction(() => document.getElementById("total").textContent === "No devices");
  const tabs = await Promise.all(devices.map(async (d, i) => {
    const page = await (await browser.newContext(d)).newPage();
    page.on("pageerror", (e) => console.log("page error:", e.message));
    await page.goto(url);
    await page.waitForSelector("#share:visible");
    await shot(page, `consent${i}`);
    await page.click("#share");
    await page.waitForSelector("#live:visible", { timeout: 60_000 });
    await page.waitForFunction(() => document.getElementById("sshCmd").textContent);
    return { page, host: (await page.textContent("#sshCmd")).slice(4) };
  }));
  const [ana, leo] = tabs;
  await step("list and the cloud page show both devices", async () => {
    const o = await sh(`${tb} list`);
    assert.match(o, /online +linux-\w{8}\.tab +1 CPUs?, 512 MB, \d+% busy/);
    assert.match(o, /online +iphone-\w{8}\.tab/);
    await viewer.waitForFunction(() => document.getElementById("total").textContent === "2 devices, 2 CPUs");
    assert.equal(await sh(`${tb} run hostname 2>/dev/null`).then((h) => o.includes(h)), true);
  });
  if (part("a")) {
  await step("run picks the idle device, the cloud page shows the load", async () => {
    const busy = spawn("ssh", [ana.host, "timeout 14 sha256sum /dev/zero"], { stdio: "ignore" });
    await viewer.waitForFunction(() => {
      const load = (kind) => +[...document.querySelectorAll(".node")].find((n) => n.querySelector("b").textContent === kind).style.getPropertyValue("--load");
      return load("linux") > 0.6 && load("iphone") < 0.3;
    }, null, { timeout: 15_000 });
    assert.equal(await sh(`${tb} run hostname 2>/dev/null`), leo.host.slice(0, -4));
    await shot(viewer, "cloud");
    await viewer.setViewportSize({ width: 390, height: 780 });
    await shot(viewer, "cloud-phone");
    await viewer.setViewportSize({ width: 1200, height: 800 });
    await new Promise((r) => busy.on("close", r));
  });
  await step("the load report starts again after it stalls", async () => {
    const pid = () => sh(`ssh ${ana.host} "pgrep -f 'proc/[s]tat' | tail -n1"`), first = await pid();
    await sh(`ssh ${ana.host} "kill -STOP ${first}"`);
    for (let i = 0; (await pid()) === first; i++) { assert(i < 15, "no new process"); await new Promise((r) => setTimeout(r, 1000)); }
    const busy = spawn("ssh", [ana.host, "timeout 20 sha256sum /dev/zero"], { stdio: "ignore" });
    await ana.page.waitForFunction(() => parseInt(document.getElementById("load").textContent) > 60, null, { timeout: 15_000 });
    busy.kill();
  });
  await step("a guest reaches package sites and GitHub, nothing else", async () => {
    await Promise.all([
      sh(`ssh ${leo.host} 'apk add -q python3 py3-pip git && pip install -q --break-system-packages six && git clone -q --depth 1 https://github.com/octocat/Hello-World /root/hw'`),
      sh(`ssh ${ana.host} 'apk add -q nodejs npm && cd /tmp && npm install --silent is-odd && ls node_modules/is-odd >/dev/null'`),
    ]);
    for (const u of ["https://example.com", "http://1.1.1.1", "https://github.com.example.com"]) await assert.rejects(sh(`ssh ${leo.host} 'wget -q -T 5 -O /dev/null ${u}'`), undefined, u);
  });
  await step("the agent guide works as written", async () => {
    const w = mkdtempSync("/tmp/tabbox-a-");
    const guide = await (await fetch(`${BASE}/agents.md`)).text();
    assert(!guide.includes("https://TABBOX"));
    await sh(`mkdir -p ${w}/proj/tests ${w}/proj/results && cd ${w}/proj && for i in 1 2 3; do echo "print('t$i')" > tests/$i.py; done`);
    await sh(`${tb} each 'apk add -q python3'`);
    assert.equal(await sh(`cd ${w}/proj && ${tb} push . >/dev/null && ls tests/*.py | ${tb} map 'cd proj && python3 {}'`), "t1\nt2\nt3");
    assert.match(await sh(`cd ${w} && ${tb} pull proj/results`), /tabbox-out/);
  });
  }
  if (part("b")) {
  await step("ssh while the tab connects again: it retries", async () => {
    await Promise.all([ana.page.reload(), (async () => { while (/"online":true/.test(await sh(`curl -s ${BASE}/box/${ana.host.slice(0, -4)}`))); })()]);
    while (!/"online":true/.test(await sh(`curl -s ${BASE}/box/${ana.host.slice(0, -4)}`)));
    await sh(`ssh ${ana.host} true`);
  });
  await step("first ssh", () => sh(`ssh ${ana.host} true`));
  await new Promise((r) => setTimeout(r, 4000));
  await step("next 10 ssh, one by one", () => sh(`for i in $(seq 10); do ssh ${ana.host} true; done`));
  await step("each: both answer", async () => { const o = await sh(`${tb} each hostname`); for (const t of tabs) assert.match(o, new RegExp(`${t.host.slice(0, -4)} \\| ${t.host.slice(0, -4)}`)); });
  await step("push: files arrive, secrets do not", async () => {
    const SEC = `${mkdtempSync("/tmp/tabbox-s-")}/secrets`;
    mkdirSync(`${SEC}/.git`, { recursive: true });
    for (const [n, t] of [["a.txt", "hi"], [".env", "SECRET=1"], [".env.local", "x"], ["id.pem", "x"], [".git/x", "x"]]) writeFileSync(`${SEC}/${n}`, t);
    await sh(`${tb} push ${SEC}`);
    assert.equal(await sh(`ssh ${leo.host} 'cd /root/secrets && find . -type f'`), "./a.txt");
  });
  await step("push, map, pull: files go out and results come back", async () => {
    const w = mkdtempSync("/tmp/tabbox-w-");
    await sh(`mkdir ${w}/songs && cd ${w} && for i in 1 2 3 4; do head -c 200000 /dev/urandom > "songs/a $i.wav"; done`);
    await sh(`cd ${w} && ${tb} push songs && ls songs/*.wav | ${tb} map 'gzip -k {}' && ${tb} pull songs`);
    assert.equal(await sh(`cd ${w} && for i in 1 2 3 4; do cat tabbox-out/*/songs/"a $i.wav.gz" | gunzip | cmp - "songs/a $i.wav" && echo same; done`), "same\nsame\nsame\nsame");
    await assert.rejects(sh(`cd ${w} && ${tb} pull nope`), /nope/);
  });
  await step("map: order kept, odd names safe, exit codes reported", async () => {
    const r = await run("bash", ["-c", `printf '%s\\n' 1 "it's; rm -rf x" '$(id)' 4 | ${tb} map 'printf "%s\\n" {}'`], { env });
    assert.equal(r.stdout, "1\nit's; rm -rf x\n$(id)\n4\n");
    assert.match(r.stderr, /4\/4 done/);
    await assert.rejects(sh(`seq 3 | ${tb} map 'test {} != 2'`), /exit 1: 2[^]*1 failed/);
  });
  const loop = "i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done; echo {}";
  const time = async (f) => { const t = performance.now(); await f(); return (performance.now() - t) / 1000; };
  await step("map: two tabs are faster than one", async () => {
    const one = await time(() => sh(`ssh ${ana.host} 'for j in 1 2 3 4 5 6; do ${loop}; done'`)), two = await time(() => sh(`seq 6 | ${tb} map '${loop}'`));
    assert(two < one, `${two} < ${one}`);
    return `6 jobs: one tab ${one.toFixed(1)} s, two tabs ${two.toFixed(1)} s`;
  });
  await step("the page shows what runs, and Pause stops it", async () => {
    const p = spawn("ssh", [ana.host, "while :; do i=$((i+1)); [ $((i % 1000)) = 0 ] && echo $i; done"], { stdio: ["ignore", "pipe", "ignore"] });
    let n = 0;
    p.stdout.on("data", (b) => (n += b.length));
    await ana.page.bringToFront();
    await ana.page.waitForFunction(() => parseInt(document.getElementById("load").textContent) > 60, null, { timeout: 15_000 });
    await new Promise((r) => setTimeout(r, 6000));
    await shot(ana.page, "shared");
    const seen = `${await ana.page.textContent("#load")} ${await ana.page.textContent("#memory")}`;
    await ana.page.click("#pause");
    await ana.page.waitForFunction(() => parseInt(document.getElementById("load").textContent) < 25, null, { timeout: 15_000 });
    const at = n;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(n, at, "output while paused");
    await ana.page.click("#pause");
    await new Promise((r) => setTimeout(r, 1500));
    assert(n > at, "no output after Continue");
    p.kill();
    return seen;
  });
  await step("open: a server in the tab answers on this computer", async () => {
    await sh(`ssh ${leo.host} 'echo hello > /root/index.html; apk add -q busybox-extras; httpd -p 127.0.0.1:8123 -h /root'`);
    const p = spawn("node", [`${homedir()}/.ssh/tab-ssh.mjs`, "open", leo.host, "8123"], { env, stdio: "ignore", detached: true });
    let body = "";
    for (let i = 0; i < 40 && !body; i++) { await new Promise((r) => setTimeout(r, 250)); body = await fetch("http://localhost:8123/index.html").then((r) => r.text(), () => ""); }
    process.kill(-p.pid);
    assert.equal(body, "hello\n");
  });
  await step("map: a tab that closes gives its jobs to the other", async () => {
    const m = run("bash", ["-c", `seq 8 | ${tb} map 'sleep 1.5; echo {}'`], { env });
    await new Promise((r) => setTimeout(r, 3500));
    await ana.page.close();
    const r = await m;
    assert.equal(r.stdout, "1\n2\n3\n4\n5\n6\n7\n8\n");
    return r.stderr.trim();
  });
  await step("a closed device leaves the cloud", async () => {
    await viewer.waitForFunction(() => document.getElementById("total").textContent === "1 device, 1 CPU", null, { timeout: 15_000 });
    assert(!(await sh(`${tb} list`)).includes(ana.host));
  });
  await step("ssh to the closed tab says so", () => assert.rejects(sh(`ssh -o BatchMode=yes ${ana.host} true`), /offline: its tab is closed/));
  await step("Use this computer: a shell in the page", async () => {
    const p = await (await browser.newContext({ viewport: { width: 1100, height: 760 } })).newPage();
    p.on("pageerror", (e) => console.log("page error:", e.message));
    await p.goto(BASE);
    await p.waitForSelector("#here:visible");
    await shot(p, "start");
    await p.click("#here");
    const t = performance.now();
    await p.waitForSelector("#terminal .xterm-screen", { timeout: 60_000 });
    await p.waitForFunction(() => /⇒/.test(document.querySelector(".xterm-rows").textContent), null, { timeout: 15_000 });
    const prompt = Math.round(performance.now() - t);
    await p.waitForSelector("#add:visible");
    await p.keyboard.type("echo $((6*7)) from $(uname -m); ls /\n");
    await p.waitForFunction(() => /42 from aarch64/.test(document.querySelector(".xterm-rows").textContent), null, { timeout: 15_000 });
    await p.keyboard.type("exit\n");
    await p.waitForFunction(() => /exit\s*~ ⇒/.test(document.querySelector(".xterm-rows").textContent), null, { timeout: 15_000 });
    await p.keyboard.type("echo again$((1+1))\n");
    await p.waitForFunction(() => /again2/.test(document.querySelector(".xterm-rows").textContent), null, { timeout: 15_000 });
    await shot(p, "own");
    await p.setViewportSize({ width: 390, height: 780 });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "the page scrolls sideways on a phone");
    await shot(p, "own-phone");
    return `prompt after ${prompt} ms`;
  });
  }
  console.log("PASS");
} catch (e) {
  console.log("FAIL", e.message, e.stderr ?? "");
  process.exitCode = 1;
} finally { await browser.close(); }
process.exit();
