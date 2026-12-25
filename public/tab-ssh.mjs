#!/usr/bin/env node
// SSH ProxyCommand: stdin/stdout <-> the tab that runs the box. Node 22+, no packages.
//   ssh -o ProxyCommand="node tab-ssh.mjs %h" root@<name>.tab
// Also the `tabbox` command (see HELP).
import { execFileSync, spawn } from "node:child_process";
import { createDecipheriv, createHash, createHmac, createPrivateKey, randomBytes, randomInt, sign, timingSafeEqual } from "node:crypto";
import { connect as dial } from "node:net";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
const HELP = `tabbox invite [cpus=4] [mem=2048]   how to add a device: a line for a computer, a QR code for the rest
tabbox list                        your devices, and how busy they are
tabbox run [command]               run it on the least busy device (no command: a shell)
tabbox map <command with {}>       one job per line of input, spread over all devices
tabbox each <command>              run a command on every device
tabbox push [folder]               copy a folder to every device
tabbox pull <path>                 copy it back, to tabbox-out/<name>/
tabbox open <name> <port>          see a server of the device on this computer
tabbox once <command>              run it in a new Linux on one of your computers, then delete that Linux
tabbox box [cpus=2] [mem=2048] [for=2h]   a new Linux that stays for a while; tabbox box rm <name> deletes it
tabbox new [label]                 a link for one device of another person, outside your cloud
tabbox add <name> <code>           get into a tab that shows a code
ssh <name>.tab [command]           a shell, or one command`;
const base = process.env.TABBOX_URL ?? "https://TABBOX";
const [cmd, ...rest] = process.argv.slice(2);
const made = `${homedir()}/.ssh/tabbox.names`;
/** The site's key: TABBOX_KEY, or the macOS Keychain (account tabbox, service = the site's host name). */
function siteKey() {
  if (process.env.TABBOX_KEY || process.platform !== "darwin") return process.env.TABBOX_KEY;
  try { return execFileSync("security", ["find-generic-password", "-a", "tabbox", "-s", new URL(base).hostname, "-w"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch {}
}
/** Text from the site or a device: no control characters, so it cannot play with the terminal. */
const plain = (t) => String(t).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
const fail = (why, code = 1) => { console.error(`tabbox: ${plain(why)}`); process.exit(code); };
/** A name goes to ssh as an argument, so one that starts with "-" would be an option. Every name from outside passes here. */
const NAME = /^[a-z0-9][a-z0-9-]{7,47}$/, HOSTKEY = /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/;
const pubKey = () => { try { return readFileSync(`${homedir()}/.ssh/tabbox_ed25519.pub`, "utf8").split(" ")[1].trim(); } catch { fail(`no key yet: curl -fsSL ${base}/setup | sh`); } };
const random = (n) => Array.from({ length: n }, () => "abcdefghijkmnpqrstuvwxyz23456789"[randomInt(32)]).join("");
const poolFile = `${homedir()}/.ssh/tabbox.pool`;
/** The id of this person's cloud. Whoever has it can see the devices and add one, not get into them. */
const poolLines = () => { try { return readFileSync(poolFile, "utf8").split("\n").filter(Boolean); } catch { return []; } };
const pool = () => poolLines()[0] ?? "";
/** Second line: a secret that travels in the links only, after the "#", so the site never gets it. A device uses it to seal its host key and addresses. */
const poolSecret = () => poolLines()[1] ?? "";
/** What a device sealed, or null: it was not our link, or somebody on the way changed it. */
function unseal(d) {
  try {
    const b = Buffer.from(d.seal, "base64"), key = createHash("sha256").update(`tabbox seal ${poolSecret()}`).digest();
    const c = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12)).setAuthTag(b.subarray(-16));
    const s = JSON.parse(Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString());
    return poolSecret() && s.name === d.name && HOSTKEY.test(s.hostkey) ? s : null;
  } catch { return null; }
}
const knownFile = `${homedir()}/.ssh/tabbox.known`, directFile = `${homedir()}/.ssh/tabbox.direct`;
const directTo = () => { try { return JSON.parse(readFileSync(directFile, "utf8")); } catch { return {}; } };
const replaceFile = (f, text) => { const t = `${f}.${process.pid}`; writeFileSync(t, text, { mode: 0o600 }); renameSync(t, f); };
/** ssh checks these host keys, so nobody between here and the device can take its place. The first key of a name stays. */
function trust(devices) {
  const known = new Map(existsSync(knownFile) ? readFileSync(knownFile, "utf8").split("\n").filter(Boolean).map((l) => [l.split(" ")[0], l]) : []), direct = directTo();
  const before = JSON.stringify([[...known], direct]);
  for (const d of devices) {
    const s = unseal(d), host = `${d.name}.tab`, l = s && `${host} ssh-ed25519 ${s.hostkey}`;
    if (s && !known.has(host)) known.set(host, l);
    d.safe = !!s && known.get(host) === l;
    // A list here, even an empty one, says that the device is a computer with tabbox-host. null: a tab.
    if (d.safe) direct[d.name] = !s.native ? null : s.direct.filter((a) => /^\d+\.\d+\.\d+\.\d+:\d+$/.test(a)).slice(0, 6);
  }
  if (JSON.stringify([[...known], direct]) === before) return devices;
  replaceFile(knownFile, `${[...known.values()].slice(-500).join("\n")}\n`);
  replaceFile(directFile, JSON.stringify(Object.fromEntries(Object.entries(direct).slice(-200))));
  return devices;
}
/** An order for tabbox-host, signed with the SSH key of the cloud. */
function order(what) {
  const file = readFileSync(`${homedir()}/.ssh/tabbox_ed25519`, "utf8"), raw = Buffer.from(file.replace(/-----.*-----|\s/g, ""), "base64"), pub = Buffer.from(pubKey(), "base64").subarray(19);
  // In OpenSSH's format the private part is 64 bytes: the seed, then the public key.
  const at = raw.lastIndexOf(pub) - 32;
  if (at < 0) fail("cannot read ~/.ssh/tabbox_ed25519");
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw.subarray(at, at + 32)]), format: "der", type: "pkcs8" });
  const nonce = randomBytes(16).toString("hex"), body = Buffer.from(JSON.stringify({ ...what, at: Date.now(), nonce }));
  return { nonce, line: `TABBOX1 ${body.toString("base64")} ${sign(null, Buffer.concat([Buffer.from("tabbox1\n"), body]), key).toString("base64")}\n` };
}
/** Proves an answer of tabbox-host: only the device and we know the secret of the link. */
const proof = (...what) => createHmac("sha256", poolSecret()).update(what.join("\n")).digest("hex");
const HELLO = (nonce) => `TABBOX1 ${proof(nonce)}\n`;
/** A direct connection to a device on this network or tailnet, or null. The answer proves that it is the device and not another computer with its address. */
async function near(name) {
  const all = directTo()[name] ?? [];
  if (!all.length || process.env.TABBOX_DIRECT === "no") return null;
  const { nonce, line } = order({ do: "ssh", name }), want = HELLO(nonce);
  const socks = [];
  const one = (addr) => new Promise((ok, no) => {
    const [host, port] = addr.split(":"), s = dial({ host, port: Number(port), noDelay: true });
    socks.push(s);
    let got = Buffer.alloc(0);
    s.on("error", no).on("close", no).on("connect", () => s.write(line));
    s.on("data", function first(b) {
      got = Buffer.concat([got, b]);
      if (got.length < want.length) return;
      s.off("data", first).off("close", no);
      if (got.subarray(0, want.length).toString() !== want) return no(new Error("another computer"));
      s.pause();
      ok({ s, rest: got.subarray(want.length) });
    });
  });
  const late = new Promise((_, no) => setTimeout(no, 400, new Error("too slow")).unref());
  const won = await Promise.race([Promise.any(all.map(one)), late]).catch(() => null);
  for (const s of socks) if (s !== won?.s) s.destroy();
  return won;
}
const remember = (box) => appendFileSync(made, `${box}\n`);
if (cmd === "invite") {
  if (rest.some((m) => !/^(cpus|mem)=\d+$/.test(m))) fail("usage: tabbox invite [cpus=4] [mem=2048]", 2);
  const pub = pubKey().replaceAll("+", "-").replaceAll("/", "_"), key = siteKey();
  if (!(await fetch(`${base}/access/${key ?? ""}`)).ok) fail("this site needs a key: set TABBOX_KEY");
  if (!poolSecret()) writeFileSync(poolFile, `${pool() || random(24)}\n${random(32)}\n`, { mode: 0o600 });
  const link = `${base}/#${[`pool=${pool()}`, `pub=${pub}`, `s=${poolSecret()}`, ...(key ? [`key=${key}`] : []), ...rest].join("&")}`;
  const size = rest.length ? ` ${rest.join(" ")}` : "";
  console.log(`A phone, a tablet, or anything with a browser: open this link.\n\n${link}\n`);
  if (process.stdout.isTTY) {
    // Made here: the link holds the secret, and the site must not see it.
    const qr = await import(new URL("./tabbox-qr.mjs", import.meta.url)).then((m) => m.renderUnicodeCompact(link, { border: 2 }), () => `No QR code. Run this again: curl -fsSL ${base}/setup | sh`);
    // Dark on light, whatever the colors of the terminal: phones do not read the reverse.
    console.log(qr.split("\n").map((l) => `\x1b[38;5;16;48;5;231m${l}\x1b[0m`).join("\n"));
  }
  console.log(`A Mac or Linux computer, at full speed: paste this in its terminal.\n\ncurl -fsSL ${base}/host | sh -s -- '${link.replace(/&(cpus|mem)=\d+/g, "")}'${size}\n`);
  console.log(`Windows, at full speed: paste this in PowerShell.\n\n& ([scriptblock]::Create((irm ${base}/host.ps1))) '${link.replace(/&(cpus|mem)=\d+/g, "")}'${size}\n`);
  console.log(`Watch your devices: ${base}/#cloud=${pool()}`);
  process.exit(0);
}
if (cmd === "new") {
  const label = rest.find((a) => !a.includes("=")) ?? "tab", more = rest.filter((a) => a.includes("="));
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(label) || rest.length > more.length + 1 || more.some((m) => !/^(cpus|mem)=\d+$/.test(m))) fail("usage: tabbox new [label] [cpus=8] [mem=4096]", 2);
  const box = `${label}-${random(10)}`;
  const pub = pubKey().replaceAll("+", "-").replaceAll("/", "_"), key = siteKey();
  if (!(await fetch(`${base}/access/${key ?? ""}`)).ok) fail("this site needs a key: set TABBOX_KEY");
  remember(box);
  console.log(`${base}/#${[`name=${box}`, `pub=${pub}`, ...(key ? [`key=${key}`] : []), ...more].join("&")}\nssh ${box}.tab`);
  process.exit(0);
}
if (cmd === "add") {
  const [box, code] = rest;
  if (!NAME.test(box ?? "") || !code) fail("usage: tabbox add <name> <code>", 2);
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
const mine = () => { try { return [...new Set(readFileSync(made, "utf8").split("\n").filter(Boolean))].filter((n) => NAME.test(n)).slice(-50); } catch { return []; } };
/** The devices of the cloud, then the single tabs. */
const status = async () => {
  const cloud = pool() ? trust((await (await fetch(`${base}/pool/${pool()}`)).json()).filter((d) => NAME.test(d.name))) : [], known = new Set(cloud.map((d) => d.name));
  const single = await Promise.all(mine().filter((n) => !known.has(n)).map(async (name) => ({ name, on: await isOnline(name), safe: true })));
  return [...cloud.map((d) => ({ ...d, on: true, cloud: true })), ...single];
};
/** Devices for work: awake, and not a box, which is there for one job. A device of the cloud must prove who it is. */
const usable = (b) => b.on && !b.still && !b.box && b.safe === true;
const online = async () => { const l = (await status()).filter(usable).map((b) => b.name); return l.length ? l : fail("no device is online. Add one: tabbox invite"); };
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
/** Sends an order through the relay, which cannot make or change one, nor the answer. */
const ask = (host, what) => new Promise((done) => {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/box/${host}/ssh`);
  ws.binaryType = "arraybuffer";
  const { nonce, line } = order(what);
  ws.onopen = () => ws.send(Buffer.from(line));
  ws.onmessage = (e) => {
    if (typeof e.data === "string") return;
    let a = {};
    try { a = JSON.parse(Buffer.from(e.data).toString()); } catch {}
    if (a?.error) return done({ error: plain(a.error) });
    const good = typeof a?.proof === "string" && a.proof.length === 64 && timingSafeEqual(Buffer.from(a.proof), Buffer.from(proof("answer", nonce, a.name, a.hostkey)));
    done(good && /^box-[a-z0-9]{8}$/.test(a.name) && HOSTKEY.test(a.hostkey) ? a : { error: `the answer is not from ${host}. NOT USED` });
  };
  ws.onclose = ws.onerror = () => done({ error: `${host} does not answer` });
});
async function newBox(opts) {
  const o = { cpus: 2, mem: 2048, for: 7200 };
  for (const a of opts) {
    const [, k, n, u] = a.match(/^(cpus|mem|for)=(\d+)([mh]?)$/) ?? fail("usage: tabbox box [cpus=2] [mem=2048] [for=2h]", 2);
    o[k] = Number(n) * (k === "for" ? (u === "m" ? 60 : 3600) : 1);
  }
  const hosts = (await status()).filter((b) => usable(b) && b.native).sort((a, b) => a.load - b.load || b.cpus - a.cpus);
  if (!hosts.length) fail("boxes need a computer with tabbox-host. See: tabbox invite");
  let why = "";
  for (const h of hosts) {
    const r = await ask(h.name, { do: "box", name: h.name, ...o });
    if (r.name) {
      appendFileSync(knownFile, `${r.name}.tab ssh-ed25519 ${r.hostkey}\n`);
      const d = directTo();
      replaceFile(directFile, JSON.stringify({ ...d, [r.name]: d[h.name] ?? [] }));
      return { name: r.name, host: h.name };
    }
    why = r.error;
  }
  fail(why);
}
if (cmd === "box") {
  if (rest[0] === "rm") {
    const n = (rest[1] ?? "").replace(/\.tab$/, "");
    if (!/^box-[a-z0-9]{8}$/.test(n)) fail("usage: tabbox box rm <name>", 2);
    // The box itself passes the order to its computer.
    const r = await ask(n, { do: "rm", name: n });
    if (r.error) fail(r.error);
    console.log(`deleted ${n}`);
    process.exit(0);
  }
  const b = await newBox(rest);
  console.error(`tabbox: on ${b.host}`);
  console.log(`ssh ${b.name}.tab`);
  process.exit(0);
}
if (cmd === "once") {
  if (!rest.length) fail("usage: tabbox once <command>", 2);
  const b = await newBox([]), p = spawn("ssh", ["-o", "LogLevel=ERROR", "-o", "ControlPath=none", `${b.name}.tab`, rest.join(" ")], { stdio: "inherit" });
  process.on("SIGINT", () => {});
  const code = await new Promise((r) => p.on("close", (c) => r(c ?? 255)));
  await ask(b.name, { do: "rm", name: b.name });
  process.exit(code);
}
if (cmd === "list") {
  const all = await status();
  if (!all.length) fail("no devices yet. Add one: tabbox invite");
  for (const b of all) console.log(plain(`${b.on ? "online " : "offline"} ${`${b.name}.tab`.padEnd(28)}${b.cloud ? ` ${b.cpus} CPU${b.cpus > 1 ? "s" : ""}, ${b.memory} MB, ${b.still || `${Math.round(b.load * 100)}% busy`}${b.native ? ", full speed" : ""}${b.safe ? "" : ", NOT USED: open the new link of `tabbox invite` on it"}` : ""}`).trimEnd());
  process.exit(0);
}
if (cmd === "run") {
  // A tab is about 15 times slower than the computer itself, so a computer with tabbox-host goes first until it is full.
  const on = (await status()).filter(usable).sort((a, b) => (b.native && b.load < 0.8) - (a.native && a.load < 0.8) || (a.load ?? 0) - (b.load ?? 0) || (b.cpus ?? 1) - (a.cpus ?? 1));
  if (!on.length) fail("no device is online. Add one: tabbox invite");
  console.error(`tabbox: on ${on[0].name}`);
  const p = spawn("ssh", ["-o", "LogLevel=ERROR", `${on[0].name}.tab`, ...(rest.length ? [rest.join(" ")] : [])], { stdio: "inherit" });
  process.exit(await new Promise((r) => p.on("close", (c) => r(c ?? 255))));
}
if (cmd === "open") {
  const n = (rest[0] ?? "").replace(/\.tab$/, ""), port = Number(rest[1]);
  if (!NAME.test(n) || !(port > 0 && port < 65536)) fail("usage: tabbox open <name> <port>", 2);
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
  const queue = lines.map((line, i) => ({ i, line, tries: 0 })), results = [], where = {}, channels = new Set();
  let done = 0, shown = 0, failed = 0;
  const all = () => done === lines.length;
  const settle = (n, job, r) => {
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
    if (all()) for (const c of channels) c.end();
  };
  // Runs in the device: a job per line (base64), and for each one "<exit code> <bytes of stdout> <bytes of stderr> <start> <end>", then both.
  const LOOP = `d=$(mktemp -d); trap 'rm -rf $d' EXIT; while read -r l; do echo "$l" | base64 -d > $d/c; read -r s _ < /proc/uptime; sh $d/c > $d/o 2> $d/e < /dev/null; c=$?; read -r t _ < /proc/uptime; echo "$c $(wc -c < $d/o) $(wc -c < $d/e) $s $t"; cat $d/o $d/e; done`;
  /** One open channel. While jobs are short it gets the next ones before it asks, so the way there and back costs no time. */
  const channel = (n) => new Promise((closed) => {
    const p = spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", `${n}.tab`, LOOP], { stdio: ["pipe", "pipe", "ignore"] });
    const mine = [];
    let buf = Buffer.alloc(0), ahead = 1;
    const self = {
      name: n,
      hangUp: () => p.kill(),
      took: 0,
      end: () => p.stdin.end(),
      /** Would the others finish everything before this one finishes one more? Then it is too slow to help. */
      late() {
        const others = [...channels].filter((c) => c !== self && c.took);
        return self.took > queue.length / others.reduce((sum, c) => sum + 1 / c.took, 0) + Math.min(...others.map((c) => c.took));
      },
      // Never more than a fair share: a slow device must not sit on jobs that an idle one could run.
      give() {
        while (queue.length && !self.late() && mine.length < Math.max(1, Math.min(ahead, queue.length / channels.size))) {
          const job = queue.shift();
          mine.push(job);
          p.stdin.write(`${Buffer.from(template.includes("{}") ? template.replaceAll("{}", () => quote(job.line)) : `${template} ${quote(job.line)}`).toString("base64")}\n`);
        }
      },
    };
    channels.add(self);
    p.stdin.on("error", () => {});
    p.stdout.on("data", (b) => {
      buf = Buffer.concat([buf, b]);
      for (;;) {
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        const [code, o, e, from, to] = buf.subarray(0, nl).toString().split(" ").map(Number), start = nl + 1;
        if (buf.length < start + o + e) return;
        settle(n, mine.shift(), { code, out: buf.subarray(start, start + o), err: buf.subarray(start + o, start + o + e) });
        buf = buf.subarray(start + o + e);
        self.took = Math.max(0.03, to - from);
        ahead = Math.min(16, Math.ceil(0.5 / self.took));
        self.give();
      }
    });
    p.on("close", () => {
      channels.delete(self);
      if (mine[0] && ++mine[0].tries >= 5) settle(n, mine.shift(), { code: 255, out: "", err: "" });
      queue.unshift(...mine);
      for (const c of channels) c.give();
      closed();
    });
    self.give();
  });
  /** One per CPU of a device. The jobs of a device that went away go to the others. */
  const worker = async (n) => {
    while (!all()) {
      await channel(n);
      if (all() || !(await isOnline(n).catch(() => false))) return;
      await new Promise((r) => setTimeout(r, 300));
    }
  };
  if (!lines.length) process.exit(0);
  // A device that sleeps or loses its network does not say goodbye.
  setInterval(async () => {
    for (const n of new Set([...channels].map((c) => c.name))) if ((await isOnline(n).catch(() => true)) === false) for (const c of [...channels]) if (c.name === n) c.hangUp();
  }, 15_000).unref();
  const on = (await status()).filter(usable);
  if (!on.length) fail("no device is online. Add one: tabbox invite");
  await Promise.all(on.map(async (b) => {
    const cpus = b.cpus ?? (Number((await inTab(b.name, "nproc")).out) || 0);
    await Promise.all(Array.from({ length: cpus }, () => worker(b.name)));
  }));
  console.error(`tabbox: ${done}/${lines.length} done${failed ? `, ${failed} failed` : ""} (${Object.entries(where).map(([n, c]) => `${n} ${c}`).join(", ")})`);
  process.exit(done < lines.length || failed ? 1 : 0);
}
if (!cmd || !NAME.test(cmd.replace(/\.tab$/, ""))) { console.error(HELP); process.exit(cmd === "help" ? 0 : 2); }

const name = (process.argv[2] ?? "").replace(/\.tab$/, "");
let ws;
// ssh takes the first host key of a name that it does not know. That is fine for a single tab, which we asked for by name,
// but a device of the cloud must have shown its sealed key first. If not, the relay could give us its own.
const pinned = () => { try { return readFileSync(knownFile, "utf8").split("\n").some((l) => l.startsWith(`${name}.tab `)); } catch { return false; } };
if (poolSecret() && !mine().includes(name) && !(pinned() && name in directTo())) {
  await status().catch(() => {});
  if (!pinned()) { console.error(`tabbox: ${name}: not one of your devices. A device of yours: open the new link of \`tabbox invite\` on it. A tab of another person: tabbox add`); process.exit(1); }
}
// Exit by hand: a WebSocket takes up to 10 s to finish closing.
const end = (code, why = "") => process.stderr.write(why && `tabbox: ${name}: ${plain(why)}\n`, () => process.stdout.write("", () => process.exit(code)));
/**
 * The next commands should not wait for a handshake: leave a connection open behind this one, for 5 minutes. ssh finds it
 * by its ControlPath. It is not this connection, because ssh hides the errors of a ProxyCommand that stays behind.
 */
function keepOneOpen() {
  const sock = `${homedir()}/.ssh/cm-${name}.tab`;
  // SSH on Windows cannot share a connection.
  if (process.env.TABBOX_MASTER || process.platform === "win32" || !existsSync(`${homedir()}/.ssh/tabbox.conf`)) return;
  // ssh did not use it, so it is dead, unless another ssh is making it now.
  try { if (Date.now() - statSync(sock).mtimeMs < 15_000) return; rmSync(sock); } catch {}
  spawn("ssh", ["-M", "-o", "ControlPersist=300", "-o", "BatchMode=yes", `${name}.tab`, "true"], { detached: true, stdio: "ignore", env: { ...process.env, TABBOX_MASTER: "1" } }).on("error", () => {}).unref();
}
function connect(tries) {
  let refused = false;
  // A computer with tabbox-host starts nothing before it saw a signed order. Its proof comes before the first byte of SSH.
  const asked = Array.isArray(directTo()[name]) ? order({ do: "ssh", name }) : null, want = asked && HELLO(asked.nonce);
  let got = Buffer.alloc(0), open = !asked;
  const heard = (b) => {
    if (open) return process.stdout.write(b);
    got = Buffer.concat([got, b]);
    if (got[0] === 123) return got.includes(10) && end(1, JSON.parse(got.toString()).error); // "{": it says why not
    if (got.length < want.length) return;
    if (got.subarray(0, want.length).toString() !== want) return end(1, "the answer is not from this device. NOT USED");
    open = true;
    process.stdout.write(got.subarray(want.length));
  };
  ws = new WebSocket(`${base.replace(/^http/, "ws")}/box/${name}/ssh`);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    if (asked) ws.send(Buffer.from(asked.line));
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
  ws.onmessage = (e) => (typeof e.data === "string" ? end(e.data ? 1 : 0, e.data) : heard(Buffer.from(e.data)));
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
const direct = await near(name).catch(() => null);
if (direct) {
  keepOneOpen();
  const { s, rest: first } = direct;
  process.stdout.write(first);
  s.on("error", () => end(1, "connection lost")).on("close", () => end(0));
  s.pipe(process.stdout);
  process.stdin.pipe(s);
  process.stdout.on("error", () => s.destroy());
} else {
  connect(4);
  process.stdout.on("error", () => ws.close(1000));
}
