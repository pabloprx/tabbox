// tabbox server: static page + one Durable Object per box that joins `ssh` clients to the tab that runs it.
// Linux never runs here. The relay only sees SSH ciphertext: the keys live in the tab and in the client.
import { DurableObject } from "cloudflare:workers";
import { wisp } from "./wisp.ts";

interface Env {
  ASSETS: Fetcher;
  BOX: DurableObjectNamespace<Box>;
  POOL: DurableObjectNamespace<Pool>;
  SOCKETS: RateLimit;
  REQUESTS: RateLimit;
  /** Optional secret. Set: only people with it (it travels in the links) can share a tab or use the network proxy. */
  ACCESS_KEY?: string;
  /** "1": people without the key can share tabs too, but their machines reach only package sites and GitHub (see wisp.ts). */
  OPEN?: string;
}

// Tab <-> relay frames: [client id u32 LE][type u8][payload]. Client <-> relay: raw SSH bytes.
const OPEN = 0, DATA = 1, CLOSE = 2;
const MAX_CLIENTS = 32;
const frame = (id: number, type: number, body?: ArrayBuffer) => {
  const b = new Uint8Array(5 + (body?.byteLength ?? 0));
  new DataView(b.buffer).setUint32(0, id, true);
  b[4] = type;
  if (body) b.set(new Uint8Array(body), 5);
  return b;
};
const shut = (ws: WebSocket, code: number, why: string) => { try { ws.close(code, why); } catch {} };
/** Hang up on an SSH client: the reason goes first, as text, because a close takes seconds to arrive. */
const hangUp = (ws: WebSocket, code: number, why: string) => { try { ws.send(why); } catch {} shut(ws, code, why); };

/** A tab pings every 30 s, or once a minute when its browser slows it down. A laptop that sleeps says nothing and its socket looks open for a long time. */
const SILENT = 150_000;
const since = () => `at:${Date.now()}`;
const alive = (ctx: DurableObjectState, ws: WebSocket) => ws.readyState === WebSocket.OPEN
  && Date.now() - Math.max(Number(ctx.getTags(ws).find((t) => t.startsWith("at:"))?.slice(3) ?? 0), ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0) < SILENT;

export class Box extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); // keepalive without waking us
  }

  private host() {
    // A socket that is closing stays listed for a moment: take the open one.
    const open = this.ctx.getWebSockets("host").filter((w) => w.readyState === WebSocket.OPEN), host = open.find((w) => alive(this.ctx, w));
    if (open.length && !host) {
      for (const w of open) shut(w, 4408, "no answer");
      this.drop("the box went offline");
    }
    return host;
  }

  online() { return !!this.host(); }

  async fetch(req: Request): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair());
    const isHost = new URL(req.url).pathname.endsWith("/host");
    if (!isHost) {
      const host = this.host();
      if (!host) return new Response("offline", { status: 503 });
      if (this.ctx.getWebSockets("client").length >= MAX_CLIENTS) return new Response("too many connections", { status: 429 });
      const id = crypto.getRandomValues(new Uint32Array(1))[0];
      this.ctx.acceptWebSocket(server, ["client"]);
      server.serializeAttachment(id);
      host.send(frame(id, OPEN));
      return new Response(null, { status: 101, webSocket: client });
    }
    // The first tab that uses a name owns it; its secret comes as the second subprotocol, out of the URL and the logs.
    const secret = (req.headers.get("sec-websocket-protocol") ?? "").split(",")[1]?.trim() ?? "";
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)))].join();
    const owner = await this.ctx.storage.get<string>("owner");
    const ok = secret.length >= 16 && (!owner || owner === hash);
    if (ok && !owner) await this.ctx.storage.put("owner", hash);
    if (ok) {
      for (const w of this.ctx.getWebSockets("host")) shut(w, 4409, "opened in another tab");
      this.drop("the box restarted");
    }
    this.ctx.acceptWebSocket(server, [ok ? "host" : "refused", since()]);
    if (!ok) shut(server, 4403, "this name belongs to another computer");
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "tabbox" } });
  }

  private drop(why: string) {
    for (const w of this.ctx.getWebSockets("client")) hangUp(w, 4404, why);
  }

  webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string) {
    if (typeof msg === "string") return;
    const id = ws.deserializeAttachment() as number | null;
    // A client sends 64 KB at a time. The computer behind this drops its connection, with every session in it, when a message is too big.
    if (id !== null) return msg.byteLength > 128 << 10 ? hangUp(ws, 1009, "too much at once") : this.host()?.send(frame(id, DATA, msg));
    if (ws !== this.host() || msg.byteLength < 5) return;
    const v = new DataView(msg), to = v.getUint32(0, true);
    const client = this.ctx.getWebSockets("client").find((w) => w.deserializeAttachment() === to);
    if (!client) return;
    if (v.getUint8(4) === DATA) client.send(msg.slice(5));
    else if (v.getUint8(4) === CLOSE) hangUp(client, 1000, "");
  }

  webSocketClose(ws: WebSocket) {
    shut(ws, 1000, "");
    const id = ws.deserializeAttachment() as number | null;
    if (id !== null) this.host()?.send(frame(id, CLOSE));
    else if (this.ctx.getTags(ws).includes("host") && !this.host()) this.drop("the box went offline");
  }
  webSocketError(ws: WebSocket) { this.webSocketClose(ws); }
}

/** native: a computer with tabbox-host. box: made for one job. still: why it does not work now. seal: host key and addresses, which only the owner can read. */
type Device = { name: string; kind: string; cpus: number; memory: number; load: number; native: boolean; box: boolean; still: string; seal: string };
const line = (v: unknown, n: number) => String(v ?? "").replace(/[^\w .,+-]/g, "").slice(0, n);

/** One person's devices. A device is in the list while its tab is open. The id is random and only in the owner's links; it gives no access to a machine. */
export class Pool extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  devices(): Device[] {
    const open = this.ctx.getWebSockets("device").filter((w) => alive(this.ctx, w));
    return open.map((w) => w.deserializeAttachment() as Device | null).filter((d) => d !== null).sort((a, b) => (a.name < b.name ? -1 : 1));
  }
  async fetch(req: Request): Promise<Response> {
    const tag = new URL(req.url).pathname.endsWith("/join") ? "device" : "viewer";
    if (this.ctx.getWebSockets(tag).length >= 100) return new Response("Too many", { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [tag, since()]);
    if (tag === "viewer") server.send(JSON.stringify(this.devices()));
    return new Response(null, { status: 101, webSocket: client });
  }
  private tell() {
    const all = JSON.stringify(this.devices());
    for (const w of this.ctx.getWebSockets("viewer")) try { w.send(all); } catch {}
  }
  webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string) {
    if (typeof msg !== "string" || msg.length > 2500 || !this.ctx.getTags(ws).includes("device")) return;
    let d: Partial<Device>;
    try { d = JSON.parse(msg); } catch { return; }
    if (!d || !/^[a-z0-9][a-z0-9-]{7,47}$/.test(d.name ?? "")) return;
    ws.serializeAttachment({ name: d.name!, kind: line(d.kind, 20), cpus: Number(d.cpus) || 1, memory: Number(d.memory) || 0, load: Math.min(1, Math.max(0, Number(d.load) || 0)), native: d.native === true, box: d.box === true, still: line(d.still, 40), seal: /^[A-Za-z0-9+/=]{0,1500}$/.test(d.seal ?? "") ? (d.seal ?? "") : "" } satisfies Device);
    this.tell();
  }
  webSocketClose(ws: WebSocket) { shut(ws, 1000, ""); this.tell(); }
  webSocketError(ws: WebSocket) { this.webSocketClose(ws); }
}

const RELEASES = "https://github.com/pabloprx/tabbox/releases/latest/download";
/** `curl .../host | sh -s -- <link>`: shares a computer without a browser. */
const hostSetup = `set -e
os=$(uname -s | tr A-Z a-z); arch=$(uname -m); case $arch in x86_64) arch=amd64;; aarch64) arch=arm64;; esac
case $os-$arch in darwin-arm64|linux-amd64|linux-arm64) ;; *) echo "No program for $os $arch. Open the link in a browser instead."; exit 1;; esac
new=$(mktemp -d); trap 'rm -rf "$new"' EXIT; f=tabbox-host-$os-$arch
curl -fsSL "\${TABBOX_RELEASES:-${RELEASES}}/$f" -o "$new/$f"
curl -fsSL "\${TABBOX_RELEASES:-${RELEASES}}/SHA256SUMS" -o "$new/sums"
(cd "$new" && grep " $f$" sums | if command -v sha256sum >/dev/null; then sha256sum -c - ; else shasum -a 256 -c -; fi) >/dev/null || { echo "The download is damaged"; exit 1; }
mkdir -p ~/.local/bin; install -m 755 "$new/$f" ~/.local/bin/tabbox-host
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "The command is ~/.local/bin/tabbox-host";; esac
[ $# -eq 0 ] || ~/.local/bin/tabbox-host join "$@"
`;
/** The same for Windows: & ([scriptblock]::Create((irm .../host.ps1))) '<link>' */
const hostSetupWindows = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { throw 'No program for this Windows. Open the link in a browser instead.' }
$from = if ($env:TABBOX_RELEASES) { $env:TABBOX_RELEASES } else { '${RELEASES}' }
$dir = "$env:USERPROFILE\\.tabbox"; $exe = "$dir\\tabbox-host.exe"; $f = 'tabbox-host-windows-amd64.exe'
New-Item -ItemType Directory -Force $dir | Out-Null
Invoke-WebRequest -UseBasicParsing "$from/$f" -OutFile "$exe.new"
Invoke-WebRequest -UseBasicParsing "$from/SHA256SUMS" -OutFile "$dir\\sums"
$want = (Get-Content "$dir\\sums" | Where-Object { $_ -match " $f$" }).Split(' ')[0]; Remove-Item "$dir\\sums"
if ((Get-FileHash "$exe.new" -Algorithm SHA256).Hash -ne $want) { Remove-Item "$exe.new"; throw 'The download is damaged' }
Move-Item -Force "$exe.new" $exe
$path = [Environment]::GetEnvironmentVariable('Path', 'User')
if (";$path;" -notlike "*;$dir;*") { [Environment]::SetEnvironmentVariable('Path', "$path;$dir", 'User'); $env:Path += ";$dir" }
# The sandbox needs one part of Windows. Turning it on takes an administrator and a restart.
if (-not (Test-Path "$env:SystemRoot\\System32\\WinHvPlatform.dll")) {
  Write-Host 'Windows will ask to turn on "Windows Hypervisor Platform". Say yes, restart the computer, then run this line again.'
  Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile', '-Command', 'Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All -NoRestart'
  return
}
if ($args.Count) { & $exe join @args }
`;

/** `curl .../setup | sh`: the SSH client side. Adds one Include line, once. */
const setup = (origin: string) => `set -e
command -v node >/dev/null || { echo "tabbox needs Node 22 or later"; exit 1; }
node -e 'process.exit(typeof WebSocket === "function" ? 0 : 1)' || { echo "tabbox needs Node 22 or later"; exit 1; }
mkdir -p ~/.ssh && chmod 700 ~/.ssh
curl -fsSL ${origin}/tab-ssh.mjs -o ~/.ssh/tab-ssh.mjs
curl -fsSL ${origin}/tabbox-qr.mjs -o ~/.ssh/tabbox-qr.mjs
chmod +x ~/.ssh/tab-ssh.mjs
run="node ~/.ssh/tab-ssh.mjs"
if [ -d ~/.local/bin ]; then ln -sf ~/.ssh/tab-ssh.mjs ~/.local/bin/tabbox; run=tabbox; fi
[ -f ~/.ssh/tabbox_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C tabbox -f ~/.ssh/tabbox_ed25519
cat > ~/.ssh/tabbox.conf <<'EOF'
Host *.tab
  User root
  IdentityFile ~/.ssh/tabbox_ed25519
  IdentitiesOnly yes
  ProxyCommand node ~/.ssh/tab-ssh.mjs %h
  StrictHostKeyChecking accept-new
  ForwardAgent no
  ForwardX11 no
  ServerAliveInterval 30
  ServerAliveCountMax 40
  ControlPath ~/.ssh/cm-%n
  UserKnownHostsFile ~/.ssh/tabbox.known ~/.ssh/known_hosts
EOF
# Keys that a future quantum computer cannot open, where this ssh knows them.
pq=$(ssh -Q kex 2>/dev/null | grep -xE 'mlkem768x25519-sha256|sntrup761x25519-sha512@openssh.com' | paste -sd, -)
[ -z "$pq" ] || echo "  KexAlgorithms ^$pq" >> ~/.ssh/tabbox.conf
touch ~/.ssh/config && chmod 600 ~/.ssh/config
# First, because ssh keeps the first value it finds: a "Host *" with ForwardAgent must not win for a borrowed computer.
if ! grep -q '^Include tabbox.conf$' ~/.ssh/config; then
  old=$(cat ~/.ssh/config)
  printf 'Include tabbox.conf\\n\\n%s\\n' "$old" > ~/.ssh/config
fi
echo "Ready. Add your first device: $run invite"
`;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const text = (s: string, status = 200) => new Response(s, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    const sameOrigin = req.headers.get("Origin") === url.origin;
    const upgrade = req.headers.get("Upgrade") === "websocket";

    const allowed = (key?: string) => !env.ACCESS_KEY || key === env.ACCESS_KEY;
    const ip = req.headers.get("cf-connecting-ip") ?? "local";
    if (!(await (upgrade ? env.SOCKETS : env.REQUESTS).limit({ key: ip })).success) return text("Too many requests", 429);

    const guests = env.OPEN === "1";
    const access = url.pathname.match(/^\/access\/([a-z0-9]*)$/);
    if (access) return text(allowed(access[1]) ? "all" : guests ? "packages" : "", allowed(access[1]) || guests ? 200 : 403);
    const pool = url.pathname.match(/^\/pool\/([a-z0-9]{20,40})(?:\/(join|watch))?$/);
    if (pool) {
      const stub = env.POOL.getByName(pool[1]);
      if (!pool[2]) return Response.json(await stub.devices(), { headers: { "cache-control": "no-store" } });
      if (!upgrade) return text("WebSocket only", 426);
      return sameOrigin ? stub.fetch(req) : text("Forbidden", 403);
    }
    const box = url.pathname.match(/^\/box\/([a-z0-9-]{8,48})(?:\/(host|ssh))?$/);
    if (box) {
      const stub = env.BOX.getByName(box[1]);
      if (!box[2]) return Response.json({ online: await stub.online() }, { headers: { "cache-control": "no-store" } });
      if (!upgrade) return text("WebSocket only", 426);
      if (box[2] === "host" && !(sameOrigin && (guests || allowed(req.headers.get("sec-websocket-protocol")?.split(",")[2]?.trim())))) return text("Forbidden", 403);
      return stub.fetch(req);
    }
    const proxy = url.pathname.match(/^\/wisp\/(?:([a-z0-9]+)\/)?$/);
    if (proxy) {
      if (!upgrade) return text("WebSocket only", 426);
      const all = allowed(proxy[1]);
      if (!sameOrigin || !(all || guests)) return text("Forbidden", 403);
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      wisp(server, all);
      return new Response(null, { status: 101, webSocket: client });
    }
    // The guest's npm registry (http://npm.tabbox): a Worker socket cannot reach the real one, fetch() can. Read only.
    if (url.pathname.startsWith("/npm/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return text("Read only", 405);
      const r = await fetch(`https://registry.npmjs.org${url.pathname.slice(4)}${url.search}`, { method: req.method, headers: { accept: req.headers.get("accept") ?? "*/*" } });
      const type = r.headers.get("content-type") ?? "application/octet-stream";
      const body = type.includes("json") ? (await r.text()).replaceAll("https://registry.npmjs.org/", "http://npm.tabbox/") : r.body;
      return new Response(body, { status: r.status, headers: { "content-type": type } });
    }
    if (url.pathname === "/setup") return text(setup(url.origin));
    if (url.pathname === "/host") return text(hostSetup);
    if (url.pathname === "/host.ps1") return text(hostSetupWindows);
    if (url.pathname === "/tab-ssh.mjs" || url.pathname === "/agents.md") {
      const src = await (await env.ASSETS.fetch(new URL(url.pathname, url))).text(), type = url.pathname.endsWith("md") ? "text/markdown; charset=utf-8" : "text/javascript";
      return new Response(src.replaceAll("https://TABBOX", url.origin), { headers: { "content-type": type, "cache-control": "no-store" } });
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
