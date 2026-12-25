package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

func (c Config) dial(ctx context.Context, path string, protocols ...string) (*websocket.Conn, error) {
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(c.Site, "http")+path, &websocket.DialOptions{
		HTTPHeader:   http.Header{"Origin": {c.Site}},
		Subprotocols: protocols,
	})
	if err == nil {
		ws.SetReadLimit(256 << 10) // a client sends at most 64 KB at a time
	}
	return ws, err
}

// alive pings as the page does. No answer: the connection is dead.
func keepAlive(ctx context.Context, ws *websocket.Conn, heard *beat) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(30 * time.Second):
		}
		if heard.since() > 70*time.Second {
			ws.CloseNow()
			return
		}
		ws.Write(ctx, websocket.MessageText, []byte("ping"))
	}
}

type beat struct {
	mu sync.Mutex
	at time.Time
}

func (b *beat) now()                 { b.mu.Lock(); b.at = time.Now(); b.mu.Unlock() }
func (b *beat) since() time.Duration { b.mu.Lock(); defer b.mu.Unlock(); return time.Since(b.at) }

func (d *Daemon) context(m *Machine) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	gone := m.gone
	go func() {
		select {
		case <-gone:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

// relay carries SSH clients. Frames: [client id u32 LE][type u8][payload], see worker/index.ts.
func (d *Daemon) relay(m *Machine) error {
	const OPEN, DATA, CLOSE = 0, 1, 2
	c := d.config()
	ctx, cancel := d.context(m)
	defer cancel()
	protocols := []string{"tabbox", m.Secret}
	if c.Key != "" {
		protocols = append(protocols, c.Key)
	}
	ws, err := c.dial(ctx, "/box/"+m.Name+"/host", protocols...)
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	var heard beat
	heard.now()
	go keepAlive(ctx, ws, &heard)
	send := func(id uint32, kind byte, body []byte) error {
		b := make([]byte, 5+len(body))
		binary.LittleEndian.PutUint32(b, id)
		b[4] = kind
		copy(b[5:], body)
		return ws.Write(ctx, websocket.MessageBinary, b)
	}
	var mu sync.Mutex
	clients := map[uint32]*pipe{}
	defer func() {
		mu.Lock()
		defer mu.Unlock()
		for _, p := range clients {
			p.Close()
		}
	}()
	for {
		t, b, err := ws.Read(ctx)
		if err != nil {
			return err
		}
		heard.now()
		if t != websocket.MessageBinary || len(b) < 5 {
			continue
		}
		id := binary.LittleEndian.Uint32(b)
		mu.Lock()
		p := clients[id]
		if b[4] == OPEN && p == nil && len(clients) < 32 {
			p = newPipe(func(b []byte) error { return send(id, DATA, b) })
			clients[id] = p
			go func() {
				d.serve(p, m)
				p.Close()
				mu.Lock()
				delete(clients, id)
				mu.Unlock()
				send(id, CLOSE, nil)
			}()
		}
		mu.Unlock()
		if p == nil {
			continue
		}
		if b[4] == DATA {
			p.put(b[5:])
		} else if b[4] == CLOSE {
			p.Close()
		}
	}
}

// pipe is one relay client as an io.ReadWriteCloser.
type pipe struct {
	in   chan []byte
	rest []byte
	send func([]byte) error
	done chan struct{}
	once sync.Once
}

func newPipe(send func([]byte) error) *pipe {
	return &pipe{in: make(chan []byte, 64), send: send, done: make(chan struct{})}
}
func (p *pipe) put(b []byte) {
	select {
	case p.in <- b: // SSH's own window (about 2 MB per channel) bounds what waits here
	case <-p.done:
	}
}
func (p *pipe) Read(b []byte) (int, error) {
	if len(p.rest) == 0 {
		select {
		case p.rest = <-p.in:
		case <-p.done:
			select { // what came before the end still counts
			case p.rest = <-p.in:
			default:
				return 0, io.EOF
			}
		}
	}
	n := copy(b, p.rest)
	p.rest = p.rest[n:]
	return n, nil
}
func (p *pipe) Write(b []byte) (int, error) { return len(b), p.send(b) }
func (p *pipe) Close() error                { p.once.Do(func() { close(p.done) }); return nil }

const hello = "TABBOX1 "

// Order is what the owner of the cloud asks for, signed with their SSH key.
type Order struct {
	Do    string // ssh, box, rm
	Name  string
	At    int64 // ms
	Nonce string
	CPUs  int
	Mem   int
	For   int // seconds
}

// verify reads "TABBOX1 <base64 json> <base64 signature>".
func (d *Daemon) verify(line string) (*Order, error) {
	bad := errors.New("not allowed")
	f := strings.Fields(line)
	if len(f) != 3 {
		return nil, bad
	}
	body, err := base64.StdEncoding.DecodeString(f[1])
	sig, err2 := base64.StdEncoding.DecodeString(f[2])
	pub, err3 := base64.StdEncoding.DecodeString(d.config().Pub)
	if errors.Join(err, err2, err3) != nil || len(pub) != 51 || !ed25519.Verify(pub[19:], append([]byte("tabbox1\n"), body...), sig) {
		return nil, bad
	}
	var o Order
	if json.Unmarshal(body, &o) != nil || len(o.Nonce) < 16 || math.Abs(float64(time.Now().UnixMilli()-o.At)) > 120_000 {
		return nil, errors.New("not allowed: is the clock right on both computers?")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for n, at := range d.seen {
		if time.Since(at) > 5*time.Minute {
			delete(d.seen, n)
		}
	}
	if _, again := d.seen[o.Nonce]; again {
		return nil, bad
	}
	d.seen[o.Nonce] = time.Now()
	return &o, nil
}

// serve handles one client. It must show a signed order before anything starts. m is the machine it called at the relay, nil for a direct connection.
func (d *Daemon) serve(c io.ReadWriteCloser, m *Machine) {
	late := time.AfterFunc(20*time.Second, func() { c.Close() })
	defer late.Stop()
	r := bufio.NewReaderSize(c, 4<<10)
	if first, err := r.Peek(len(hello)); err != nil || string(first) != hello {
		return
	}
	line, err := r.ReadSlice('\n')
	if err != nil || !late.Stop() {
		return
	}
	o, err := d.verify(string(line))
	if err != nil {
		if m != nil {
			d.answer(c, "", nil, err)
		}
		return
	}
	switch o.Do {
	case "ssh":
		if to := d.find(o.Name); to != nil {
			fmt.Fprintf(c, "%s%s\n", hello, d.proof(o.Nonce))
			d.ssh(c, r, to)
		}
	case "box":
		// The name is in the order, so the relay cannot give a copy of it to another computer.
		if m == nil || o.Name != m.Name || o.At < d.started.UnixMilli() {
			d.answer(c, "", nil, errors.New("not for this computer"))
			return
		}
		b, err := d.box(o.CPUs, o.Mem, min(24*time.Hour, max(time.Minute, time.Duration(o.For)*time.Second)))
		d.answer(c, o.Nonce, b, err)
	case "rm":
		b := d.find(o.Name)
		if b == nil || b.Main {
			d.answer(c, "", nil, errors.New("no box with this name here"))
			return
		}
		d.answer(c, o.Nonce, b, nil) // first: the client may have come through the connection of this box
		d.remove(b)
	}
}

// proof shows that an answer is from us: the relay does not know the secret of the link.
func (d *Daemon) proof(what ...string) string {
	mac := hmac.New(sha256.New, []byte(d.config().Secret))
	mac.Write([]byte(strings.Join(what, "\n")))
	return hex.EncodeToString(mac.Sum(nil))
}

func (d *Daemon) answer(c io.Writer, nonce string, m *Machine, err error) {
	a := map[string]string{}
	if err != nil {
		a["error"] = err.Error()
	} else {
		a["name"], a["hostkey"], a["proof"] = m.Name, m.HostKey, d.proof("answer", nonce, m.Name, m.HostKey)
	}
	b, _ := json.Marshal(a)
	c.Write(append(b, '\n'))
}

func (d *Daemon) ssh(c io.ReadWriteCloser, r io.Reader, m *Machine) {
	d.count(m, 1)
	defer d.count(m, -1)
	if err := d.up(m); err != nil {
		log.Print(m.Name, ": ", err)
		return
	}
	s, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", m.Port), 5*time.Second)
	if err != nil {
		log.Print(m.Name, ": ", err)
		return
	}
	defer s.Close()
	done := make(chan struct{}, 2)
	go func() { io.Copy(s, r); done <- struct{}{} }()
	go func() { io.Copy(c, s); done <- struct{}{} }()
	<-done
}

func (d *Daemon) count(m *Machine, n int) {
	d.mu.Lock()
	m.clients += n
	m.lastUsed = time.Now()
	d.mu.Unlock()
}

// --- The cloud ---

type device struct {
	Name   string  `json:"name"`
	Kind   string  `json:"kind"`
	CPUs   int     `json:"cpus"`
	Memory int     `json:"memory"`
	Load   float64 `json:"load"`
	Native bool    `json:"native"`
	Box    bool    `json:"box"`
	Still  string  `json:"still"`
	Seal   string  `json:"seal"`
}

// join shows a machine in the owner's cloud.
func (d *Daemon) join(m *Machine) error {
	c := d.config()
	ctx, cancel := d.context(m)
	defer cancel()
	ws, err := c.dial(ctx, "/pool/"+c.Pool+"/join")
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	var heard beat
	heard.now()
	go keepAlive(ctx, ws, &heard)
	go func() {
		defer cancel()
		for {
			if _, _, err := ws.Read(ctx); err != nil {
				return
			}
			heard.now()
		}
	}()
	last, sealed, sealAt := "", "", ""
	for {
		c := d.config()
		d.mu.Lock()
		changed := d.changed
		v := device{Name: m.Name, Kind: kind(), CPUs: m.CPUs, Memory: m.Mem, Load: math.Round(m.load*20) / 20, Native: true, Box: !m.Main, Still: d.frozen}
		if m.Main {
			v.CPUs, v.Memory = c.CPUs, c.Mem
		}
		key, port := m.HostKey, d.port
		d.mu.Unlock()
		direct := addresses(port)
		if at := key + strings.Join(direct, " "); at != sealAt {
			sealAt = at
			if sealed, err = seal(c.Secret, m.Name, key, direct); err != nil {
				return err
			}
		}
		v.Seal = sealed
		b, _ := json.Marshal(v)
		if string(b) != last {
			last = string(b)
			if err := ws.Write(ctx, websocket.MessageText, b); err != nil {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return errors.New("disconnected")
		case <-changed:
		case <-time.After(time.Minute): // a new network, a new address
		}
	}
}

// seal hides the host key and the addresses from the relay, and proves to the owner that the relay did not change them.
func seal(secret, name, hostkey string, direct []string) (string, error) {
	k := sha256.Sum256([]byte("tabbox seal " + secret))
	b, err := aes.NewCipher(k[:])
	if err != nil {
		return "", err
	}
	g, err := cipher.NewGCM(b)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, g.NonceSize())
	rand.Read(nonce)
	text, err := json.Marshal(map[string]any{"name": name, "hostkey": hostkey, "direct": direct, "native": true})
	return base64.StdEncoding.EncodeToString(g.Seal(nonce, nonce, text, nil)), err
}

// --- Direct connections, for clients on the same network or tailnet ---

var private = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("172.16.0.0/12"), netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("127.0.0.0/8")}

func isPrivate(a netip.Addr) bool {
	for _, p := range private {
		if p.Contains(a.Unmap()) {
			return true
		}
	}
	return false
}

func addresses(port int) []string {
	out := []string{}
	if port == 0 {
		return out
	}
	all, _ := net.InterfaceAddrs()
	for _, a := range all {
		p, err := netip.ParsePrefix(a.String())
		if err == nil && p.Addr().Is4() && !p.Addr().IsLoopback() && isPrivate(p.Addr()) && len(out) < 6 {
			out = append(out, netip.AddrPortFrom(p.Addr(), uint16(port)).String())
		}
	}
	return out
}

// listen takes connections from private addresses only, and says nothing before it saw a signed order.
func (d *Daemon) listen() error {
	c := d.config()
	l, err := net.Listen("tcp4", fmt.Sprintf(":%d", c.Port))
	if err != nil && c.Port != 0 {
		l, err = net.Listen("tcp4", ":0")
	}
	if err != nil {
		return err
	}
	d.port = l.Addr().(*net.TCPAddr).Port
	slots := make(chan struct{}, 64)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			if a, err := netip.ParseAddrPort(c.RemoteAddr().String()); err != nil || !isPrivate(a.Addr()) {
				c.Close()
				continue
			}
			select {
			case slots <- struct{}{}:
			default:
				c.Close()
				continue
			}
			go func() {
				defer func() { c.Close(); <-slots }()
				c.SetDeadline(time.Now().Add(3 * time.Second))
				d.serve(&direct{Conn: c}, nil)
			}()
		}
	}()
	return nil
}

// direct lifts the time limit after our answer: until then a stranger holds a slot for 3 s.
type direct struct{ net.Conn }

func (c *direct) Write(b []byte) (int, error) {
	if bytes.HasPrefix(b, []byte(hello)) {
		c.SetDeadline(time.Time{})
	}
	return c.Conn.Write(b)
}
