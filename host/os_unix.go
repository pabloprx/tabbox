//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const exe, terminal = "", "/dev/tty"

func hide(*exec.Cmd)  {}
func tarPath() string { return "tar" }

// stepBack: our programs, and the VMs they start, go behind everything the owner runs.
func stepBack() { syscall.Setpriority(syscall.PRIO_PROCESS, 0, 10) }

func freeze(pid int, on bool) {
	if !ours(pid) {
		return
	}
	s := syscall.SIGCONT
	if on {
		s = syscall.SIGSTOP
	}
	syscall.Kill(pid, s)
}
func program(pid int) string {
	if runtime.GOOS == "linux" {
		// Not /proc/<pid>/exe: smolvm closes that to other processes. The VM's command line has the path of its state in it.
		s, _ := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
		return string(s)
	}
	s, _ := quiet("/bin/ps", "-o", "comm=", "-p", strconv.Itoa(pid))
	return s
}
func alive(pid int) bool { return pid > 1 && syscall.Kill(pid, 0) == nil }

func totalMemory() int {
	if runtime.GOOS == "darwin" {
		o, _ := quiet("/usr/sbin/sysctl", "-n", "hw.memsize")
		n, _ := strconv.Atoi(strings.TrimSpace(o))
		return n >> 20
	}
	b, _ := os.ReadFile("/proc/meminfo")
	m := regexp.MustCompile(`MemTotal:\s+(\d+)`).FindSubmatch(b)
	if m == nil {
		return 2048
	}
	n, _ := strconv.Atoi(string(m[1]))
	return n >> 10
}

func onBattery() bool {
	if runtime.GOOS == "darwin" {
		o, _ := quiet("/usr/bin/pmset", "-g", "batt")
		return strings.Contains(o, "'Battery Power'")
	}
	// Any charger that is plugged in, or none at all: not on battery.
	all, _ := filepath.Glob("/sys/class/power_supply/*/online")
	for _, f := range all {
		if b, _ := os.ReadFile(f); strings.TrimSpace(string(b)) == "1" {
			return false
		}
	}
	return len(all) > 0
}

// userIdle is how long nobody touched the keyboard or the mouse.
func userIdle() time.Duration {
	if runtime.GOOS == "darwin" {
		o, _ := quiet("/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4")
		if m := regexp.MustCompile(`"HIDIdleTime" = (\d+)`).FindStringSubmatch(o); m != nil {
			n, _ := strconv.ParseInt(m[1], 10, 64)
			return time.Duration(n)
		}
		return 0
	}
	// Unknown means in use: the owner asked us to stay away.
	if o, err := quiet("loginctl", "show-user", strconv.Itoa(os.Getuid()), "-p", "IdleHint", "--value"); err == nil && strings.TrimSpace(o) == "yes" {
		return time.Hour
	}
	return 0
}

func gpu(on bool) []string {
	if !on {
		return nil
	}
	if _, err := os.Stat("/dev/nvidiactl"); err == nil {
		return []string{"--cuda"}
	}
	return []string{"--gpu"}
}

func freeGB() int {
	var s unix.Statfs_t
	os.MkdirAll(home(), 0o700)
	if unix.Statfs(home(), &s) != nil {
		return 1 << 20
	}
	return int(uint64(s.Bavail) * uint64(s.Bsize) >> 30)
}

// ready says what is missing on this computer.
func ready() error {
	if runtime.GOOS == "darwin" {
		if runtime.GOARCH != "arm64" {
			return fmt.Errorf("this needs a Mac with Apple silicon. Open the link in a browser instead")
		}
		return nil
	}
	f, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0)
	if err == nil {
		f.Close()
		return nil
	}
	if os.IsPermission(err) {
		return fmt.Errorf("this user may not use /dev/kvm. Run this, then log in again:\n  sudo usermod -aG kvm %s", os.Getenv("USER"))
	}
	return fmt.Errorf("no /dev/kvm: virtualization is off in the BIOS, or this is a VM without it. Open the link in a browser instead")
}

func askSecret(q string) string {
	stty := func(a string) {
		c := exec.Command("stty", a)
		c.Stdin, _ = os.Open(terminal)
		c.Run()
	}
	stty("-echo")
	defer func() { stty("echo"); fmt.Println() }()
	s, _ := ask(q)
	return s
}

func plist() string {
	h, _ := os.UserHomeDir()
	return filepath.Join(h, "Library/LaunchAgents/dev.tabbox.host.plist")
}
func unit() string {
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".config/systemd/user/tabbox-host.service")
}

func startService() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return err
	}
	if runtime.GOOS == "darwin" {
		x := strings.NewReplacer("&", "&amp;", "<", "&lt;").Replace
		p := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.tabbox.host</string>
<key>ProgramArguments</key><array><string>%s</string><string>run</string></array>
<key>EnvironmentVariables</key><dict><key>TABBOX_HOME</key><string>%s</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ExitTimeOut</key><integer>30</integer>
<key>StandardOutPath</key><string>%[3]s</string>
<key>StandardErrorPath</key><string>%[3]s</string>
</dict></plist>`, x(self), x(home()), x(in("log")))
		os.MkdirAll(filepath.Dir(plist()), 0o755)
		if err := os.WriteFile(plist(), []byte(p), 0o644); err != nil {
			return err
		}
		_, err = quiet("launchctl", "bootstrap", fmt.Sprintf("gui/%d", os.Getuid()), plist())
		return err
	}
	if _, err := quiet("systemctl", "--user", "show-environment"); err == nil {
		u := fmt.Sprintf("[Unit]\nDescription=tabbox: shares a part of this computer\n\n[Service]\nExecStart=%q run\nEnvironment=\"TABBOX_HOME=%s\"\nRestart=on-failure\nRestartSec=5\nKillMode=mixed\nTimeoutStopSec=30\n\n[Install]\nWantedBy=default.target\n", self, home())
		os.MkdirAll(filepath.Dir(unit()), 0o755)
		if err := os.WriteFile(unit(), []byte(u), 0o644); err != nil {
			return err
		}
		if _, err := quiet("systemctl", "--user", "daemon-reload"); err != nil {
			return err
		}
		if _, err := quiet("systemctl", "--user", "enable", "--now", "tabbox-host"); err != nil {
			return err
		}
		_, err := os.Stat("/var/lib/systemd/linger/" + os.Getenv("USER"))
		if err != nil {
			_, err = quiet("loginctl", "enable-linger")
		}
		if err != nil {
			fmt.Println("It stops when you log out. To keep it: sudo loginctl enable-linger", os.Getenv("USER"))
		}
		return nil
	}
	// No systemd: it runs until the computer restarts.
	c := exec.Command(self, "run")
	f := logTo()
	c.Stdout, c.Stderr, c.Env = f, f, append(os.Environ(), "TABBOX_HOME="+home())
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	fmt.Println("No systemd here: after a restart of this computer, run `tabbox-host run` again.")
	if err := c.Start(); err != nil {
		return err
	}
	return os.WriteFile(in("pid"), []byte(strconv.Itoa(c.Process.Pid)), 0o600)
}

func stopService() {
	if runtime.GOOS == "darwin" {
		quiet("launchctl", "bootout", fmt.Sprintf("gui/%d/dev.tabbox.host", os.Getuid()))
		os.Remove(plist())
		return
	}
	if _, err := os.Stat(unit()); err == nil {
		quiet("systemctl", "--user", "disable", "--now", "tabbox-host")
		os.Remove(unit())
	}
	if b, err := os.ReadFile(in("pid")); err == nil {
		pid, _ := strconv.Atoi(string(b))
		if cmd, _ := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid)); strings.Contains(string(cmd), "tabbox-host") {
			syscall.Kill(pid, syscall.SIGTERM)
			for i := 0; i < 100 && alive(pid); i++ {
				time.Sleep(200 * time.Millisecond)
			}
		}
		os.Remove(in("pid"))
	}
}
