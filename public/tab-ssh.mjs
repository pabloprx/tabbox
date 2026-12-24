#!/usr/bin/env node
// SSH ProxyCommand: stdin/stdout <-> the tab that runs the box. Node 22+, no packages.
//   ssh -o ProxyCommand="node tab-ssh.mjs %h" root@<name>.tab
// Also the `tabbox` command (see HELP).
import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
const HELP = `tabbox new [label] [cpus=8] [mem=4096]   a link to open on another computer
tabbox add <name> <code>                 get into a tab that shows a code
tabbox list                              your tabs, and which are online
tabbox open <name> <port>                see a server in the tab on this computer
tabbox push [folder]                     copy a folder to every online tab
tabbox pull <path>                       copy it back from every online tab, to tabbox-out/<name>/
tabbox each <command>                    run a command on every online tab
tabbox map <command with {}>             one job per line of input, spread over the online tabs
ssh <name>.tab [command]                 a shell, or one command`;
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
const isOnline = async (n) => (await (await fetch(`${base}/box/${n}`)).json()).online;
const mine = () => { try { return [...new Set(readFileSync(made, "utf8").split("\n").filter(Boolean))].slice(-50); } catch { return []; } };
const status = () => Promise.all(mine().map(async (name) => ({ name, on: await isOnline(name) })));
const online = async () => { const l = (await status()).filter((b) => b.on).map((b) => b.name); return l.length ? l : fail("no tab is online"); };
const quote = (a) => `'${a.replaceAll("'", `'\\''`)}'`;
/** Run a command in a tab. Resolves with the exit code (255: the connection failed) and what it printed. */
const inTab = (n, command, { input, onLine } = {}) => new Promise((done) => {
  const p = spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", `${n}.tab`, command], { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
  const out = [], err = [];
  if (onLine) for (const s of [p.stdout, p.stderr]) createInterface({ input: s }).on("line", onLine);
  else { p.stdout.on("data", (b) => out.push(b)); p.stderr.on("data", (b) => err.push(b)); }
  if (input) { p.stdin.on("error", () => {}); p.stdin.end(input); }
  p.on("close", (code) => done({ code: code ?? 255, out: Buffer.concat(out), err: Buffer.concat(err) }));
});
if (cmd === "list") {
  for (const b of await status()) console.log(`${b.on ? "online " : "offline"} ${b.name}.tab`);
  process.exit(0);
}
if (cmd === "open") {
  const n = (rest[0] ?? "").replace(/\.tab$/, ""), port = Number(rest[1]);
  if (!/^[a-z0-9-]{8,48}$/.test(n) || !(port > 0 && port < 65536)) fail("usage: tabbox open <name> <port>", 2);
  // A connection of its own: a shared one would keep the port after Ctrl+C.
  const p = spawn("ssh", ["-N", "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, `${n}.tab`], { stdio: "inherit" });
  console.log(`http://localhost:${port}  (Ctrl+C to stop)`);
  process.exit(await new Promise((r) => p.on("close", (c) => r(c ?? 0))));
}
if (cmd === "each") {
  if (!rest.length) fail("usage: tabbox each <command>", 2);
  const codes = await Promise.all((await online()).map(async (n) => (await inTab(n, rest.join(" "), { onLine: (l) => console.log(`${n} | ${l}`) })).code));
  process.exit(codes.some(Boolean) ? 1 : 0);
}
if (cmd === "push") {
  // The owner of a tab can read it, so what looks like a secret stays here.
  const skip = [".git", "node_modules", ".env*", "*.pem", "*.key"], dir = resolve(rest[0] ?? "."), to = await online();
  const tar = execFileSync("tar", ["cz", ...skip.map((x) => `--exclude=${x}`), "-C", dirname(dir), "-f", "-", basename(dir)], { maxBuffer: 2 ** 30, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const codes = await Promise.all(to.map(async (n) => { const r = await inTab(n, "tar xz -C /root", { input: tar }); console.log(r.code ? `${n}: failed ${r.err}` : `${n}:/root/${basename(dir)}`); return r.code; }));
  console.error(`not copied: ${skip.join(" ")}`);
  process.exit(codes.some(Boolean) ? 1 : 0);
}
if (cmd === "pull") {
  if (!rest[0]) fail("usage: tabbox pull <path in the tab>", 2);
  const codes = await Promise.all((await online()).map(async (n) => {
    const r = await inTab(n, `tar cz ${quote(rest[0].replace(/\/+$/, ""))}`);
    if (r.code) { console.error(`${n}: ${r.err.toString().trim() || "failed"}`); return r.code; }
    // Always a new folder: files from a borrowed computer must not replace yours, or follow links an earlier pull left.
    let to = `tabbox-out/${n}`;
    for (let i = 2; existsSync(to); i++) to = `tabbox-out/${n}-${i}`;
    mkdirSync(to, { recursive: true });
    try { execFileSync("tar", ["xzf", "-", "-C", to], { input: r.out, stdio: ["pipe", "ignore", "inherit"] }); } catch { return 1; }
    console.log(to);
  }));
  process.exit(codes.some(Boolean) ? 1 : 0);
}
if (cmd === "map") {
  const template = rest.join(" ");
  if (!template || process.stdin.isTTY) fail("usage: ls songs/*.wav | tabbox map 'flac {}'", 2);
  const lines = readFileSync(0, "utf8").split("\n").filter(Boolean);
  const queue = lines.map((line, i) => ({ i, line, tries: 0 })), results = [], where = {};
  let done = 0, shown = 0, failed = 0;
  /** One worker per CPU of a tab. A job whose tab went away goes back to the queue for another one. */
  const worker = async (n) => {
    while (done < lines.length) {
      const job = queue.shift();
      if (!job) { await new Promise((r) => setTimeout(r, 100)); continue; }
      const r = await inTab(n, template.includes("{}") ? template.replaceAll("{}", () => quote(job.line)) : `${template} ${quote(job.line)}`);
      if (r.code === 255 && ++job.tries < 5) {
        queue.unshift(job);
        if (!(await isOnline(n).catch(() => false))) return;
        continue;
      }
      results[job.i] = r;
      done++;
      where[n] = (where[n] ?? 0) + 1;
      // Results come out in the order of the input.
      for (; results[shown]; shown++) {
        const { code, out, err } = results[shown];
        process.stdout.write(out); process.stderr.write(err);
        if (code) { failed++; console.error(`tabbox: exit ${code}: ${lines[shown]}`); }
        results[shown] = { shown: true };
      }
    }
  };
  await Promise.all((await online()).map(async (n) => {
    const cpus = Number((await inTab(n, "nproc")).out) || 0;
    await Promise.all(Array.from({ length: cpus }, () => worker(n)));
  }));
  console.error(`tabbox: ${done}/${lines.length} done${failed ? `, ${failed} failed` : ""} (${Object.entries(where).map(([n, c]) => `${n} ${c}`).join(", ")})`);
  process.exit(done < lines.length || failed ? 1 : 0);
}
if (!cmd || !/^[a-z0-9-]{8,48}(\.tab)?$/.test(cmd)) { console.error(HELP); process.exit(cmd === "help" ? 0 : 2); }

const name = (process.argv[2] ?? "").replace(/\.tab$/, "");
let ws;
// Exit by hand: a WebSocket takes up to 10 s to finish closing.
const end = (code, why = "") => process.stderr.write(why && `tabbox: ${name}: ${why}\n`, () => process.stdout.write("", () => process.exit(code)));
/**
 * The next commands should not wait for a handshake: leave a connection open behind this one, for 5 minutes. ssh finds it
 * by its ControlPath. It is not this connection, because ssh hides the errors of a ProxyCommand that stays behind.
 */
function keepOneOpen() {
  const sock = `${homedir()}/.ssh/cm-${name}.tab`;
  if (process.env.TABBOX_MASTER || !existsSync(`${homedir()}/.ssh/tabbox.conf`)) return;
  // ssh did not use it, so it is dead, unless another ssh is making it now.
  try { if (Date.now() - statSync(sock).mtimeMs < 15_000) return; rmSync(sock); } catch {}
  spawn("ssh", ["-M", "-o", "ControlPersist=300", "-o", "BatchMode=yes", `${name}.tab`, "true"], { detached: true, stdio: "ignore", env: { ...process.env, TABBOX_MASTER: "1" } }).on("error", () => {}).unref();
}
function connect(tries) {
  let refused = false;
  ws = new WebSocket(`${base.replace(/^http/, "ws")}/box/${name}/ssh`);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    keepOneOpen();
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
  ws.onclose = (e) => refused || (e.code === 1000 || e.code === 1005 ? end(0) : end(1, e.reason || `connection lost (${e.code})`));
  ws.onerror = async () => {
    refused = true;
    const box = await fetch(`${base}/box/${name}`).then((r) => r.json()).catch(() => null);
    if (box?.online === false) return end(1, "offline: its tab is closed");
    // The tab may have come online between the two requests.
    if (tries > 1) return setTimeout(connect, 400, tries - 1);
    end(1, box ? "too many connections" : "cannot reach the relay, or not a box name");
  };
}
connect(4);
process.stdout.on("error", () => ws.close(1000));
