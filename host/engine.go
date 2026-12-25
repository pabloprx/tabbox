package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// The sandbox is smolvm (Apache-2.0, https://github.com/smol-machines/smolvm): a small VM on Hypervisor.framework, KVM or WHP.
const smolvm = "1.45.9"

var smolvmSums = map[string]string{
	"smolvm-1.45.9-darwin-arm64.tar.gz": "c45e38d4982f8d5bf66c353385b5e4ac1fe58fbb707b3e2deede6ace9d769a32",
	"smolvm-1.45.9-linux-arm64.tar.gz":  "31ee77bcc8759d9c05ef042645bf9c34f7ff27214de3fa4a87015a5083596014",
	"smolvm-1.45.9-linux-x86_64.tar.gz": "c6cb5ef5562caaad70059b8ffb14158507266123ff1bab57dee7434dd082e2f4",
	"smolvm-1.45.9-windows-x86_64.zip":  "59f21861af6d627eec407d0f927591f023e6ae1b5072fa10a69e4009c44f581f",
}

type engine struct{}

var debug = os.Getenv("TABBOX_DEBUG") != ""

func (engine) dir() string {
	return in("engine", fmt.Sprintf("smolvm-%s-%s-%s", smolvm, runtime.GOOS, engineArch()))
}
func engineArch() string {
	if runtime.GOARCH == "amd64" {
		return "x86_64"
	}
	return runtime.GOARCH
}

func (e engine) install() error {
	bin := filepath.Join(e.dir(), "smolvm"+exe)
	if _, err := os.Stat(bin); err == nil {
		return nil
	}
	ext := ".tar.gz"
	if runtime.GOOS == "windows" {
		ext = ".zip"
	}
	name := filepath.Base(e.dir()) + ext
	want, ok := smolvmSums[name]
	if !ok {
		return fmt.Errorf("no sandbox for %s %s. Open the link in a browser instead", runtime.GOOS, runtime.GOARCH)
	}
	r, err := http.Get("https://github.com/smol-machines/smolvm/releases/download/v" + smolvm + "/" + name)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("download: %s", r.Status)
	}
	if err := os.MkdirAll(in("engine"), 0o700); err != nil {
		return err
	}
	file := in("engine", name)
	defer os.Remove(file)
	f, err := os.Create(file)
	if err != nil {
		return err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), r.Body)
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != want {
		return fmt.Errorf("the download is not the file we expect (%s)", got)
	}
	_, err = quiet(tarPath(), "-xf", file, "-C", in("engine"))
	return err
}

// run calls smolvm. Its state is ours alone, so a smolvm of the user stays as it is.
func (e engine) run(env []string, args ...string) (string, error) {
	ctx, stop := context.WithTimeout(context.Background(), 10*time.Minute)
	defer stop()
	return e.runCtx(ctx, env, args...)
}
func (e engine) runCtx(ctx context.Context, env []string, args ...string) (string, error) {
	at := min(2, len(args)) // the flag goes after the subcommand
	args = append(append(append([]string{}, args[:at]...), "--state-dir", in("state")), args[at:]...)
	c := exec.CommandContext(ctx, filepath.Join(e.dir(), "smolvm"+exe), args...)
	c.Env = append(os.Environ(), env...)
	c.Dir = home()
	hide(c)
	// A file, not a pipe: the VM is a child that keeps running, and it would hold a pipe open.
	f, err := os.CreateTemp("", "tabbox")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	c.Stdout, c.Stderr = f, f
	started := time.Now()
	if debug {
		fmt.Fprintln(os.Stderr, "smolvm", args[:at], "...")
	}
	err = c.Run()
	if debug {
		fmt.Fprintln(os.Stderr, "smolvm", args[:at], time.Since(started).Round(time.Millisecond), err)
	}
	b, _ := os.ReadFile(f.Name())
	if err != nil {
		return string(b), fmt.Errorf("smolvm %s: %w: %s", strings.Join(args[:at], " "), err, tail(string(b)))
	}
	return string(b), nil
}

// start starts a machine. On Windows about 1 start in 10 stopped for good in the middle of its first disk work
// (measured on GitHub's runners). So a start that makes no progress is killed and done again. The last try has only the long limit.
func (e engine) start(env []string, name string) error {
	for try := 1; ; try++ {
		ctx, stop := context.WithTimeout(context.Background(), 10*time.Minute)
		if try < 4 {
			go e.watch(ctx, stop, name)
		}
		_, err := e.runCtx(ctx, env, "machine", "start", "--name", name)
		stuck := ctx.Err() == context.Canceled
		stop()
		if err == nil || !stuck {
			return err
		}
		if pid := e.pid(name); ours(pid) {
			if p, err := os.FindProcess(pid); err == nil {
				p.Kill()
			}
		}
		// A killed process needs a moment to go. Until then smolvm refuses.
		short, stop := context.WithTimeout(context.Background(), 30*time.Second)
		for short.Err() == nil {
			if _, err := e.runCtx(short, nil, "machine", "stop", "--name", name); err == nil {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
		stop()
	}
}

// watch calls stuck when the machine did nothing for about 30 s: no work, and no new byte in its file cache.
func (e engine) watch(ctx context.Context, stuck func(), name string) {
	last, same := int64(-1), 0
	for same < 4 {
		select {
		case <-ctx.Done():
			return
		case <-time.After(8 * time.Second):
		}
		var s struct {
			CPU    float64 `json:"cpu_percent"`
			Memory struct {
				Cached int64 `json:"cached_bytes"`
			} `json:"memory"`
		}
		short, stop := context.WithTimeout(ctx, 8*time.Second)
		out, err := e.runCtx(short, nil, "machine", "stats", "--name", name, "--json")
		stop()
		if err == nil {
			json.Unmarshal([]byte(out), &s)
		}
		if s.Memory.Cached == last && s.CPU < 10 || err != nil {
			same++
		} else {
			last, same = s.Memory.Cached, 0
		}
	}
	if debug {
		fmt.Fprintln(os.Stderr, "stuck:", name)
	}
	stuck()
}
func tail(s string) string { s = strings.TrimSpace(s); return s[max(0, len(s)-600):] }

const tools = "openssh-server git curl wget ca-certificates python3 python3-venv python3-pip build-essential procps less jq ripgrep unzip xz-utils tmux sudo rsync iproute2"

// template makes the Linux that every machine starts as: Debian 13 with Node, Python, a compiler and SSH.
func (e engine) template() error {
	if _, err := os.Stat(in("base.smolmachine")); err == nil {
		return nil
	}
	e.run(nil, "machine", "delete", "--force", "--name", "base")
	defer e.run(nil, "machine", "delete", "--force", "--name", "base")
	setup := "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --no-install-recommends " + tools + " >/tmp/apt.log 2>&1 || { tail -5 /tmp/apt.log; exit 1; }; rm -f /tmp/apt.log /etc/ssh/ssh_host_*; apt-get clean; rm -rf /var/lib/apt/lists/*"
	for _, a := range [][]string{
		{"machine", "create", "--name", "base", "--image", "node:24-trixie-slim", "--cpus", strconv.Itoa(min(4, runtime.NumCPU())), "--mem", "1024", "--block-private", "--init", setup, "--", "sleep", "infinity"},
		{"machine", "start"},
		{"machine", "stop", "--name", "base"},
		{"pack", "create", "--from-vm", "base", "-o", in("base")},
	} {
		var err error
		if a[1] == "start" {
			err = e.start(nil, "base")
		} else {
			// pack uses a small VM too, so it can stop for good as well (see start). It takes 3-25 s.
			for try := 1; try <= 3; try++ {
				ctx, stop := context.WithTimeout(context.Background(), time.Duration(try)*2*time.Minute)
				_, err = e.runCtx(ctx, nil, a...)
				late := ctx.Err() != nil
				stop()
				if err == nil || !late {
					break
				}
			}
		}
		if err != nil {
			return err
		}
	}
	// It also writes a program that runs the image. On Windows both names have .exe in them.
	all, _ := filepath.Glob(in("base*"))
	for _, f := range all {
		if !strings.HasSuffix(f, ".smolmachine") {
			os.Remove(f)
		} else if f != in("base.smolmachine") {
			return os.Rename(f, in("base.smolmachine"))
		}
	}
	return nil
}

// environment writes what each SSH session gets: the placeholders of the lent keys, and the certificates for them.
const environment = `umask 077; env | grep -vE '^(PATH|HOME|PWD|OLDPWD|SHLVL|_|HOSTNAME|TERM|TABBOX_PUB)=' > /root/.ssh/environment || true`

// boot is the first program of a machine. Keys that a person adds later stay.
const boot = `set -e; umask 077
mkdir -p /root/.ssh /run/sshd
[ -s /root/.ssh/authorized_keys ] || echo "ssh-ed25519 $TABBOX_PUB" > /root/.ssh/authorized_keys
[ -s /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -C '' -f /etc/ssh/ssh_host_ed25519_key
` + environment + `
exec /usr/sbin/sshd -D -h /etc/ssh/ssh_host_ed25519_key -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PermitRootLogin=prohibit-password -o UsePAM=no -o PermitUserEnvironment=yes -o KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com,curve25519-sha256 -o UseDNS=no -o MaxSessions=64 -o MaxStartups=64 -o PerSourcePenalties=no`

// ours: is it still smolvm? The system gives the number of a process that ended to another program.
func ours(pid int) bool { return pid > 4 && strings.Contains(program(pid), "smolvm") }

type vmStatus struct {
	PID int `json:"pid"`
}

func (e engine) pid(name string) int {
	out, err := e.run(nil, "machine", "status", "--name", name, "--json")
	var s vmStatus
	if err != nil || json.Unmarshal([]byte(out), &s) != nil {
		return 0
	}
	return s.PID
}

// load is how busy a machine is, from 0 to 1.
func (e engine) load(name string, cpus int) (float64, error) {
	out, err := e.run(nil, "machine", "stats", "--name", name, "--json")
	if err != nil {
		return 0, err
	}
	var s struct {
		CPU float64 `json:"cpu_percent"`
	}
	err = json.Unmarshal([]byte(out), &s)
	return min(1, max(0, s.CPU/100/float64(cpus))), err
}
