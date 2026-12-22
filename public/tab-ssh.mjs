// SSH ProxyCommand: stdin/stdout <-> the tab that runs the box. Node 22+, no packages.
//   ssh -o ProxyCommand="node tab-ssh.mjs %h" root@<name>.tab
const base = process.env.TABBOX_URL ?? "https://TABBOX";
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
