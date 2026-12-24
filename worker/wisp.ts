// Wisp v1 proxy: carries the guest's outbound TCP. Packet: [type u8][stream id u32 LE][payload].
// https://github.com/MercuryWorkshop/wisp-protocol
// A Worker socket cannot reach hosts behind Cloudflare (registry.npmjs.org is one): use another proxy for those (#wisp=). npm has its own route in index.ts.
import { connect } from "cloudflare:sockets";

const CONNECT = 1, DATA = 2, CONTINUE = 3, CLOSE = 4;
const BUFFER = 128; // packets a client may send per stream before it needs a CONTINUE
const MAX_STREAMS = 64;
const ALLOWED_PORTS = new Set([80, 443, 9418]); // http, https, git

/** Where a machine may go on a site that is open to everybody: enough to install things, no open proxy. */
const PACKAGES = /^(dl-cdn\.alpinelinux\.org|pypi\.org|files\.pythonhosted\.org|github\.com|(codeload|api|objects|raw|release-assets)\.github(usercontent)?\.com|proxy\.golang\.org|(static\.|index\.)?crates\.io)$/;

function packet(type: number, id: number, payload?: Uint8Array): Uint8Array {
  const b = new Uint8Array(5 + (payload?.length ?? 0));
  b[0] = type;
  new DataView(b.buffer).setUint32(1, id, true);
  if (payload) b.set(payload, 5);
  return b;
}
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

/** No private, loopback, link-local or metadata targets. Names are resolved by Cloudflare, which refuses internal ranges too. */
function blockedHost(h: string): boolean {
  h = h.toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local") || h.includes(":")) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [+m[1], +m[2]];
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128);
}

export function wisp(ws: WebSocket, all: boolean) {
  const streams = new Map<number, { w: WritableStreamDefaultWriter<Uint8Array>; sock: Socket; sent: number }>();
  const send = (b: Uint8Array) => { try { ws.send(b); } catch {} };
  const close = (id: number, reason: number) => {
    const s = streams.get(id);
    if (!s) return;
    streams.delete(id);
    s.sock.close().catch(() => {});
    send(packet(CLOSE, id, new Uint8Array([reason])));
  };
  send(packet(CONTINUE, 0, u32(BUFFER)));

  // Frames may arrive as Blob; decode in order so a stream's bytes stay in sequence.
  let queue = Promise.resolve();
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") return;
    const data = ev.data as ArrayBuffer | Blob;
    queue = queue.then(async () => handle(new Uint8Array(data instanceof ArrayBuffer ? data : await data.arrayBuffer())));
  });
  function handle(b: Uint8Array) {
    if (b.length < 5) return;
    const type = b[0], id = new DataView(b.buffer, b.byteOffset).getUint32(1, true), body = b.subarray(5);
    if (type === CONNECT) {
      const port = body[1] | (body[2] << 8), host = new TextDecoder().decode(body.subarray(3));
      if (body[0] !== 1 || !ALLOWED_PORTS.has(port) || blockedHost(host) || !(all || PACKAGES.test(host.toLowerCase())) || streams.size >= MAX_STREAMS) {
        return send(packet(CLOSE, id, new Uint8Array([0x48]))); // blocked by the proxy
      }
      let sock: Socket;
      try { sock = connect({ hostname: host, port }); } catch { return send(packet(CLOSE, id, new Uint8Array([0x42]))); }
      streams.set(id, { w: sock.writable.getWriter(), sock, sent: 0 });
      sock.readable
        .pipeTo(new WritableStream({ write: (chunk: Uint8Array) => send(packet(DATA, id, chunk)) }))
        .then(() => close(id, 0x02), () => close(id, 0x03));
    } else if (type === DATA) {
      const s = streams.get(id);
      if (!s) return;
      s.w.write(body.slice()).then(() => {
        if (++s.sent % (BUFFER / 2) === 0) send(packet(CONTINUE, id, u32(BUFFER)));
      }, () => close(id, 0x03));
    } else if (type === CLOSE) {
      const s = streams.get(id);
      streams.delete(id);
      s?.sock.close().catch(() => {});
    }
  }
  ws.addEventListener("close", () => { for (const s of streams.values()) s.sock.close().catch(() => {}); streams.clear(); });
}
