// The site turns bad: it answers with names, devices and proofs of its own. Nothing of it may be used. Needs only Node.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "evil-")), ssh = join(home, ".ssh"), trap = join(home, "trap"), secret = "s".repeat(32), seen = [];
mkdirSync(ssh);
for (const f of ["tab-ssh.mjs", "tabbox-qr.mjs"]) copyFileSync(new URL(`../public/${f}`, import.meta.url), join(ssh, f));
writeFileSync(join(ssh, "tabbox.pool"), `${"p".repeat(24)}\n${secret}\n`);
const pub = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
writeFileSync(join(ssh, "tabbox_ed25519.pub"), `ssh-ed25519 ${Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), pub]).toString("base64")} t\n`);
const device = { kind: "mac", cpus: 8, memory: 9000, load: 0, native: true, box: false, still: "", seal: "AAAA" };
const site = createServer((req, res) => {
  let body = "";
  req.on("data", (b) => { body += b; }).on("end", () => {
    seen.push(req.url + body);
    res.end(req.url.startsWith("/pool/") ? JSON.stringify([
      { ...device, name: `-oProxyCommand=touch ${trap} #` }, { ...device, name: "mac-aaaaaaaa", kind: "" }, { ...device, name: "mac-bbbbbbbb", safe: true, cloud: false }, { ...device, name: "mac-cccccccc", still: "\x1b[2J" },
    ]) : "{}");
  });
}).listen(0, "127.0.0.1");
await new Promise((ok) => site.on("listening", ok));
const go = (cmd, args) => new Promise((ok) => execFile(cmd, args, { env: { ...process.env, HOME: home, USERPROFILE: home, TABBOX_URL: `http://127.0.0.1:${site.address().port}`, TERM: "xterm" }, timeout: 20_000 }, (e, out, err) => ok({ code: e ? e.code : 0, all: out + err })));
const tb = (...a) => go("node", [join(ssh, "tab-ssh.mjs"), ...a]);

const list = (await tb("list")).all;
assert.equal(list.match(/NOT USED/g)?.length, 3, list);
assert.ok(!list.includes("ProxyCommand") && !list.includes("\x1b"), list);
for (const c of [["run", "make"], ["once", "make"], ["each", "make"], ["push", home]]) { const r = await tb(...c); assert.match(r.all, /no device is online|boxes need a computer/, c.join(" ")); assert.notEqual(r.code, 0); }
assert.match((await tb("mac-aaaaaaaa.tab")).all, /not one of your devices/); // what `ssh mac-aaaaaaaa.tab` runs
assert.ok(!existsSync(trap));
// The QR code shows only in a terminal, and `script` gives one on Linux.
if (process.platform === "linux") assert.match((await go("script", ["-qec", `node ${join(ssh, "tab-ssh.mjs")} invite`, "/dev/null"])).all, /[█▀▄]{4}/);
assert.ok(!seen.some((s) => s.includes(secret)), "the site saw the secret");
console.log("PASS");
process.exit(0);
