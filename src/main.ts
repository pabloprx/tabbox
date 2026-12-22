// The tab side: boots Linux (unkernel), starts sshd in it, and joins relay clients to sshd.
import { checkSupport, createKernel, type GuestSocket, type KernelHandle } from "unkernel";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string) => { for (const s of ["start", "consent", "running", "private"]) $(s).hidden = s !== id; };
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
// Leave two cores for the owner of the computer.
const cpus = Math.max(1, Math.min(8, Number(args.get("cpus")) || 4, Math.max(1, cores - 2)));
// At most half of the computer's memory.
const half = ((navigator as { deviceMemory?: number }).deviceMemory ?? 8) * 512;
const memoryMiB = Math.max(256, Math.min(8192, half, Number(args.get("mem")) || 2048));
const size = `${cpus} CPU${cpus > 1 ? "s" : ""}, ${memoryMiB >= 1024 ? `${+(memoryMiB / 1024).toFixed(1)} GB` : `${memoryMiB} MB`} of memory`;

for (const id of ["setupCmd", "sshCmd"]) copyButton($(id));
function copyButton(b: HTMLElement) {
  b.onclick = async () => {
    await navigator.clipboard.writeText(b.dataset.text ?? b.textContent ?? "").catch(() => {});
    b.classList.add("done");
    setTimeout(() => b.classList.remove("done"), 1500);
  };
}

// --- Start screen -----------------------------------------------------------------------------------------------
const boxes = (): string[] => { try { return JSON.parse(store.get("boxes") ?? "[]"); } catch { return []; } };
const link = (name: string, gh: string) => `${location.origin}/#${new URLSearchParams({ name, gh, ...(key && { key }) })}`;

function start() {
  show("start");
  $("setupCmd").textContent = `curl -fsSL ${location.origin}/setup | sh`;
  $<HTMLInputElement>("gh").value = store.get("gh") ?? "";
  $<HTMLFormElement>("form").onsubmit = async (e) => {
    e.preventDefault();
    const gh = $<HTMLInputElement>("gh").value.trim();
    const how = ((e as SubmitEvent).submitter as HTMLButtonElement | null)?.value;
    $("formError").textContent = "";
    try { await keysOf(gh); } catch (err) { $("formError").textContent = (err as Error).message; return; }
    store.set("gh", gh);
    const name = `${gh.toLowerCase()}-${random(10)}`.replace(/^-+/, "").slice(-48);
    store.set("boxes", JSON.stringify([name, ...boxes()].slice(0, 50)));
    if (how === "link") {
      await navigator.clipboard.writeText(link(name, gh)).catch(() => prompt("Link", link(name, gh)));
      const b = (e as SubmitEvent).submitter!;
      const t = b.textContent;
      b.textContent = "Link copied";
      setTimeout(() => (b.textContent = t), 1500);
      return list();
    }
    history.pushState(null, "", link(name, gh));
    run(name, gh);
  };
  list();
  setInterval(() => { if (!document.hidden && !$("start").hidden) list(); }, 5000);
}

async function list() {
  const names = boxes();
  $("mine").hidden = !names.length;
  const on = await Promise.all(names.slice(0, 20).map((n) => fetch(`/box/${n}`).then((r) => r.json()).then((r) => !!r.online, () => false)));
  $("list").replaceChildren(...names.slice(0, 20).map((n, i) => {
    const li = document.createElement("li"), b = document.createElement("button");
    li.className = on[i] ? "" : "off";
    b.className = "copy";
    b.textContent = `ssh ${n}.tab`;
    b.dataset.text = b.textContent;
    copyButton(b);
    li.append(b);
    return li;
  }));
}

/** The user's public keys, one per line. Only plain key lines pass: no options, no commands. */
async function keysOf(gh: string): Promise<string[]> {
  const r = await fetch(`/keys/${encodeURIComponent(gh)}`);
  if (!r.ok) throw new Error(`GitHub has no user ${gh}`);
  const keys = (await r.text()).split("\n").filter((l) => /^(ssh-|ecdsa-|sk-)[a-z0-9@.-]+ [A-Za-z0-9+/=]+$/.test(l.trim()));
  if (!keys.length) throw new Error(`${gh} has no public SSH key on GitHub`);
  return keys;
}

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
  $("facts").hidden = $("sshCmd").hidden = $("stop").hidden = true;
  relay?.close();
  say(why, note);
  document.title = "tabbox";
  const k = vm;
  vm = null;
  if (!k) return;
  await k.sync({ timeout: 5000 }).catch(() => {});
  await k.stop().catch(() => {});
}

// Runs as root in the guest. Keys come in on stdin. The host key stays on this browser's disk, so it is stable.
const SSHD = `set -e
[ -x /usr/sbin/sshd ] || apk add -q openssh-server openssh-sftp-server
[ -s /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
mkdir -p -m 700 /root/.ssh /run/sshd /var/empty
grep -q '/community$' /etc/apk/repositories || sed -n 's|/main$|/community|p' /etc/apk/repositories >> /etc/apk/repositories
grep -qs '^registry=' /root/.npmrc || echo 'registry=http://npm.tabbox/' >> /root/.npmrc
umask 077; cat > /root/.ssh/authorized_keys
sed -i 's/^root:[!*]*:/root:*:/' /etc/shadow
hostname "$1"
/usr/sbin/sshd -o ListenAddress=127.0.0.1 -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no \\
  -o PermitRootLogin=prohibit-password -o HostKey=/etc/ssh/ssh_host_ed25519_key -o AllowTcpForwarding=yes -o UseDNS=no
sync
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | cut -d' ' -f2`;

async function run(name: string, gh: string) {
  show("running");
  store.set(`ok:${name}`, location.hash);
  $("stop").onclick = () => stop("Stopped");
  try {
    const support = await checkSupport();
    if (!support.ok) return stop("This browser cannot run it", support.problems.join(" "));
    const keys = await keysOf(gh);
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
    say("Starting SSH");
    const r = await k.exec("sh", ["-c", SSHD, "sh", name.slice(0, 63)], { user: "root", input: keys.join("\n") + "\n" });
    if (r.exitCode !== 0) return stop("SSH did not start", r.stderr.slice(-300));
    $("hostkey").textContent = r.stdout.trim();
    $("access").textContent = `${gh}, ${keys.length} key${keys.length > 1 ? "s" : ""}`;
    $("size2").textContent = size;
    $("sshCmd").textContent = $("sshCmd").dataset.text = `ssh ${name}.tab`;
    connectRelay(name);
    keepAwake();
  } catch (e) {
    stop("Could not start", (e as Error).message);
  }
}

// --- Relay ------------------------------------------------------------------------------------------------------
const OPEN = 0, DATA = 1, CLOSE = 2;
let relay: WebSocket | null = null;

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
  const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 45_000);

  ws.onopen = () => { $("facts").hidden = $("sshCmd").hidden = false; say("This tab is shared", "Keep it open."); count(); };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") return;
    const v = new DataView(e.data as ArrayBuffer), id = v.getUint32(0, true), type = v.getUint8(4);
    if (type === OPEN) join(id);
    else if (type === DATA) clients.get(id)?.(new Uint8Array(e.data as ArrayBuffer, 5));
    else clients.get(id)?.(null);
  };
  ws.onclose = (e) => {
    clearInterval(ping);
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
    clients.set(id, (b) => {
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

const name = args.get("name"), gh = args.get("gh");
if (name && gh && /^[a-z0-9][a-z0-9-]{7,47}$/.test(name) && /^[A-Za-z0-9-]{1,39}$/.test(gh)) open(name, gh);
else home();

function access() { return fetch(`/access/${key}`).then((r) => r.ok, () => false); }

async function open(name: string, gh: string) {
  const before = store.get(`ok:${name}`);
  const owner = before && new URLSearchParams(before.slice(1)).get("gh");
  // A name keeps its disk, so it stays with the person it was shared with.
  if (owner && owner.toLowerCase() !== gh.toLowerCase()) { show("running"); return stop("This link is not valid", `This name belongs to @${owner}.`); }
  if (!(await access())) { show("running"); return stop("This link is not valid", "Ask for a new one."); }
  // Only the exact link that was accepted here starts alone. Another size or proxy asks again.
  if (before === location.hash) return run(name, gh);
  show("consent");
  $("who").textContent = `@${gh}`;
  $("size").textContent = size;
  $("share").onclick = () => run(name, gh);
}

async function home() {
  if (args.get("key") && key) { store.set("key", key); history.replaceState(null, "", "/"); }
  if (await access()) start();
  else show("private");
}
