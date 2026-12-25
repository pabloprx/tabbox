# tabbox: use this person's devices as Linux machines

Each device is a Linux machine that you reach with plain `ssh`, as root. `tabbox list` shows two kinds:

- **"full speed"**: a VM on a computer (Debian 13, with Node, Python, gcc and git). Off while idle, on in under a second.
- **the others**: a browser tab on a phone or a tablet (Alpine, arm64). About 15 times slower. `apk`, not `apt`.

## Set up, once, on the computer you run on (needs Node 22+)

```sh
curl -fsSL https://TABBOX/setup | sh
tabbox list
```

If `tabbox` is not found, use `node ~/.ssh/tab-ssh.mjs` instead. If the list is empty, run `tabbox invite` and give the
person what it prints: a link to open on phones and tablets, and a line to paste on computers. You cannot do that step for them.

## Use

```sh
tabbox once 'git clone https://github.com/a/b && cd b && npm test'   # a new Linux for this command, then deleted
tabbox box cpus=4 mem=4096 for=6h              # a new Linux that stays: prints its ssh command. End: tabbox box rm <name>
tabbox run 'uname -a'                          # on the best device: full speed first, then the least busy
tabbox each 'uname -m'                         # on every device
tabbox push .                                  # this folder to /root/<folder> on every device
ls tests/*.py | tabbox map 'cd proj && python3 {}'   # one job per line, spread over all devices, output in order
tabbox pull proj/results                       # back, to tabbox-out/<device>/
tabbox open <name> 3000                        # a server of the device at http://localhost:3000
```

`{}` is already quoted: do not put quotes around it. Exit codes are real. `map` runs one job per CPU. If a device goes
away, its jobs run again on another one, so write jobs that can run twice.

## Know

- `once` and `box` need a "full speed" computer. Use them for anything that may break, and for builds and tests.
- Tabs are for many small jobs that do not need each other, not for builds.
- `$NAME` of an API key can hold a placeholder that starts with SMOL_PLACEHOLDER. Use it as it is, in a header, over https:
  it becomes the real key on the way out, for the one site its owner allowed.
- A device can vanish at any moment: its tab was closed or the screen was locked. Pull results early.
- Whoever holds the device can read what is in it. Never copy passwords, tokens, keys or private data there. `push`
  leaves out .git, node_modules, .env*, *.pem and *.key.
- Install with `apt-get install` (full speed; run `apt-get update` first) or `apk add` (tab), `npm install` or
  `pip install --break-system-packages`. On the public site a tab can reach only package sites and GitHub.
- Ask before you use a device that is not this person's.
