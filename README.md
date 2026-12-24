# tabbox

SSH into a browser tab, or into ten of them at once.

Open a page on any computer with a desktop browser. That tab becomes a small Linux machine, and you `ssh` into it from
anywhere. Nothing is installed on the computer that runs it: no Docker, no VM, no open port, no account.

```sh
curl -fsSL https://your-site/setup | sh          # once, on the computer you type from (Node 22+)
tabbox new ana                                   # a link for Ana, and: ssh ana-x7k2m9qh4d.tab
seq 9 | tabbox map 'echo {} on $(hostname)'      # nine jobs, spread over every open tab
```

![The page of a borrowed computer: how busy it is, and Pause](docs/shared.png)

## What it is good for

- **A machine for an agent to break.** `ssh box 'command'` is all it needs. When it makes a web app, `tabbox open box 3000`
  shows it on your computer.
- **Many small jobs.** Tests, conversions, scrapers, fuzzing: jobs that do not need each other. Two friends with the page
  open double the speed.
- **Help and teaching.** The other person opens a link and you are both on the same clean Linux in seconds.
- **Linux on a computer where you cannot install anything.** Press **Use this computer** for a terminal in the page.

It is not for big builds (see Numbers), for secrets, or for things that must stay up.

## Borrow a computer

1. `tabbox new` prints a link and an `ssh` command. (The setup above installs `tabbox`.)
2. Send the link. The other person opens it and presses **Share this tab**.
3. Run the `ssh` command. It ends when they close the tab.

On a computer of your own, open the site and press **Use this computer**. The tab shows a `tabbox add` command with a
code that works once: run it on the computer you type from.

Add `cpus=8 mem=4096` to `tabbox new` for another size (default: 4 CPUs, 2 GB; two cores and half of the memory always
stay free). One link is one tab. For more machines, copy more links: they can go to one computer or to several.

The person who lends the computer sees how busy it is and with what, and can pause everything or stop it.

## All your tabs as one computer

```sh
tabbox list                      # online / offline
tabbox each 'apk add -q flac'               # the same command on every tab
tabbox push songs                           # copy a folder to every tab (not .git, node_modules, .env*, *.pem, *.key)
ls songs/*.wav | tabbox map 'flac -s {}'    # one job per file
tabbox pull songs                           # copy it back, to tabbox-out/<name>/songs
```

`map` runs one job per line of input, one at a time per CPU, and prints the results in the order of the input. When a
tab closes, its jobs go to another tab, so a job can run twice. It ends with an error if a job failed.

## From scripts and agents

`ssh <name>.tab 'command'` is plain SSH, so an agent needs nothing else. The first command leaves a connection open for
5 minutes, and the next ones take about 50 ms plus the distance: 0.8 s from a
laptop in Chile through the live site, where a new connection takes about 3 s.

The setup puts `tabbox` in `~/.local/bin` if that folder exists; otherwise run `node ~/.ssh/tab-ssh.mjs`. On a site
with a key, set `TABBOX_KEY`. `tabbox help` lists every command.

## How it works

```
ssh ── ProxyCommand (small Node script) ──wss──► Durable Object ◄──wss── tab: unkernel (Linux in WebAssembly) + sshd
```

- Linux runs in the tab with [unkernel](https://github.com/pithings/unkernel). The disk stays in that browser.
- The Durable Object only joins the two sockets. SSH is encrypted from your terminal to the tab, so the relay cannot
  read it. It sleeps when nothing moves.
- No accounts. The setup makes an SSH key only for tabs, and its public half travels in the link. Only that key gets in.
  Passwords are off.
- The first tab that uses a name owns it. Another computer cannot take it.

## Who can see what

- **The person who lends the tab is safe from you:** you get a Linux machine inside the browser's sandbox. It has no
  access to their files, tabs or local network, and its traffic leaves from the Worker, not from their address.
- **You are not safe from them:** the machine runs in their browser, so they can read its memory and disk. SSH protects
  the way there, not the box itself. No passwords, keys or private data in a borrowed tab.
- The setup never forwards your SSH agent to a box.
- A link that was changed (another size, another proxy) asks for permission again. A name never moves to another key.
- Whoever has a link first can take its place. Send it only to the person you mean.

## Run your own

```sh
npm install
curl -fsSLo public/alpine.erofs https://github.com/pithings/unkernel/releases/download/v0.3.0-261208-e33fa0c/alpine.erofs
npm run dev                                   # http://localhost:8790, no account
npx wrangler login && npm run deploy          # your Cloudflare account
```

**Set a key before you put it on the internet.** Without one, anybody can share tabs through your Worker and use its
network proxy (ports 80, 443 and 9418). With one, only the links you make work:

```sh
npx wrangler secret put ACCESS_KEY            # 16 to 64 characters, a-z and 0-9
```

Then open `https://your-site/#key=<the key>` once in your browser. The key goes into your links, so change it if you want
old links to stop working. There is also a limit per IP address: 120 connections and 3,000 requests a minute.

`npm run dev` is the whole service in one process, so it also runs on your own server. Put HTTPS in front of it:
browsers give a page the memory it needs only on HTTPS or localhost.

`npm test` drives a real Chrome tab with the real `ssh` and `scp` (`BASE=https://...` tests a deployed site). `npm run
test:cli` tests the `tabbox` command; it writes to `~/.ssh`, so run it on a throwaway machine.

## Limits

- Pure compute is slow: programs are arm64 code, translated to WebAssembly in the tab. See the numbers below.
  Good for shells, scripts, small servers, tests and agents. Not for big builds.
- The computer must stay awake and the tab open. The page keeps the screen on while it is visible, and stops at 20% battery.
- The default network goes out through the Worker: ports 80, 443 and 9418 (git). It cannot reach sites that are behind
  Cloudflare. npm works, because the box uses a registry route in the Worker (read only: no `npm publish`). Add `&wisp=wss://...` to the link to use another
  [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) proxy.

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

Two tabs on one computer ran two shell loops in 6.1 s; one loop alone took 5.9 s. Six jobs with `tabbox map` took 5.9 s on
two tabs of one CPU, and 10.2 s on one.

That is why the Durable Object is the meeting point here and not the computer. If a 64-100 MB machine with no tab open
is what you need, see [computerplease](https://github.com/southpolesteve/computerplease) and
[unkernel-worker](https://github.com/ivarvong/unkernel-worker). For tabs as Kubernetes nodes, see
[tabernetes](https://github.com/fzakaria/tabernetes).
