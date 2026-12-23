package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/tunnel"
	"github.com/ahmedalgarbani/ycode/native/vpn/internal/wgconf"
)

// staleAfter: WireGuard renews its session every two minutes while the server
// answers, so after this long without a handshake the server is gone.
const staleAfter = 200 * time.Second

// slowAfter is when the user is told that connecting takes unusually long.
const slowAfter = 6 * time.Second

const maxBackoff = 30 * time.Second

// errNoServer means that no configuration has been chosen.
var errNoServer = errors.New("choose a VPN configuration first")

// Status is what the IDE shows.
type Status struct {
	State         string     `json:"state"` // "connecting" or "connected"
	Server        string     `json:"server"`
	Error         string     `json:"error,omitempty"`
	Endpoint      string     `json:"endpoint,omitempty"`
	ConnectedAt   *time.Time `json:"connectedAt,omitempty"`
	LastHandshake *time.Time `json:"lastHandshake,omitempty"`
	RxBytes       uint64     `json:"rxBytes"`
	TxBytes       uint64     `json:"txBytes"`
	IP            string     `json:"ip,omitempty"`
	Country       string     `json:"country,omitempty"`
}

// saved is what is remembered between runs.
type saved struct {
	ProxyPort int               `json:"proxyPort"`
	LastPort  map[string]uint16 `json:"lastPort"` // the endpoint port that worked, by file
}

// client keeps one tunnel up. Connections wait while there is none, and never
// go around it.
type client struct {
	dir      string
	logf     func(string, ...any)
	patience time.Duration // how long to wait for each handshake, if not the usual time
	onSwap   func()        // closes connections made through the old tunnel

	mu      sync.Mutex
	saved   saved
	status  Status
	tun     *tunnel.Tunnel
	changed chan struct{} // closed when tun changes
	restart context.CancelFunc
}

func newClient(dir string, logf func(string, ...any)) *client {
	c := &client{dir: dir, logf: logf, onSwap: func() {}, changed: make(chan struct{}), status: Status{State: "connecting"}}
	if data, err := os.ReadFile(c.path("state.json")); err == nil {
		_ = json.Unmarshal(data, &c.saved)
	}
	if c.saved.LastPort == nil {
		c.saved.LastPort = map[string]uint16{}
	}
	return c
}

func (c *client) path(name string) string { return filepath.Join(c.dir, name) }

// update changes what is remembered and writes it down.
func (c *client) update(change func(*saved)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	change(&c.saved)
	data, _ := json.Marshal(c.saved)
	if err := os.WriteFile(c.path("state.json"), data, 0o600); err != nil {
		c.logf("Could not save the state: %v", err)
	}
}

// selected reads the configuration that the user chose.
func (c *client) selected() (string, *wgconf.Config, error) {
	data, err := os.ReadFile(c.path("selected"))
	name := filepath.Base(strings.TrimSpace(string(data)))
	if err != nil || strings.TrimSpace(string(data)) == "" {
		return "", nil, errNoServer
	}
	text, err := os.ReadFile(filepath.Join(c.dir, "configs", name))
	if err != nil {
		return name, nil, errNoServer
	}
	cfg, err := wgconf.Parse(text)
	return name, cfg, err
}

// run connects, and connects again whenever the tunnel is lost.
func (c *client) run(ctx context.Context) {
	backoff := time.Second
	for ctx.Err() == nil {
		attempt, cancel := context.WithCancel(ctx)
		c.mu.Lock()
		c.restart = cancel
		c.mu.Unlock()
		err := c.session(attempt)
		switched := attempt.Err() != nil
		cancel()
		if switched || err == nil {
			backoff = time.Second
			continue
		}
		c.logf("Not connected: %v", err)
		c.setStatus(func(s *Status) { s.Error = explain(err) })
		// A new choice ends the wait.
		wait, stop := context.WithCancel(ctx)
		c.mu.Lock()
		c.restart = stop
		c.mu.Unlock()
		select {
		case <-wait.Done():
			backoff = time.Second
		case <-time.After(backoff):
			backoff = min(2*backoff, maxBackoff)
		}
		stop()
	}
}

// reconnect drops the tunnel and starts again with the current choice.
func (c *client) reconnect() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.restart != nil {
		c.restart()
	}
}

// session is one tunnel, from connecting until it is lost.
func (c *client) session(ctx context.Context) error {
	name, cfg, err := c.selected()
	c.setStatus(func(s *Status) { *s = Status{State: "connecting", Server: name, Error: s.Error} })
	if err != nil {
		return err
	}
	slow := time.AfterFunc(slowAfter, func() {
		c.setStatus(func(s *Status) {
			if s.State == "connecting" {
				s.Error = "The VPN server has not answered yet. Still trying."
			}
		})
	})
	defer slow.Stop()
	t, err := tunnel.Start(ctx, cfg, tunnel.Options{Ports: c.ports(name, cfg), DefaultKeepalive: 25, FirstTimeout: c.patience, NextTimeout: c.patience, Logf: c.logf})
	if err != nil {
		return err
	}
	defer func() {
		c.setTunnel(nil)
		t.Close()
	}()
	now := time.Now()
	c.setStatus(func(s *Status) {
		*s = Status{State: "connected", Server: name, Endpoint: t.Endpoint().String(), ConnectedAt: &now}
	})
	c.setTunnel(t)
	c.update(func(s *saved) { s.LastPort[name] = t.Endpoint().Port() })
	go c.findIP(ctx, t)

	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
		stats, err := t.Stats()
		if err != nil {
			continue
		}
		c.setStatus(func(s *Status) {
			s.LastHandshake, s.RxBytes, s.TxBytes = &stats.LastHandshake, stats.RxBytes, stats.TxBytes
		})
		if time.Since(stats.LastHandshake) > staleAfter {
			c.logf("The server stopped answering")
			return nil
		}
	}
}

// ports lists the UDP ports to try. Many networks block only the usual one.
func (c *client) ports(name string, cfg *wgconf.Config) []uint16 {
	c.mu.Lock()
	last := c.saved.LastPort[name]
	c.mu.Unlock()
	ports := []uint16{cfg.Peers[0].EndpointPort}
	if last != 0 {
		ports = append([]uint16{last}, ports...)
	}
	if wgconf.Describe(cfg, name).Proton {
		ports = append(ports, wgconf.ProtonWireGuardPorts...)
	}
	return ports
}

func (c *client) findIP(ctx context.Context, t *tunnel.Tunnel) {
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	if info, err := checkPublicIP(ctx, t.DialContext); err == nil {
		c.setStatus(func(s *Status) { s.IP, s.Country = info.IP, info.Country })
	} else if ctx.Err() == nil {
		c.logf("Could not find the public address: %v", err)
	}
}

func (c *client) setStatus(change func(*Status)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	change(&c.status)
}

func (c *client) currentStatus() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status
}

func (c *client) setTunnel(t *tunnel.Tunnel) {
	c.mu.Lock()
	c.tun = t
	close(c.changed)
	c.changed = make(chan struct{})
	c.mu.Unlock()
	c.onSwap()
}

// wait returns the tunnel as soon as there is one.
func (c *client) wait(ctx context.Context) (*tunnel.Tunnel, error) {
	for {
		c.mu.Lock()
		t, changed := c.tun, c.changed
		c.mu.Unlock()
		if t != nil {
			return t, nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return nil, fmt.Errorf("the VPN is not connected: %w", ctx.Err())
		}
	}
}

// The proxy opens every connection through these.

func (c *client) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	t, err := c.wait(ctx)
	if err != nil {
		return nil, err
	}
	return t.DialContext(ctx, network, address)
}

func (c *client) LookupHost(ctx context.Context, host string) ([]netip.Addr, error) {
	t, err := c.wait(ctx)
	if err != nil {
		return nil, err
	}
	return t.LookupHost(ctx, host)
}

func (c *client) ListenUDP(ipv6 bool) (net.PacketConn, error) {
	c.mu.Lock()
	t := c.tun
	c.mu.Unlock()
	if t == nil {
		return nil, errors.New("the VPN is not connected")
	}
	return t.ListenUDP(ipv6)
}

func explain(err error) string {
	var dns *net.DNSError
	switch {
	case errors.Is(err, tunnel.ErrNoHandshake):
		return "The VPN server did not answer. This network may block VPN traffic, or the configuration is no longer valid. Try another one."
	case errors.As(err, &dns):
		return "The address of the VPN server could not be found. Check your internet connection."
	}
	return strings.ToUpper(err.Error()[:1]) + err.Error()[1:]
}
