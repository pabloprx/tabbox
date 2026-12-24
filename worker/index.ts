// tabbox server: static page + one Durable Object per box that joins `ssh` clients to the tab that runs it.
// Linux never runs here. The relay only sees SSH ciphertext: the keys live in the tab and in the client.
import { DurableObject } from "cloudflare:workers";
import { wisp } from "./wisp.ts";

interface Env {
  ASSETS: Fetcher;
  BOX: DurableObjectNamespace<Box>;
  SOCKETS: RateLimit;
  REQUESTS: RateLimit;
  /** Optional secret. Set: only people with it (it travels in the links) can share a tab or use the network proxy. */
  ACCESS_KEY?: string;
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

export class Box extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); // keepalive without waking us
  }

  private host() {
    // A socket that is closing stays listed for a moment: take the open one.
    return this.ctx.getWebSockets("host").find((w) => w.readyState === WebSocket.OPEN);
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
    this.ctx.acceptWebSocket(server, [ok ? "host" : "refused"]);
    if (!ok) shut(server, 4403, "this name belongs to another computer");
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "tabbox" } });
  }

  private drop(why: string) {
    for (const w of this.ctx.getWebSockets("client")) hangUp(w, 4404, why);
  }

  webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string) {
    if (typeof msg === "string") return;
    const id = ws.deserializeAttachment() as number | null;
    if (id !== null) return this.host()?.send(frame(id, DATA, msg));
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

/** `curl .../setup | sh`: the SSH client side. Adds one Include line, once. */
const setup = (origin: string) => `set -e
command -v node >/dev/null || { echo "tabbox needs Node 22 or later"; exit 1; }
node -e 'process.exit(typeof WebSocket === "function" ? 0 : 1)' || { echo "tabbox needs Node 22 or later"; exit 1; }
mkdir -p ~/.ssh && chmod 700 ~/.ssh
curl -fsSL ${origin}/tab-ssh.mjs -o ~/.ssh/tab-ssh.mjs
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
EOF
touch ~/.ssh/config && chmod 600 ~/.ssh/config
# First, because ssh keeps the first value it finds: a "Host *" with ForwardAgent must not win for a borrowed computer.
if ! grep -q '^Include tabbox.conf$' ~/.ssh/config; then
  old=$(cat ~/.ssh/config)
  printf 'Include tabbox.conf\\n\\n%s\\n' "$old" > ~/.ssh/config
fi
echo "Ready. Make a link for a computer: $run new"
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

    const access = url.pathname.match(/^\/access\/([a-z0-9]*)$/);
    if (access) return text("", allowed(access[1]) ? 200 : 403);
    const box = url.pathname.match(/^\/box\/([a-z0-9-]{8,48})(?:\/(host|ssh))?$/);
    if (box) {
      const stub = env.BOX.getByName(box[1]);
      if (!box[2]) return Response.json({ online: await stub.online() }, { headers: { "cache-control": "no-store" } });
      if (!upgrade) return text("WebSocket only", 426);
      if (box[2] === "host" && !(sameOrigin && allowed(req.headers.get("sec-websocket-protocol")?.split(",")[2]?.trim()))) return text("Forbidden", 403);
      return stub.fetch(req);
    }
    const proxy = url.pathname.match(/^\/wisp\/(?:([a-z0-9]+)\/)?$/);
    if (proxy) {
      if (!upgrade) return text("WebSocket only", 426);
      if (!sameOrigin || !allowed(proxy[1])) return text("Forbidden", 403);
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      wisp(server);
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
    if (url.pathname === "/tab-ssh.mjs") {
      const src = await (await env.ASSETS.fetch(new URL("/tab-ssh.mjs", url))).text();
      return new Response(src.replace("https://TABBOX", url.origin), { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
