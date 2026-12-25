// tabbox-host shares a part of this computer: a Linux VM that only the owner of the invite link can get into.
// It opens connections out to the relay, sees SSH ciphertext only, and keeps the VM off while nobody uses it.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

var version = "dev"

const help = `tabbox-host join <link> [cpus=4] [mem=8192] [disk=20] [for=20h] [when=idle] [battery=yes] [gpu=yes] [boxes=4] [idle=10m]
tabbox-host status                 what is shared, and how busy it is
tabbox-host set <the same options> change them (for=always: no end)
tabbox-host pause | continue       freeze it at once, and go on
tabbox-host lend <NAME> <host>     let it use an API key for one site; it never sees the key
tabbox-host unlend <NAME>
tabbox-host leave                  stop sharing and delete everything`

// Lend is a key for one site. At makes a new value of the same key a new one.
type Lend struct {
	Name, Host string
	At         int64
}

// Config is what the owner of this computer decided. The CLI writes it, the daemon reads it again when it changes.
type Config struct {
	Site, Key, Pool, Pub, Secret string
	Name                         string
	CPUs, Mem, Disk, Boxes       int
	Until                        int64 // unix seconds, 0: no end
	Idle                         int   // seconds without use before a machine is off
	OnlyIdle, Battery, GPU       bool
	Paused                       bool
	Lend                         []Lend
	Port                         int // for clients on the same network
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "tabbox-host:", err)
		os.Exit(1)
	}
}
func home() string {
	if h := os.Getenv("TABBOX_HOME"); h != "" {
		return h
	}
	h, err := os.UserHomeDir()
	check(err)
	return filepath.Join(h, ".tabbox")
}
func in(p ...string) string { return filepath.Join(append([]string{home()}, p...)...) }

// save replaces a file in one step, readable by this user only.
func save(file string, v any) error {
	b, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	return write(file, b)
}
func write(file string, b []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	tmp := file + ".new"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}
func load(file string, v any) error {
	b, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}
func random(n int) string {
	const abc = "abcdefghijkmnpqrstuvwxyz23456789"
	b := make([]byte, n)
	rand.Read(b)
	for i := range b {
		b[i] = abc[b[i]&31]
	}
	return string(b)
}
func kind() string {
	if runtime.GOOS == "darwin" {
		return "mac"
	}
	return runtime.GOOS
}

var (
	pubRe  = regexp.MustCompile(`^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$`)
	wordRe = regexp.MustCompile(`^[a-z0-9]{16,64}$`)
	envRe  = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,60}$`)
	hostRe = regexp.MustCompile(`^[a-z0-9-]+(\.[a-z0-9-]+)+$`)
)

// parseLink reads https://site/#pool=..&pub=..&s=..[&key=..]
func parseLink(link string, c *Config) error {
	bad := errors.New("this is not an invite link. Make one with: tabbox invite")
	u, err := url.Parse(link)
	if err != nil || u.Host == "" {
		return bad
	}
	local := u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1"
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return bad
	}
	q, err := url.ParseQuery(u.EscapedFragment())
	if err != nil {
		return bad
	}
	pub := strings.NewReplacer("-", "+", "_", "/").Replace(q.Get("pub"))
	if !wordRe.MatchString(q.Get("pool")) || !pubRe.MatchString(pub) || !wordRe.MatchString(q.Get("s")) || (q.Get("key") != "" && !wordRe.MatchString(q.Get("key"))) {
		return bad
	}
	c.Site, c.Pool, c.Pub, c.Secret, c.Key = u.Scheme+"://"+u.Host, q.Get("pool"), pub, q.Get("s"), q.Get("key")
	return nil
}

// apply reads cpus=4 for=20h ...
func (c *Config) apply(opts []string) error {
	for _, o := range opts {
		k, v, ok := strings.Cut(o, "=")
		if !ok {
			return fmt.Errorf("%q: write it as name=value", o)
		}
		number := func(to *int, min, max int) error {
			n, err := strconv.Atoi(v)
			if err != nil || n < min || n > max {
				return fmt.Errorf("%s: a number from %d to %d", k, min, max)
			}
			*to = n
			return nil
		}
		flag := func(to *bool) error {
			if v != "yes" && v != "no" {
				return fmt.Errorf("%s: yes or no", k)
			}
			*to = v == "yes"
			return nil
		}
		var err error
		switch k {
		case "cpus":
			err = number(&c.CPUs, 1, runtime.NumCPU())
		case "mem":
			err = number(&c.Mem, 512, totalMemory()*3/4)
		case "disk":
			err = number(&c.Disk, 5, 2000)
		case "boxes":
			err = number(&c.Boxes, 0, 50)
		case "battery":
			err = flag(&c.Battery)
		case "gpu":
			err = flag(&c.GPU)
		case "when":
			if v != "idle" && v != "always" {
				err = errors.New("when: idle or always")
			}
			c.OnlyIdle = v == "idle"
		case "idle":
			d, e := time.ParseDuration(v)
			if e != nil || d < 10*time.Second {
				err = errors.New("idle: a time such as 10m")
			}
			c.Idle = int(d.Seconds())
		case "for":
			if v == "always" {
				c.Until = 0
				break
			}
			var d time.Duration
			if n, e := strconv.Atoi(strings.TrimSuffix(v, "d")); e == nil && strings.HasSuffix(v, "d") {
				d = time.Duration(n) * 24 * time.Hour
			} else {
				d, err = time.ParseDuration(v)
			}
			if err != nil || d < time.Minute {
				return errors.New("for: a time such as 20h, 7d or always")
			}
			c.Until = time.Now().Add(d).Unix()
		default:
			err = fmt.Errorf("%q is not an option", k)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// more says what the boxes add.
func (c *Config) more() string {
	if c.boxes() == 0 {
		return ""
	}
	return fmt.Sprintf("For single jobs they can make up to %d more machines at the same time (boxes=0: none).\nTogether those can use the same amount again.\n\n", c.boxes())
}

func (c *Config) String() string {
	s := fmt.Sprintf("%d of %d CPUs, up to %.1f of %.1f GB of memory, %d GB of disk", c.CPUs, runtime.NumCPU(), float64(c.Mem)/1024, float64(totalMemory())/1024, c.Disk)
	if c.GPU {
		s += ", the graphics card"
	}
	if c.OnlyIdle {
		s += ", only while you are away"
	}
	if c.Until > 0 {
		s += ", until " + time.Unix(c.Until, 0).Format("Mon 2 Jan 15:04")
	}
	return s
}

func main() {
	args := os.Args[1:]
	if len(args) == 0 {
		fmt.Println(help)
		os.Exit(2)
	}
	cmd, args := args[0], args[1:]
	file := in("config.json")
	var c Config
	have := load(file, &c) == nil
	need := func() {
		if !have {
			check(errors.New("nothing is shared yet. Make a link with: tabbox invite"))
		}
	}
	switch cmd {
	case "version":
		fmt.Println(version)
	case "join":
		if len(args) == 0 {
			check(errors.New("usage: tabbox-host join <link>"))
		}
		if have {
			check(errors.New("this computer is shared already. First: tabbox-host leave"))
		}
		join(args[0], args[1:])
	case "set":
		need()
		had := c.GPU
		check(c.apply(args))
		if c.GPU != had && slices.Contains(gpu(true), "--cuda") {
			check(errors.New("an NVIDIA card needs a new machine: tabbox-host leave, then join with gpu=yes or gpu=no"))
		}
		check(save(file, c))
		fmt.Println(c.String())
	case "pause", "continue":
		need()
		c.Paused = cmd == "pause"
		check(save(file, c))
		fmt.Println(map[bool]string{true: "Paused", false: "Shared again"}[c.Paused])
	case "lend":
		need()
		if len(args) != 2 || !envRe.MatchString(args[0]) || !hostRe.MatchString(args[1]) {
			check(errors.New("usage: tabbox-host lend OPENAI_API_KEY api.openai.com"))
		}
		value := os.Getenv(args[0])
		if value == "" {
			value = askSecret(args[0] + ": ")
		}
		if value == "" {
			check(errors.New("no key given"))
		}
		check(write(in("keys", args[0]), []byte(value)))
		c.Lend = append(slices.DeleteFunc(c.Lend, func(l Lend) bool { return l.Name == args[0] }), Lend{args[0], args[1], time.Now().UnixNano()})
		check(save(file, c))
		fmt.Printf("Lent. It works only for %s, and the machine sees a placeholder. If it is in use now, it can need its next start for the first key.\n", args[1])
	case "unlend":
		need()
		if len(args) != 1 || !envRe.MatchString(args[0]) {
			check(errors.New("usage: tabbox-host unlend <NAME>"))
		}
		c.Lend = slices.DeleteFunc(c.Lend, func(l Lend) bool { return l.Name == args[0] })
		check(save(file, c))
		os.Remove(in("keys", args[0]))
		fmt.Println("Not lent any more")
	case "status":
		need()
		status(c)
	case "leave":
		stopService()
		// The daemon stops its machines when it ends. This is for the ones it could not.
		e := engine{}
		var ms []*Machine
		load(in("machines.json"), &ms)
		for _, m := range ms {
			e.run(nil, "machine", "delete", "--force", "--name", m.Name)
		}
		for _, f := range []string{"config.json", "machines.json", "status.json", "keys", "state", "base", "base.smolmachine", "log"} {
			check(os.RemoveAll(in(f)))
		}
		fmt.Println("Not shared any more. The machine and its files are deleted.")
	case "run": // the service
		need()
		check(daemon(c))
	default:
		fmt.Println(help)
		os.Exit(2)
	}
}

func join(link string, opts []string) {
	c := Config{CPUs: max(1, min(8, runtime.NumCPU()/2)), Mem: max(1024, min(8192, totalMemory()/4)), Disk: max(5, min(20, freeGB()/4)), Boxes: 4, Idle: 600}
	check(parseLink(link, &c))
	yes := slices.Contains(opts, "-y")
	opts = slices.DeleteFunc(opts, func(o string) bool { return o == "-y" })
	check(c.apply(opts))
	if freeGB() < 10 {
		check(errors.New("this needs 10 GB of free disk"))
	}
	check(ready())
	fmt.Printf(`
The owner of this link wants to use a part of this computer:
  %s

%sThey get a Linux machine of their own. They cannot see your files, your programs or your network.
It uses your internet connection. It is off while they do not use it, and it steps back when you need the computer.
`, c.String(), c.more())
	if !yes {
		answer, err := ask("\nPress Enter to share, or type changes (for example: cpus=2 for=20h when=idle). Ctrl+C: no.\n> ")
		check(err)
		check(c.apply(strings.Fields(answer)))
	}
	c.Name = kind() + "-" + random(8)
	e := engine{}
	step := func(what string, f func() error) {
		fmt.Printf("%s ... ", what)
		at := time.Now()
		if err := f(); err != nil {
			fmt.Println("failed")
			check(err)
		}
		fmt.Printf("%.0f s\n", time.Since(at).Seconds())
	}
	step("Getting the sandbox", e.install)
	step("Preparing Linux (once)", e.template)
	d := newDaemon(c)
	step("First start", func() error {
		m, err := d.add(c.Name, true, c.CPUs, c.Mem, 0)
		if err != nil {
			return err
		}
		if err := d.up(m); err != nil {
			return err
		}
		return d.down(m)
	})
	check(save(in("config.json"), c))
	check(startService())
	fmt.Printf("\nShared as %s. See it: tabbox-host status. Stop: tabbox-host leave\n", c.Name)
}

func status(c Config) {
	var s Status
	load(in("status.json"), &s)
	if time.Since(time.Unix(s.At, 0)) > 30*time.Second {
		fmt.Println("Not running. The log is", in("log"))
		os.Exit(1)
	}
	fmt.Printf("%s: %s\n%s\n", c.Name, s.State, c.String())
	for _, l := range c.Lend {
		fmt.Printf("lent: %s, for %s\n", l.Name, l.Host)
	}
	for _, m := range s.Machines {
		fmt.Printf("  %-28s %-4s %3.0f%% busy  %d connected\n", m.Name, map[bool]string{true: "on", false: "off"}[m.On], m.Load*100, m.Clients)
	}
}

// ask reads from the terminal, also when the installer came in through a pipe.
func ask(q string) (string, error) {
	t, err := os.Open(terminal)
	if err != nil {
		return "", errors.New("no terminal to ask in. To agree without a question, add -y")
	}
	defer t.Close()
	fmt.Print(q)
	s, err := bufio.NewReader(t).ReadString('\n')
	if err == io.EOF {
		return "", errors.New("no answer")
	}
	return strings.TrimSpace(s), err
}

func quiet(name string, args ...string) (string, error) {
	c := exec.Command(name, args...)
	hide(c)
	b, err := c.CombinedOutput()
	if err != nil {
		return string(b), fmt.Errorf("%s: %w: %s", filepath.Base(name), err, strings.TrimSpace(string(b)))
	}
	return string(b), nil
}
