package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const exe, terminal = ".exe", "CONIN$"
const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`

var (
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	user32   = windows.NewLazySystemDLL("user32.dll")
	ntdll    = windows.NewLazySystemDLL("ntdll.dll")
)

func hide(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}
func tarPath() string { return filepath.Join(os.Getenv("SystemRoot"), "System32", "tar.exe") }

// stepBack: our programs, and the VMs they start, go behind everything the owner runs.
func stepBack() {
	windows.SetPriorityClass(windows.CurrentProcess(), windows.BELOW_NORMAL_PRIORITY_CLASS)
}

func freeze(pid int, on bool) {
	if !ours(pid) {
		return
	}
	h, err := windows.OpenProcess(windows.PROCESS_SUSPEND_RESUME, false, uint32(pid))
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)
	f := "NtResumeProcess"
	if on {
		f = "NtSuspendProcess"
	}
	ntdll.NewProc(f).Call(uintptr(h))
}
func program(pid int) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	b := make([]uint16, 1024)
	n := uint32(len(b))
	if windows.QueryFullProcessImageName(h, 0, &b[0], &n) != nil {
		return ""
	}
	return windows.UTF16ToString(b[:n])
}
func alive(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	return windows.GetExitCodeProcess(h, &code) == nil && code == 259 // still active
}

func totalMemory() int {
	var m struct {
		length, load uint32
		total        uint64
		rest         [6]uint64
	}
	m.length = uint32(unsafe.Sizeof(m))
	kernel32.NewProc("GlobalMemoryStatusEx").Call(uintptr(unsafe.Pointer(&m)))
	return int(m.total >> 20)
}

func onBattery() bool {
	var s [12]byte
	r, _, _ := kernel32.NewProc("GetSystemPowerStatus").Call(uintptr(unsafe.Pointer(&s)))
	return r != 0 && s[0] == 0
}

// userIdle is how long nobody touched the keyboard or the mouse.
func userIdle() time.Duration {
	i := struct{ size, at uint32 }{size: 8}
	if r, _, _ := user32.NewProc("GetLastInputInfo").Call(uintptr(unsafe.Pointer(&i))); r == 0 {
		return 0
	}
	now, _, _ := kernel32.NewProc("GetTickCount").Call()
	return time.Duration(uint32(now)-i.at) * time.Millisecond
}

func gpu(on bool) []string {
	if on {
		return []string{"--cuda"} // the only kind that works on Windows
	}
	return nil
}

// ready says what is missing on this computer.
func freeGB() int {
	var free uint64
	os.MkdirAll(home(), 0o700)
	p, _ := windows.UTF16PtrFromString(home())
	if windows.GetDiskFreeSpaceEx(p, &free, nil, nil) != nil {
		return 1 << 20
	}
	return int(free >> 30)
}

func ready() error {
	// WHvGetCapability(HypervisorPresent)
	whp := windows.NewLazySystemDLL("WinHvPlatform.dll")
	var present, size uint32
	if whp.Load() == nil {
		whp.NewProc("WHvGetCapability").Call(0, uintptr(unsafe.Pointer(&present)), 4, uintptr(unsafe.Pointer(&size)))
	}
	if present == 0 {
		return errors.New("Windows Hypervisor Platform is off. The installer turns it on, then restart Windows")
	}
	return nil
}

func askSecret(q string) string {
	n, _ := windows.UTF16PtrFromString(terminal)
	h, err := windows.CreateFile(n, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	var mode uint32
	windows.GetConsoleMode(h, &mode)
	windows.SetConsoleMode(h, mode&^windows.ENABLE_ECHO_INPUT)
	defer func() { windows.SetConsoleMode(h, mode); fmt.Println() }()
	s, _ := ask(q)
	return s
}

// startService runs it now, and at every sign-in. No administrator needed.
func startService() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	k, _, err := registry.CreateKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if err := k.SetStringValue("tabbox-host", fmt.Sprintf(`conhost.exe --headless "%s" run`, self)); err != nil {
		return err
	}
	c := exec.Command(self, "run")
	f := logTo()
	c.Stdout, c.Stderr = f, f
	hide(c)
	if err := c.Start(); err != nil {
		return err
	}
	return os.WriteFile(in("pid"), []byte(strconv.Itoa(c.Process.Pid)), 0o600)
}

func stopService() {
	if k, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.SET_VALUE); err == nil {
		k.DeleteValue("tabbox-host")
		k.Close()
	}
	// The daemon ends when its config is gone, and stops its machines first.
	b, _ := os.ReadFile(in("pid"))
	pid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	os.Remove(in("config.json"))
	for i := 0; i < 150 && pid > 4 && alive(pid); i++ {
		time.Sleep(200 * time.Millisecond)
	}
	os.Remove(in("pid"))
}
