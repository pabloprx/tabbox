# tabbox: use this person's devices as Linux machines

Each device (phone, tablet, laptop) has a browser tab open. That tab is a small Linux machine (Alpine, arm64, root).
You reach it with plain `ssh`. Nothing is installed on the device.

## Set up, once, on the computer you run on (needs Node 22+)

```sh
curl -fsSL https://TABBOX/setup | sh
tabbox list
```

If `tabbox` is not found, use `node ~/.ssh/tab-ssh.mjs` instead. If the list is empty, run `tabbox invite` and give the
person the link: they open it on each device and press Share. You cannot do that step for them.

## Use

```sh
tabbox run 'uname -a'                          # on the least busy device
tabbox each 'apk add -q python3 nodejs npm'    # on every device
tabbox push .                                  # this folder to /root/<folder> on every device
ls tests/*.py | tabbox map 'cd proj && python3 {}'   # one job per line, spread over all devices, output in order
tabbox pull proj/results                       # back, to tabbox-out/<device>/
tabbox open <name> 3000                        # a server of the device at http://localhost:3000
```

`{}` is already quoted: do not put quotes around it. Exit codes are real. `map` runs one job per CPU. If a device goes
away, its jobs run again on another one, so write jobs that can run twice.

## Know

- Good for many small jobs that do not need each other, and for things that may break. Compute is much slower than on a
  normal computer (about 15 times for a Python loop). Do not use it for big builds.
- A device can vanish at any moment: its tab was closed or the screen was locked. Pull results early.
- Whoever holds the device can read what is in it. Never copy passwords, tokens, keys or private data there. `push`
  leaves out .git, node_modules, .env*, *.pem and *.key.
- Install with `apk add`, `npm install` or `pip install --break-system-packages`. On the public site a device can reach
  only package sites and GitHub.
- Ask before you use a device that is not this person's.
