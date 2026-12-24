// The `tabbox` command against real tabs. Installs the setup in this computer's ~/.ssh, so run it on a throwaway one.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

const run = promisify(execFile), BASE = process.env.BASE ?? "http://localhost:8790", KEY = process.env.KEY ?? "";
const env = { ...process.env, TABBOX_URL: BASE, TABBOX_KEY: KEY };
const sh = async (c) => (await run("bash", ["-c", c], { env, maxBuffer: 1 << 26 })).stdout.trim();
const step = async (label, f) => { const t = performance.now(); const r = await f(); console.log(`ok ${label}: ${Math.round(performance.now() - t)} ms${r ? `  ${r}` : ""}`); return r; };
const tb = `node ${homedir()}/.ssh/tab-ssh.mjs`;
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome" });
const context = await browser.newContext({ viewport: { width: 760, height: 640 } });
const shot = async (p, n) => process.env.SHOTS && p.screenshot({ path: `${process.env.SHOTS}/${n}.png` });
try {
  await sh(`curl -fsSL ${BASE}/setup | sh; : > ~/.ssh/tabbox.names`);
  const tabs = await Promise.all(["ana", "leo"].map(async (label) => {
    const [url, ssh] = (await sh(`${tb} new ${label} cpus=1 mem=512`)).split("\n");
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log("page error:", e.message));
    await page.goto(url);
    await page.click("#share");
    await page.waitForSelector("#live:visible", { timeout: 60_000 });
    return { page, host: ssh.slice(4) };
  }));
  const [ana, leo] = tabs;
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
    mkdirSync("/tmp/proj/.git", { recursive: true });
    for (const [n, t] of [["a.txt", "hi"], [".env", "SECRET=1"], [".env.local", "x"], ["id.pem", "x"], [".git/x", "x"]]) writeFileSync(`/tmp/proj/${n}`, t);
    await sh(`${tb} push /tmp/proj`);
    assert.equal(await sh(`ssh ${leo.host} 'cd /root/proj && find . -type f'`), "./a.txt");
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
    const seen = `${await ana.page.textContent("#load")} ${await ana.page.textContent("#programs")} ${await ana.page.textContent("#memory")}`;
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
  await step("ssh to the closed tab says so", () => assert.rejects(sh(`ssh -o BatchMode=yes ${ana.host} true`), /offline: its tab is closed/));
  await step("Use this computer: a shell in the page", async () => {
    const p = await (await browser.newContext({ viewport: { width: 1100, height: 760 } })).newPage();
    p.on("pageerror", (e) => console.log("page error:", e.message));
    await p.goto(`${BASE}/#key=${KEY}`);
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
  console.log("PASS");
} catch (e) {
  console.log("FAIL", e.message, e.stderr ?? "");
  process.exitCode = 1;
} finally { await browser.close(); }
process.exit();
