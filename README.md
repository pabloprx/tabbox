# tabbox

SSH into a browser tab.

Open a page on any computer with a desktop browser. That tab becomes a small Linux machine, and you `ssh` into it from
anywhere. Nothing is installed on the computer that runs it: no Docker, no VM, no open port.

```sh
curl -fsSL https://tab.21minds.dev/setup | sh    # once, on the computer you type from (Node 22+)
ssh pabloprx-x7k2m9qh4d.tab                      # the name is on the page
```

`scp`, `sftp`, `ssh -L` and `ssh box 'command'` work, so scripts and coding agents can use it as a remote machine.

## Borrow a computer

1. Type your GitHub username and press **Copy link for another computer**.
2. Send the link. The other person opens it and presses **Share this computer**.
3. `ssh` in with the key you have on GitHub. It ends when they close the tab.

Add `&cpus=8&mem=4096` to the link for another size (default: 4 CPUs, 2 GB; two cores always stay free).

## How it works

```
ssh ── ProxyCommand (Node, 35 lines) ──wss──► Durable Object ◄──wss── tab: unkernel (Linux in WebAssembly) + sshd
```

- Linux runs in the tab with [unkernel](https://github.com/pithings/unkernel). The disk stays in that browser.
- The Durable Object only joins the two sockets. SSH is encrypted from your terminal to the tab, so the relay cannot
  read it. It sleeps when nothing moves.
- Only the SSH keys of the GitHub user in the link get in. Passwords are off.
- The first tab that uses a name owns it. Another computer cannot take it.

## Run your own

```sh
npm install
curl -fsSLo public/alpine.erofs https://github.com/pithings/unkernel/releases/download/v0.3.0-261208-e33fa0c/alpine.erofs
npm run dev                                   # http://localhost:8790, no account
npx wrangler login && npm run deploy          # your Cloudflare account
```

`npm run dev` is the whole service in one process, so it also runs on your own server. Put HTTPS in front of it:
browsers give a page the memory it needs only on HTTPS or localhost.

`npm test` drives a real Chrome tab with the real `ssh` and `scp` (`BASE=https://...` tests a deployed site).

## Limits

- Pure compute is slow: programs are arm64 code, translated to WebAssembly in the tab. See the numbers below.
  Good for shells, scripts, small servers, tests and agents. Not for big builds.
- The computer must stay awake and the tab open. The page keeps the screen on while it is visible, and stops at 20% battery.
- The default network goes out through the Worker: ports 80, 443 and 9418 (git). It cannot reach sites that are behind
  Cloudflare, and **registry.npmjs.org is one**. Add `&wisp=wss://...` to the link to use another
  [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) proxy.
- Do not put secrets in a borrowed box: the owner of that computer can read its memory and disk.

## Numbers

One run each, 2026-12-22, on a 4-core cloud server with Chrome, through the live relay. Your computer will differ.

| | |
|---|---|
| Open the link to `ssh` ready, first time | 3.3 s |
| `ssh box true` | 0.7-0.9 s |
| `scp` 10 MB up / down | 1.7 s / 2.1 s |
| Memory of the tab, idle | 390 MB |

Compute, same server. "Small" is the setup a Durable Object can run (no JIT, 1 CPU, 96 MB), measured in Node:

| | Native | Tab setup | Small |
|---|---|---|---|
| sha256 of 32 MB | 0.02 s | 0.9 s | 6.6 s |
| gzip 8 MB | not measured | 1.8 s | 5.6 s |
| Shell loop, 200,000 turns (native: bash, others: ash) | 0.35 s | 5.5 s | 16 s |
| Python loop, 3 million turns (in the real tab) | 0.07 s | 3.5 s | not measured |

That is why the Durable Object is the meeting point here and not the computer. If a 64-100 MB machine with no tab open
is what you need, see [computerplease](https://github.com/southpolesteve/computerplease) and
[unkernel-worker](https://github.com/ivarvong/unkernel-worker). For tabs as Kubernetes nodes, see
[tabernetes](https://github.com/fzakaria/tabernetes).
