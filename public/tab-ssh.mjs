#!/usr/bin/env node
// SSH ProxyCommand: stdin/stdout <-> the tab that runs the box. Node 22+, no packages.
//   ssh -o ProxyCommand="node tab-ssh.mjs %h" root@<name>.tab
// Also a small command, for scripts and agents:
//   tabbox new [label] [cpus=8] [mem=4096]    print a link to open, and the ssh command for it
//   tabbox add <name> <code>                  get into a tab that shows a code
//   tabbox list                               the boxes made here, and which are online
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
const base = process.env.TABBOX_URL ?? "https://TABBOX";
const [cmd, ...rest] = process.argv.slice(2);
const made = `${homedir()}/.ssh/tabbox.names`;
/** The site's key: TABBOX_KEY, or the macOS Keychain (account tabbox, service = the site's host name). */
function siteKey() {
  if (process.env.TABBOX_KEY || process.platform !== "darwin") return process.env.TABBOX_KEY;
  try { return execFileSync("security", ["find-generic-password", "-a", "tabbox", "-s", new URL(base).hostname, "-w"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch {}
}
const fail = (why, code = 1) => { console.error(`tabbox: ${why}`); process.exit(code); };
const pubKey = () => { try { return readFileSync(`${homedir()}/.ssh/tabbox_ed25519.pub`, "utf8").split(" ")[1].trim(); } catch { fail(`no key yet: curl -fsSL ${base}/setup | sh`); } };
const remember = (box) => appendFileSync(made, `${box}\n`);
if (cmd === "new") {
  const label = rest.find((a) => !a.includes("=")) ?? "tab", more = rest.filter((a) => a.includes("="));
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(label) || rest.length > more.length + 1 || more.some((m) => !/^(cpus|mem)=\d+$/.test(m))) fail("usage: tabbox new [label] [cpus=8] [mem=4096]", 2);
  const box = `${label}-${Array.from({ length: 10 }, () => "abcdefghijkmnpqrstuvwxyz23456789"[randomInt(32)]).join("")}`;
  const pub = pubKey().replaceAll("+", "-").replaceAll("/", "_"), key = siteKey();
  if (!(await fetch(`${base}/access/${key ?? ""}`)).ok) fail("this site needs a key: set TABBOX_KEY");
  remember(box);
  console.log(`${base}/#${[`name=${box}`, `pub=${pub}`, ...(key ? [`key=${key}`] : []), ...more].join("&")}\nssh ${box}.tab`);
  process.exit(0);
}
if (cmd === "add") {
  const [box, code] = rest;
  if (!/^[a-z0-9-]{8,48}$/.test(box ?? "") || !code) fail("usage: tabbox add <name> <code>", 2);
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/box/${box}/ssh`), line = `TABBOX-ADD ${code} ${pubKey()}`;
  const ok = await new Promise((done) => {
    ws.binaryType = "arraybuffer";
    ws.onopen = () => ws.send(new TextEncoder().encode(line));
    ws.onmessage = (e) => { const t = typeof e.data === "string" ? "" : Buffer.from(e.data).toString(); if (t.startsWith("TABBOX-")) done(t === "TABBOX-OK"); };
    ws.onclose = () => done(false);
    ws.onerror = () => fail(`${box} is offline`);
  });
  if (!ok) fail("wrong or used code");
  remember(box);
  console.log(`ssh ${box}.tab`);
  process.exit(0);
}
if (cmd === "list") {
  let names = [];
  try { names = readFileSync(made, "utf8").split("\n").filter(Boolean).slice(-50); } catch {}
  for (const l of await Promise.all(names.map(async (n) => `${(await (await fetch(`${base}/box/${n}`)).json()).online ? "online " : "offline"} ${n}.tab`))) console.log(l);
  process.exit(0);
}
const name = (process.argv[2] ?? "").replace(/\.tab$/, "");
const ws = new WebSocket(`${base.replace(/^http/, "ws")}/box/${name}/ssh`);
ws.binaryType = "arraybuffer";
// Exit by hand: a WebSocket takes up to 10 s to finish closing.
const end = (code, why = "") => process.stderr.write(why && `tabbox: ${name}: ${why}\n`, () => process.stdout.write("", () => process.exit(code)));
ws.onopen = () => {
  process.stdin.on("data", (b) => {
    ws.send(b);
    if (ws.bufferedAmount < 1 << 20) return;
    process.stdin.pause();
    const t = setInterval(() => { if (ws.bufferedAmount < 1 << 18) { clearInterval(t); process.stdin.resume(); } }, 5);
  });
  process.stdin.on("end", () => ws.close(1000));
};
// Binary: SSH. Text: the relay's last word, why it hangs up ("" = the session ended).
ws.onmessage = (e) => (typeof e.data === "string" ? end(e.data ? 1 : 0, e.data) : process.stdout.write(Buffer.from(e.data)));
let refused = false;
ws.onclose = (e) => refused || (e.code === 1000 || e.code === 1005 ? end(0) : end(1, e.reason || `connection lost (${e.code})`));
ws.onerror = async () => {
  refused = true;
  const box = await fetch(`${base}/box/${name}`).then((r) => r.json()).catch(() => null);
  end(1, !box ? "cannot reach the relay, or not a box name" : box.online ? "too many connections" : "offline: its tab is closed");
};
process.stdout.on("error", () => ws.close(1000));
