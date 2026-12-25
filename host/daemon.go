package main

import (
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Machine is one VM: the main one, or a box that somebody made for one job.
type Machine struct {
	Name     string
	Main     bool
	CPUs     int
	Mem      int
	Until    int64  // a box ends here
	Port     int    // of its sshd, on 127.0.0.1
	HostKey  string // base64, after the first start
	Secret   string // owns the name at the relay
	Made     bool
	GPU      bool   // as it was started last
	Lent     []Lend // as it was started last
	SetCPUs  int
	SetMem   int
	mu       sync.Mutex // start and stop, one at a time
	pid      int
	clients  int
	load     float64
	lastUsed time.Time
	gone     chan struct{}
}

type Daemon struct {
	mu       sync.Mutex // everything below, and the fields of the machines that are not under their own lock
	cfg      Config
	machines []*Machine
	frozen   string // why, or ""
	port     int
	seen     map[string]time.Time // nonces
	started  time.Time
	boxes    sync.Mutex // counting the boxes and adding one
	engine   engine
	changed  chan struct{}
}

// Status is what `tabbox-host status` reads.
type Status struct {
	At       int64
	State    string
	Machines []MachineStatus
}
type MachineStatus struct {
	Name    string
	On      bool
	Load    float64
	Clients int
}

func newDaemon(c Config) *Daemon {
	d := &Daemon{cfg: c, seen: map[string]time.Time{}, started: time.Now(), changed: make(chan struct{})}
	load(in("machines.json"), &d.machines)
	for _, m := range d.machines {
		m.gone = make(chan struct{})
	}
	return d
}

func (d *Daemon) config() Config { d.mu.Lock(); defer d.mu.Unlock(); return d.cfg }
func (d *Daemon) list() []*Machine {
	d.mu.Lock()
	defer d.mu.Unlock()
	return slices.Clone(d.machines)
}
func (d *Daemon) find(name string) *Machine {
	for _, m := range d.list() {
		if m.Name == name {
			return m
		}
	}
	return nil
}
func (d *Daemon) persist() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := save(in("machines.json"), d.machines); err != nil {
		log.Print(err)
	}
}

// tell wakes the pool connections: something about a machine is new.
func (d *Daemon) tell() {
	d.mu.Lock()
	defer d.mu.Unlock()
	close(d.changed)
	d.changed = make(chan struct{})
}

func (d *Daemon) add(name string, main bool, cpus, mem int, until int64) (*Machine, error) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	m := &Machine{Name: name, Main: main, CPUs: cpus, Mem: mem, Until: until, Port: port, Secret: random(32), gone: make(chan struct{})}
	d.mu.Lock()
	d.machines = append(d.machines, m)
	d.mu.Unlock()
	d.persist()
	return m, nil
}

// up starts a machine that is off. An SSH client waits here: about 0.3 s.
func (d *Daemon) up(m *Machine) error {
	c := d.config()
	m.mu.Lock()
	defer m.mu.Unlock()
	d.mu.Lock()
	why, on := d.frozen, m.pid != 0
	m.lastUsed = time.Now()
	d.mu.Unlock()
	if why != "" {
		return errors.New(why)
	}
	if c.Until > 0 && time.Now().Unix() > c.Until {
		return errors.New("the time is over")
	}
	if on {
		return nil
	}
	cpus, mem, disk := m.CPUs, m.Mem, max(1, c.Disk/max(1, c.boxes()))
	if m.Main {
		cpus, mem, disk = c.CPUs, c.Mem, c.Disk
	}
	e := d.engine
	env, creds, lent := c.keys()
	if !m.Made {
		// The denied address is public, but inside Azure it is the service of the host. IPv6: the other devices of a home have public addresses.
		a := []string{"machine", "create", "--name", m.Name, "--from", in("base.smolmachine"), "--cpus", strconv.Itoa(cpus), "--mem", strconv.Itoa(mem), "--storage", strconv.Itoa(disk), "--block-private", "--deny-cidr", "168.63.129.16/32", "--deny-cidr", "::/0", "-p", fmt.Sprintf("127.0.0.1:%d:22", m.Port), "-e", "TABBOX_PUB=" + c.Pub}
		a = append(append(append(a, gpu(c.GPU)...), creds...), "--", "sh", "-c", boot)
		if _, err := e.run(env, a...); err != nil {
			return err
		}
	} else {
		a := []string{"machine", "update", "--name", m.Name}
		if cpus != m.SetCPUs || mem != m.SetMem {
			a = append(a, "--cpus", strconv.Itoa(cpus), "--mem", strconv.Itoa(mem))
		}
		if c.GPU != m.GPU {
			a = append(a, map[bool]string{true: "--gpu", false: "--no-gpu"}[c.GPU])
		}
		if len(a) > 4 {
			if _, err := e.run(nil, a...); err != nil {
				return err
			}
		}
		if !slices.Equal(lent, m.Lent) {
			for _, l := range m.Lent {
				if _, err := e.run(nil, "machine", "credentials", "remove", "--name", m.Name, credName(l)); err != nil {
					return err
				}
			}
			if len(creds) > 0 {
				if _, err := e.run(env, append([]string{"machine", "credentials", "add", "--name", m.Name}, creds...)...); err != nil {
					return err
				}
			}
		}
	}
	m.Made, m.SetCPUs, m.SetMem, m.Lent, m.GPU = true, cpus, mem, lent, c.GPU
	d.persist()
	if err := e.start(env, m.Name); err != nil {
		return err
	}
	pid := e.pid(m.Name)
	if err := waitSSH(m.Port); err != nil {
		e.run(nil, "machine", "stop", "--name", m.Name)
		return err
	}
	if m.HostKey == "" {
		out, err := e.run(nil, "machine", "exec", "--name", m.Name, "--", "cut", "-d", " ", "-f2", "/etc/ssh/ssh_host_ed25519_key.pub")
		if err != nil {
			return err
		}
		m.HostKey = regexp.MustCompile(`AAAA[A-Za-z0-9+/=]+`).FindString(out)
		if !pubRe.MatchString(m.HostKey) {
			return errors.New("no host key")
		}
		d.persist()
	}
	d.mu.Lock()
	m.pid, m.lastUsed = pid, time.Now()
	if d.frozen != "" { // it was paused while this one started
		freeze(pid, true)
	}
	d.mu.Unlock()
	d.tell()
	return nil
}

// keys is what the owner lends: the value goes to the environment of the VM's process on this side, the machine gets a placeholder.
func (c Config) keys() (env, creds []string, lent []Lend) {
	for _, l := range c.Lend {
		if v, err := os.ReadFile(in("keys", l.Name)); err == nil {
			env = append(env, l.Name+"="+string(v))
			creds = append(creds, "--credential", credName(l)+"="+l.Name+"@"+l.Host)
			lent = append(lent, l)
		}
	}
	return
}

// give hands new keys, and new values of old ones, to a machine that is running. The first key needs a start, because
// only then the VM gets the certificates: the machine is turned off if nobody uses it, or gets the key at its next start.
func (d *Daemon) give(m *Machine, c Config) {
	if !m.mu.TryLock() {
		return // it starts or stops now
	}
	d.mu.Lock()
	on, free := m.pid != 0, m.clients == 0 && m.load < 0.05
	d.mu.Unlock()
	env, creds, lent := c.keys()
	if first := len(m.Lent) == 0; !on || first || len(creds) == 0 || slices.Equal(lent, m.Lent) {
		m.mu.Unlock()
		if on && first && len(creds) > 0 && free {
			d.down(m)
		}
		return
	}
	defer m.mu.Unlock()
	if _, err := d.engine.run(env, append([]string{"machine", "credentials", "add", "--name", m.Name}, creds...)...); err != nil {
		log.Print(m.Name, ": ", err)
		return
	}
	m.Lent = lent
	d.persist()
	// For the next SSH sessions.
	if _, err := d.engine.run(env, "machine", "exec", "--name", m.Name, "--", "sh", "-c", environment); err != nil {
		log.Print(m.Name, ": ", err)
	}
}

func credName(l Lend) string { return strings.ToLower(strings.ReplaceAll(l.Name, "_", "-")) }

func waitSSH(port int) error {
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), time.Second)
		if err != nil {
			continue
		}
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		b := make([]byte, 4)
		_, err = io.ReadFull(c, b)
		c.Close()
		if err == nil && string(b) == "SSH-" {
			return nil
		}
	}
	return errors.New("SSH did not start in the machine")
}

func (d *Daemon) down(m *Machine) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	d.mu.Lock()
	pid := m.pid
	m.pid, m.load = 0, 0
	frozen := d.frozen != ""
	d.mu.Unlock()
	if pid == 0 {
		return nil
	}
	if frozen {
		freeze(pid, false) // a frozen VM cannot write its disk
	}
	_, err := d.engine.run(nil, "machine", "stop", "--name", m.Name)
	d.tell()
	return err
}

func (d *Daemon) remove(m *Machine) {
	d.mu.Lock()
	i := slices.Index(d.machines, m)
	if i >= 0 {
		d.machines = slices.Delete(d.machines, i, i+1)
	}
	d.mu.Unlock()
	if i < 0 {
		return
	}
	m.hangUp()
	d.persist()
	d.down(m)
	if _, err := d.engine.run(nil, "machine", "delete", "--force", "--name", m.Name); err != nil {
		log.Print(err)
	}
}

// boxes is how many boxes fit: each one needs a CPU.
func (c Config) boxes() int { return min(c.Boxes, c.CPUs) }

// box makes a new machine for one job. All boxes together get what the main machine gets, so the worst case is twice the limit, as join says.
func (d *Daemon) box(cpus, mem int, life time.Duration) (*Machine, error) {
	c := d.config()
	m, err := func() (*Machine, error) {
		d.boxes.Lock()
		defer d.boxes.Unlock()
		usedMem, usedCPUs, boxes := 0, 0, 0
		for _, m := range d.list() {
			if !m.Main {
				boxes++
				usedMem += m.Mem
				usedCPUs += m.CPUs
			}
		}
		if boxes >= c.boxes() {
			return nil, fmt.Errorf("this computer allows %d boxes at the same time", c.boxes())
		}
		mem = max(512, mem)
		if mem > c.Mem-usedMem {
			return nil, fmt.Errorf("%d MB of memory left for boxes here", max(0, c.Mem-usedMem))
		}
		// One CPU stays for each box that can still come.
		cpus = max(1, min(cpus, c.CPUs-usedCPUs-(c.boxes()-boxes-1)))
		return d.add("box-"+random(8), false, cpus, mem, time.Now().Add(life).Unix())
	}()
	if err != nil {
		return nil, err
	}
	if err := d.up(m); err != nil {
		d.remove(m)
		return nil, err
	}
	d.connect(m)
	return m, nil
}

func (m *Machine) hangUp() {
	select {
	case <-m.gone:
	default:
		close(m.gone)
	}
}

func (d *Daemon) connect(m *Machine) {
	go d.keep(m, d.relay)
	go d.keep(m, d.join)
}

// keep holds a connection of a machine open until the machine is gone.
func (d *Daemon) keep(m *Machine, f func(*Machine) error) {
	wait := time.Second
	for {
		at := time.Now()
		err := f(m)
		select {
		case <-m.gone:
			return
		default:
		}
		if time.Since(at) > time.Minute {
			wait = time.Second
		}
		log.Printf("%s: %v. Again in %s", m.Name, err, wait)
		select {
		case <-m.gone:
			return
		case <-time.After(wait):
		}
		wait = min(30*time.Second, wait*2)
	}
}

// reason says why the machines must be still now.
func (c Config) reason() string {
	switch {
	case c.Paused:
		return "paused"
	case !c.Battery && onBattery():
		return "on battery"
	case c.OnlyIdle && userIdle() < 5*time.Minute:
		return "its owner is using it"
	}
	return ""
}

func daemon(c Config) error {
	d := newDaemon(c)
	stepBack()
	os.WriteFile(in("pid"), []byte(strconv.Itoa(os.Getpid())), 0o600)
	// Machines of an earlier run: their state is not ours any more.
	var wg sync.WaitGroup
	for _, m := range d.list() {
		wg.Add(1)
		go func() { defer wg.Done(); d.engine.run(nil, "machine", "stop", "--name", m.Name) }()
	}
	wg.Wait()
	if d.find(c.Name) == nil {
		return errors.New("the machine is missing. Run tabbox-host leave, then join again")
	}
	if err := d.listen(); err != nil {
		log.Print("no direct connections: ", err)
	}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	online, file := false, in("config.json")
	var stamp time.Time
	if s, err := os.Stat(file); err == nil {
		stamp = s.ModTime()
	}
	for tick := 0; ; tick++ {
		if s, err := os.Stat(file); err != nil {
			d.end()
			return nil // `leave`
		} else if s.ModTime() != stamp {
			stamp = s.ModTime()
			var n Config
			if load(file, &n) == nil {
				d.mu.Lock()
				old := d.cfg
				d.cfg = n
				d.mu.Unlock()
				// Only what a running machine cannot take over is a reason to turn it off: it can have a quiet job.
				if old.CPUs != n.CPUs || old.Mem != n.Mem || old.GPU != n.GPU {
					d.restartIdle()
				}
				d.takeBack(n)
			}
		}
		c := d.config()
		was := online
		if over := c.Until > 0 && time.Now().Unix() > c.Until; over == online {
			if online = !over; online {
				for _, m := range d.list() {
					m.gone = make(chan struct{})
					d.connect(m)
				}
			} else {
				for _, m := range d.list() {
					m.hangUp()
				}
				d.end()
			}
		}
		if tick%5 == 0 || was != online || c.Paused != (d.why() == "paused") {
			d.look(c, online)
		}
		select {
		case <-stop:
			d.end()
			return nil
		case <-time.After(time.Second):
		}
	}
}

func (d *Daemon) why() string { d.mu.Lock(); defer d.mu.Unlock(); return d.frozen }

func (d *Daemon) end() {
	var wg sync.WaitGroup
	for _, m := range d.list() {
		wg.Add(1)
		go func() { defer wg.Done(); d.down(m) }()
	}
	wg.Wait()
}

// takeBack turns off every machine with a key that is not lent any more, also a busy one.
func (d *Daemon) takeBack(c Config) {
	for _, m := range d.list() {
		if slices.ContainsFunc(m.Lent, func(l Lend) bool {
			return !slices.ContainsFunc(c.Lend, func(k Lend) bool { return k.Name == l.Name && k.Host == l.Host })
		}) {
			d.down(m)
		}
	}
}

// restartIdle turns off machines that nobody uses, so they start again with the new settings.
func (d *Daemon) restartIdle() {
	for _, m := range d.list() {
		d.mu.Lock()
		free := m.clients == 0 && m.load < 0.05
		d.mu.Unlock()
		if free {
			d.down(m)
		}
	}
}

// look runs every 5 s: freeze or go on, measure, turn off what is idle, delete boxes that ended.
func (d *Daemon) look(c Config, online bool) {
	why := c.reason()
	d.mu.Lock()
	was := d.frozen
	d.frozen = why
	if (was == "") != (why == "") {
		for _, m := range d.machines {
			if m.pid != 0 {
				freeze(m.pid, why != "")
			}
		}
	}
	d.mu.Unlock()
	if was != why {
		log.Printf("state: %q", why)
		d.tell()
	}
	d.takeBack(c) // again: one could be starting when the key was taken back
	s := Status{At: time.Now().Unix(), State: "shared"}
	if !online {
		s.State = "the time is over. Share again with: tabbox-host set for=20h"
	} else if why != "" {
		s.State = "still, " + why
	}
	var wg sync.WaitGroup
	for _, m := range d.list() {
		if m.Until > 0 && time.Now().Unix() > m.Until {
			go d.remove(m)
			continue
		}
		d.mu.Lock()
		on := m.pid != 0
		d.mu.Unlock()
		if !on || why != "" {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			d.give(m, c)
			l, err := d.engine.load(m.Name, max(1, m.SetCPUs))
			d.mu.Lock()
			if m.pid == 0 {
				d.mu.Unlock()
				return
			}
			dead := err != nil && !alive(m.pid)
			if dead {
				m.pid, m.load = 0, 0
			} else if err == nil {
				m.load = l
			}
			if m.clients > 0 || m.load > 0.03 {
				m.lastUsed = time.Now()
			}
			idle := !dead && time.Since(m.lastUsed) > time.Duration(c.Idle)*time.Second
			d.mu.Unlock()
			if idle {
				log.Print(m.Name, " is idle: off")
				d.down(m)
			}
			d.tell()
		}()
	}
	wg.Wait()
	d.mu.Lock()
	for _, m := range d.machines {
		s.Machines = append(s.Machines, MachineStatus{m.Name, m.pid != 0, m.load, m.clients})
	}
	d.mu.Unlock()
	save(in("status.json"), s)
}

func logTo() *os.File {
	f, err := os.OpenFile(filepath.Join(home(), "log"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	check(err)
	return f
}
