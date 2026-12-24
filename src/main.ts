// The tab side: boots Linux (unkernel), starts sshd in it, and joins relay clients to sshd.
import { front } from "./front.ts";
import { checkSupport, createKernel, type GuestSocket, type KernelHandle } from "unkernel";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string) => { for (const s of ["start", "consent", "running", "private", "cloud"]) $(s).hidden = s !== id; $("app").hidden = id === "start"; };
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch {} },
};
const random = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b & 31]).join("");
const validKey = (k: string | null) => (k && /^[a-z0-9]{16,64}$/.test(k) ? k : "");
const wsOrigin = location.origin.replace(/^http/, "ws");

const args = new URLSearchParams(location.hash.slice(1));
// A site with an ACCESS_KEY: the key comes in the link. The owner opens /#key=... once and it stays in this browser.
const key = validKey(args.get("key")) || validKey(store.get("key"));
const cores = navigator.hardwareConcurrency || 2;
const kind = (() => {
  const ua = navigator.userAgent, touch = navigator.maxTouchPoints > 1;
  if (/FamilyHub/i.test(ua)) return "fridge";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touch)) return "ipad";
  if (/iPhone/.test(ua)) return "iphone";
  if (/Tizen|Web0S|SMART-TV|BRAVIA|\bTV\b/i.test(ua)) return "tv";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "android" : "tablet";
  return /CrOS/.test(ua) ? "chromebook" : /Macintosh/.test(ua) ? "mac" : /Windows/.test(ua) ? "windows" : /Linux/.test(ua) ? "linux" : "device";
})();
const small = ["iphone", "ipad", "android", "tablet", "tv", "fridge"].includes(kind);
// Leave two cores for the owner of the computer.
const cpus = Math.max(1, Math.min(8, Number(args.get("cpus")) || 4, Math.max(1, cores - 2)));
// At most half of the computer's memory.
const half = ((navigator as { deviceMemory?: number }).deviceMemory ?? 8) * 512;
const memoryMiB = Math.max(256, Math.min(small ? 1024 : 8192, half, Number(args.get("mem")) || (small ? 512 : 2048)));
const size = `${cpus} CPU${cpus > 1 ? "s" : ""}, ${memoryMiB >= 1024 ? `${+(memoryMiB / 1024).toFixed(1)} GB` : `${memoryMiB} MB`} of memory`;

for (const id of ["setupCmd", "inviteCmd", "mapCmd", "agentCmd", "addCmd", "sshCmd"]) copyButton($(id));
function copyButton(b: HTMLElement) {
  b.onclick = async () => {
    await navigator.clipboard.writeText(b.dataset.text ?? b.textContent ?? "").catch(() => {});
    b.classList.add("done");
    setTimeout(() => b.classList.remove("done"), 1500);
  };
}

// --- Start screen -----------------------------------------------------------------------------------------------
function start() {
  show("start");
  $("setupCmd").textContent = `curl -fsSL ${location.origin}/setup | sh`;
  $("agentCmd").textContent = `Read ${location.origin}/agents.md and run my tests on my devices`;
  front($("stage"));
  // No SSH key in the link: the tab shows a code, and the computer that has it gets in (see addKey).
  $("here").onclick = () => {
    const name = `${kind}-${random(8)}`;
    history.pushState(null, "", `/#${new URLSearchParams({ name, ...(key && { key }) })}`);
    run(name, "");
  };
}

/** An ed25519 public key, the only kind that gets in. In links "+" and "/" are "-" and "_". */
const validPub = (s: string) => /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(s);

function wispUrl() {
  const other = args.get("wisp");
  if (other && !other.startsWith("wss://")) throw new Error("The wisp address must start with wss://");
  return other ?? `${wsOrigin}/wisp/${key && `${key}/`}`;
}

// --- The box ----------------------------------------------------------------------------------------------------
const say = (s: string, note = "") => { $("state").textContent = s; $("note").textContent = note; };
let vm: KernelHandle | null = null;
let stopped = false;

async function stop(why: string, note = "") {
  stopped = true;
  for (const id of ["live", "terminal", "details", "add", "pause", "stop"]) $(id).hidden = true;
  relay?.close();
  cable?.close();
  say(why, note);
  document.title = "tabbox";
  clearInterval(sampling);
  const k = vm;
  vm = null;
  if (!k) return;
  await k.sync({ timeout: 5000 }).catch(() => {});
  await k.stop().catch(() => {});
}

// Runs as root in the guest. The key of the link comes in on stdin; without one, the keys added by code stay. The host key stays on this browser's disk, so it is stable.
const SSHD = `set -e
[ -x /usr/sbin/sshd ] || apk add -q openssh-server openssh-sftp-server
[ -s /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
mkdir -p -m 700 /root/.ssh /run/sshd /var/empty
grep -q '/community$' /etc/apk/repositories || sed -n 's|/main$|/community|p' /etc/apk/repositories >> /etc/apk/repositories
grep -qs '^registry=' /root/.npmrc || printf 'registry=http://npm.tabbox/\\nupdate-notifier=false\\naudit=false\\nfund=false\\n' >> /root/.npmrc
umask 077; key=$(cat); touch /root/.ssh/authorized_keys
[ -z "$key" ] || echo "$key" > /root/.ssh/authorized_keys
sed -i 's/^root:[!*]*:/root:*:/' /etc/shadow
hostname "$1"
# Everything that comes in over SSH lives in one cgroup, so the owner of the computer can pause it.
cg=/sys/fs/cgroup; [ -e $cg/cgroup.procs ] || mount -t cgroup2 none $cg 2>/dev/null || true
mkdir -p $cg/ssh 2>/dev/null && echo $$ > $cg/ssh/cgroup.procs || true
# No penalties: every client comes from 127.0.0.1 here, so one with a wrong key would lock out the others.
/usr/sbin/sshd -o ListenAddress=127.0.0.1 -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no \\
  -o PermitRootLogin=prohibit-password -o HostKey=/etc/ssh/ssh_host_ed25519_key -o AllowTcpForwarding=yes -o UseDNS=no -o MaxSessions=64 -o MaxStartups=64 -o PerSourcePenalties=no
echo $$ > $cg/cgroup.procs || true
sync
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | cut -d' ' -f2
grep -c . /root/.ssh/authorized_keys || true
[ -e $cg/ssh/cgroup.freeze ] && echo pause || echo no`;

async function run(name: string, pub: string) {
  show("running");
  store.set(`ok:${name}`, location.hash);
  $("stop").onclick = () => stop("Stopped");
  try {
    const support = await checkSupport();
    if (!support.ok) return stop("This browser cannot run it", support.problems.join(" "));
    say("Starting Linux");
    // One tab owns a box's disk.
    const held = await new Promise<boolean>((ok) => navigator.locks.request(`box:${name}`, { ifAvailable: true }, (l) => { ok(!!l); return l ? new Promise(() => {}) : undefined; }));
    if (!held) return stop("Already running in another tab");
    navigator.storage?.persist?.().catch(() => {});
    // The kernel reads its image with Range requests: blob URLs answer them, static assets do not. It is 4 MB.
    const image = URL.createObjectURL(await (await fetch("/alpine.erofs")).blob());
    const k = await createKernel({
      worker: true,
      distro: image,
      memoryMiB,
      memoryFallbackMiB: [1024, 512, 256],
      cpus,
      disks: [{ kind: "data", template: "bundled", mode: "persistent", name }],
      net: { kind: "net", backend: { kind: "wisp", servers: [wispUrl()], routes: { "npm.tabbox": `${location.origin}/npm` } } },
    } as Parameters<typeof createKernel>[0]);
    if (stopped) return void k.stop();
    vm = k;
    k.exited.then((r) => { if (!stopped) stop("Linux stopped", `${r.kind} ${r.reason ?? ""}`); });
    if (pub) say("Starting SSH");
    else {
      say(shared);
      terminal(k).catch((e) => say("The terminal stopped", (e as Error).message)); // SSH can come later
    }
    const r = await k.exec("sh", ["-c", SSHD, "sh", name.slice(0, 63)], { user: "root", input: pub && `ssh-ed25519 ${pub}\n` });
    if (r.exitCode !== 0) return stop("SSH did not start", r.stderr.slice(-300));
    const [hostkey, keys, canPause] = r.stdout.trim().split("\n");
    $("hostkey").textContent = hostkey;
    code = keys === "0" ? random(12) : "";
    $("addCmd").textContent = $("addCmd").dataset.text = `tabbox add ${name} ${code}`;
    $("size2").textContent = size;
    $("sshCmd").textContent = $("sshCmd").dataset.text = `ssh ${name}.tab`;
    connectRelay(name);
    if (pool) join(name);
    keepAwake();
    if (pub) {
      $("pause").hidden = canPause !== "pause";
      await watch(k, name);
    }
  } catch (e) {
    stop("Could not start", (e as Error).message);
  }
}

// --- Relay ------------------------------------------------------------------------------------------------------
const OPEN = 0, DATA = 1, CLOSE = 2;
let relay: WebSocket | null = null;
/** A phone that changes its network can hold a dead socket that looks open. No answer to a ping: close it, and the owner of the socket connects again. */
function keepAlive(ws: WebSocket) {
  let alive = true;
  ws.addEventListener("message", () => { alive = true; });
  const t = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!alive) { clearInterval(t); ws.close(); ws.dispatchEvent(new CloseEvent("close")); return; }
    alive = false;
    ws.send("ping");
  }, 30_000);
  ws.addEventListener("close", () => clearInterval(t), { once: true });
}
/** While the tab has no key: whoever has this code (it is on the screen) can add one, once. */
let code = "";
let wrong = 0;
const access = () => { $("add").hidden = !code; };

/** `tabbox add <name> <code>` sends "TABBOX-ADD <code> <key>" where SSH would send its version. */
async function addKey(line: string): Promise<boolean> {
  const [, given, pub] = line.trim().split(" ");
  if (!code || wrong >= 10) return false;
  if (given !== code || !validPub(pub ?? "")) { wrong++; return false; }
  code = "";
  const r = await vm!.exec("sh", ["-c", "cat >> /root/.ssh/authorized_keys && sync"], { user: "root", input: `ssh-ed25519 ${pub}\n` });
  access();
  return r.exitCode === 0;
}

function connectRelay(name: string) {
  let secret = store.get(`secret:${name}`);
  if (!secret) store.set(`secret:${name}`, (secret = random(32)));
  const ws = (relay = new WebSocket(`${wsOrigin}/box/${name}/host`, ["tabbox", secret, ...(key ? [key] : [])]));
  ws.binaryType = "arraybuffer";
  const clients = new Map<number, (b: Uint8Array | null) => void>();
  const count = () => { $("sessions").textContent = String(clients.size); document.title = clients.size ? `(${clients.size}) ${name}` : name; };
  const send = (id: number, type: number, body?: Uint8Array) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const b = new Uint8Array(5 + (body?.length ?? 0));
    new DataView(b.buffer).setUint32(0, id, true);
    b[4] = type;
    if (body) b.set(body, 5);
    ws.send(b);
  };
  keepAlive(ws);

  ws.onopen = () => { $("details").hidden = false; access(); say(paused ? "Paused" : shared); count(); };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") return;
    const v = new DataView(e.data as ArrayBuffer), id = v.getUint32(0, true), type = v.getUint8(4);
    if (type === OPEN) join(id);
    else if (type === DATA) clients.get(id)?.(new Uint8Array(e.data as ArrayBuffer, 5));
    else clients.get(id)?.(null);
  };
  ws.onclose = (e) => {
    ws.onclose = ws.onmessage = null;
    for (const end of clients.values()) end(null);
    clients.clear();
    if (stopped) return;
    if (e.code === 4403 || e.code === 4409) return void stop("Not shared", e.reason);
    say("Reconnecting");
    setTimeout(() => !stopped && connectRelay(name), 2000);
  };

  /** One SSH client: bytes both ways between the relay and sshd. Bytes that arrive before sshd answers wait in the chain. */
  function join(id: number) {
    const sock = vm!.connect(22);
    let chain: Promise<unknown> = sock.then((s: GuestSocket) => s.writable.getWriter());
    const writer = chain as Promise<WritableStreamDefaultWriter<Uint8Array>>;
    let first = true;
    clients.set(id, (b) => {
      const line = first && b ? new TextDecoder().decode(b.subarray(0, 200)) : "";
      first = false;
      if (line.startsWith("TABBOX-ADD ")) {
        return void addKey(line).catch(() => false).then((ok) => { send(id, DATA, new TextEncoder().encode(ok ? "TABBOX-OK" : "TABBOX-NO")); send(id, CLOSE); clients.get(id)?.(null); });
      }
      // ponytail: no flow control here; SSH's own window (about 2 MB per channel) bounds what can queue.
      if (b) return void (chain = chain.then(async () => (await writer).write(b)).catch(() => {}));
      clients.delete(id);
      count();
      sock.then((s) => s.close()).catch(() => {});
    });
    count();
    (async () => {
      try {
        const reader = (await sock).readable.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          send(id, DATA, value);
        }
      } catch {}
      send(id, CLOSE);
      clients.get(id)?.(null);
    })();
  }
}

// --- What the page shows while it runs ----------------------------------------------------------------------------
let sampling = 0;
let paused = false;
const shared = args.get("pub") ? (args.get("pool") ? "This device is shared" : "This tab is shared") : "Linux in this tab";

/** For the owner of a borrowed computer: how busy it is and with what, and a way to pause it. */
async function watch(k: KernelHandle, name: string) {
  $("pause").onclick = async () => {
    paused = !paused;
    await k.exec("sh", ["-c", `echo ${paused ? 1 : 0} > /sys/fs/cgroup/ssh/cgroup.freeze`], { user: "root" });
    $("pause").textContent = paused ? "Continue" : "Pause";
    say(paused ? "Paused" : shared);
  };
  const bars = $("graph");
  bars.replaceChildren(...Array.from({ length: 60 }, () => document.createElement("i")));
  let ask: WritableStreamDefaultWriter<Uint8Array> | null = null, waiting = 0, heard = Date.now(), run = 0, self = "", old: { kill(s?: string): void } | null = null;
  let last: { total: number; busy: number; cpu: Map<string, number> } | null = null;
  const nl = new TextEncoder().encode("\n");
  // One tab of another person: asks only while somebody can see it.
  const sample = () => {
    if (stopped) return;
    // unkernel sometimes stops delivering this stream (1 start in 9 when SSH connections open at once): start another one.
    if ((pool || waiting) && Date.now() - Math.max(heard, waiting) > 6000) return void start().catch(() => {});
    if (!pool && !waiting && !document.hidden && ask) { waiting = Date.now(); ask.write(nl).catch(() => {}); }
  };
  sampling = window.setInterval(sample, 1000);
  $("live").hidden = false;

  const draw = (text: string) => {
    const lines = text.split("\n");
    const cpu = lines.find((l) => l.startsWith("cpu "))!.trim().split(/\s+/).slice(1, 9).map(Number);
    const total = cpu.reduce((a, b) => a + b, 0), now = { total, busy: total - cpu[3] - cpu[4], cpu: new Map<string, number>() };
    const names = new Map<string, string>();
    for (const l of lines) {
      const m = l.match(/^(\d+) \((.*)\) \S (\d+) (.*)$/);
      if (!m || m[3] === "2" || m[1] === self || m[3] === self || m[2].startsWith("sshd")) continue;
      const f = m[4].split(" ");
      names.set(m[1], m[2]);
      now.cpu.set(m[1], Number(f[9]) + Number(f[10])); // utime + stime
    }
    if (last && now.total > last.total) {
      const d = now.total - last.total, load = Math.min(1, (now.busy - last.busy) / d);
      const use = new Map<string, number>();
      for (const [pid, t] of now.cpu) use.set(names.get(pid)!, (use.get(names.get(pid)!) ?? 0) + (t - (last.cpu.get(pid) ?? 0)) / d);
      const top = [...use].filter(([, u]) => u > 0.02).sort((a, b) => b[1] - a[1]).slice(0, 4);
      const bar = bars.firstElementChild as HTMLElement;
      bar.style.height = `${Math.max(2, load * 100)}%`;
      bars.append(bar);
      $("load").textContent = `${Math.round(load * 100)}% of ${cpus} CPU${cpus > 1 ? "s" : ""}`;
      $("programs").textContent = top.length ? top.map(([n]) => n).join(", ") : load > 0.1 ? "Short commands" : "Nothing";
      if (pool) tell(name, load, load > 0.02 ? top.map(([n]) => n).join(", ") : "");
    }
    last = now;
    const mem = (k: string) => Number(lines.find((l) => l.startsWith(k))?.match(/\d+/)?.[0]) / 1024;
    $("memory").textContent = `${Math.round(mem("MemTotal") - mem("MemAvailable"))} of ${memoryMiB} MB`;
  };
  async function start() {
    const mine = ++run;
    old?.kill("KILL");
    heard = Date.now();
    waiting = 0;
    self = "";
    // In a cloud, Linux keeps the time: a browser slows down the timers of a page that nobody sees, and the owner wants the load.
    // One printf for each sample: many small writes make the stall above more likely.
    const p = await k.spawn("sh", ["-c", `echo $$; while ${pool ? "sleep 1" : "read -r _"}; do printf '%s\\nEND\\n' "$(head -n1 /proc/stat; grep -E '^Mem(Total|Available)' /proc/meminfo; cat /proc/[0-9]*/stat 2>/dev/null)"; done`], { pty: false, user: "root" });
    old = p;
    p.stderr.cancel();
    ask = p.stdin.getWriter();
    const reader = p.stdout.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>).getReader();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done || mine !== run) return void reader.cancel().catch(() => {});
      heard = Date.now();
      buf += value;
      if (!self && buf.includes("\n")) { self = buf.slice(0, buf.indexOf("\n")); buf = buf.slice(self.length + 1); }
      const end = buf.indexOf("END\n");
      if (end < 0) continue;
      draw(buf.slice(0, end));
      buf = buf.slice(end + 4);
      waiting = 0;
    }
  }
  start().catch(() => {});
}

/** For your own computer: a shell in the page. */
async function terminal(k: KernelHandle) {
  const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
  document.body.classList.add("wide");
  $("terminal").hidden = false;
  const css = getComputedStyle(document.documentElement);
  const t = new Terminal({ fontFamily: css.getPropertyValue("--mono"), fontSize: 14, cursorBlink: true, theme: { background: "#000000", foreground: "#f5f5f5", cursor: "#64d2ff", selectionBackground: "#333333" } });
  const fit = new FitAddon();
  t.loadAddon(fit);
  t.open($("terminal"));
  fit.fit();
  new ResizeObserver(() => fit.fit()).observe($("terminal"));
  t.focus();
  while (!stopped) {
    const sh = await k.spawn("sh", ["-l"], { user: "root", cwd: "/root", cols: t.cols, rows: t.rows });
    const typed = t.onData((d) => void sh.write(d).catch(() => {})), sized = t.onResize(({ cols, rows }) => sh.resize(cols, rows));
    await sh.output.pipeTo(new WritableStream<Uint8Array>({ write: (b) => new Promise<void>((r) => t.write(b, r)) })).catch(() => {});
    typed.dispose();
    sized.dispose();
    // `exit` starts a new shell. The pause keeps a shell that cannot start from using the CPU.
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Keep the screen on while the tab is visible, and stop before the battery is empty. */
async function keepAwake() {
  const lock = () => { if (!document.hidden && !stopped) navigator.wakeLock?.request("screen").catch(() => {}); };
  document.addEventListener("visibilitychange", lock);
  lock();
  type Battery = EventTarget & { charging: boolean; level: number };
  const b = await (navigator as { getBattery?: () => Promise<Battery> }).getBattery?.().catch(() => null);
  if (!b) return;
  const check = () => { if (!stopped && !b.charging && b.level <= 0.2) stop("Stopped at 20% battery", "Plug in and reload to share again."); };
  b.addEventListener("levelchange", check);
  b.addEventListener("chargingchange", check);
  check();
}

addEventListener("pagehide", () => { vm?.sync({ timeout: 1000 }).catch(() => {}); });
addEventListener("hashchange", () => location.reload());
addEventListener("popstate", () => location.reload());

/** A link that adds this device to a cloud: it takes a name of its own, and keeps it. */
function pooled(id: string) {
  const old = store.get(`pool:${id}`);
  if (old) return old;
  const n = `${kind}-${random(8)}`;
  store.set(`pool:${id}`, n);
  return n;
}
const validPool = (s: string | null) => (s && /^[a-z0-9]{20,40}$/.test(s) ? s : "");
const pool = validPool(args.get("pool"));
let cable: WebSocket | null = null;
let lastTold = "";
/** Tells the cloud that this device is here, and how busy it is. */
function join(name: string) {
  const ws = (cable = new WebSocket(`${wsOrigin}/pool/${pool}/join`));
  keepAlive(ws);
  ws.onopen = () => { lastTold = ""; tell(name, 0, ""); };
  ws.onclose = () => { ws.onclose = null; if (!stopped) setTimeout(() => !stopped && join(name), 2000); };
}
function tell(name: string, load: number, running: string) {
  // Steps of 5%: an idle device says nothing, so the server can sleep.
  const s = JSON.stringify({ name, kind, cpus, memory: memoryMiB, load: Math.round(load * 20) / 20, running });
  if (s !== lastTold && cable?.readyState === WebSocket.OPEN) { lastTold = s; cable.send(s); }
}

const COLORS = ["blue", "yellow", "green", "purple", "pink"];
/** The owner's view: every device, filled as far as it is busy. */
function cloud(id: string) {
  show("cloud");
  document.body.classList.add("wide");
  const nodes = new Map<string, HTMLElement>();
  const draw = (all: { name: string; kind: string; cpus: number; memory: number; load: number; running: string }[]) => {
    const n = all.reduce((a, d) => a + d.cpus, 0);
    $("total").textContent = all.length ? `${all.length} device${all.length > 1 ? "s" : ""}, ${n} CPU${n > 1 ? "s" : ""}` : "No devices";
    $("cloudNote").textContent = all.length ? "" : "Run tabbox invite and open the link on a device.";
    for (const [k, el] of nodes) if (!all.some((d) => d.name === k)) { el.remove(); nodes.delete(k); }
    for (const d of all) {
      let el = nodes.get(d.name);
      if (!el) {
        el = document.createElement("div");
        el.className = "node";
        el.innerHTML = `<i class="fill"></i>${["", "dark"].map((c) => `<div class="text ${c}"${c && ' aria-hidden="true"'}><b></b><small></small><span></span></div>`).join("")}`;
        const used = [...nodes.values()].map((x) => x.dataset.c);
        const c = (el.dataset.c = COLORS.find((x) => !used.includes(x)) ?? COLORS[nodes.size % COLORS.length]);
        el.style.setProperty("--c", `var(--${c})`);
        nodes.set(d.name, el);
        $("devices").append(el);
      }
      el.style.setProperty("--load", String(d.load));
      for (const b of el.querySelectorAll("b")) b.textContent = d.kind;
      for (const b of el.querySelectorAll("small")) b.textContent = `${d.name.split("-").pop()}, ${d.cpus} CPU${d.cpus > 1 ? "s" : ""}`;
      for (const b of el.querySelectorAll("span")) b.textContent = d.running;
    }
  };
  (function watch() {
    const ws = new WebSocket(`${wsOrigin}/pool/${id}/watch`);
    keepAlive(ws);
    ws.onmessage = (e) => { if (e.data !== "pong") draw(JSON.parse(e.data)); };
    ws.onclose = () => { ws.onclose = null; $("cloudNote").textContent = "Reconnecting"; setTimeout(watch, 2000); };
  })();
}

const name = pool && args.get("pub") ? pooled(pool) : args.get("name"), pub = (args.get("pub") ?? "").replaceAll("-", "+").replaceAll("_", "/");
if (name && /^[a-z0-9][a-z0-9-]{7,47}$/.test(name) && (!pub || validPub(pub))) open(name, pub);
else if (validPool(args.get("cloud"))) cloud(args.get("cloud")!);
else home();

function siteOpen() { return fetch(`/access/${key}`).then((r) => r.ok, () => false); }

async function open(name: string, pub: string) {
  const invalid = (why: string) => { show("running"); return stop("This link is not valid", why); };
  const before = store.get(`ok:${name}`);
  // A name keeps its disk, so it stays with the key it was shared with.
  if (before && (new URLSearchParams(before.slice(1)).get("pub") ?? "") !== (args.get("pub") ?? "")) return invalid("This name belongs to another person.");
  if (!(await siteOpen())) return invalid("Ask for a new one.");
  // Only the exact link that was accepted here starts alone. Another size or proxy asks again.
  if (before === location.hash) return run(name, pub);
  show("consent");
  $("size").textContent = size;
  if (pool) { $("what").textContent = "this device"; $("share").textContent = "Share this device"; }
  $("share").onclick = () => run(name, pub);
}

async function home() {
  if (args.get("key") && key) { store.set("key", key); history.replaceState(null, "", "/"); }
  if (await siteOpen()) start();
  else show("private");
}
