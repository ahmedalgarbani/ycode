// Package tunnel runs a WireGuard client entirely in user space.
//
// Instead of a virtual network adapter (which needs administrator rights on
// Windows), the decrypted IP packets are handed to gVisor's TCP/IP stack
// running inside this process. Other code then opens TCP/UDP connections
// "inside" the tunnel through DialContext / ListenUDP, which is what the
// local SOCKS5/HTTP proxy does.
package tunnel

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/wgconf"
)

// DefaultMTU is the usual WireGuard MTU.
const DefaultMTU = 1420

// ErrNoHandshake means the server never answered.
var ErrNoHandshake = errors.New("the VPN server did not answer")

// Options tune how the tunnel is started.
type Options struct {
	// MTU overrides the MTU from the file (0 = file value or DefaultMTU).
	MTU int
	// DefaultKeepalive is used for peers without PersistentKeepalive.
	DefaultKeepalive int
	// Ports lists the endpoint ports to try, in order, for a single-peer
	// configuration. Empty means "only the port from the file".
	Ports []uint16
	// FirstTimeout is how long to wait for the first handshake on the first
	// port, NextTimeout on every following port.
	FirstTimeout time.Duration
	NextTimeout  time.Duration
	// Logf receives important messages, Debugf the verbose wireguard-go log.
	Logf   func(format string, args ...any)
	Debugf func(format string, args ...any)
	// LookupEndpoint resolves endpoint host names (defaults to the system resolver).
	LookupEndpoint func(ctx context.Context, host string) ([]netip.Addr, error)
	// NewBind creates the UDP socket layer (tests may override it).
	NewBind func() conn.Bind
	// FallbackBind retries with a plain standard-library bind when NewBind
	// cannot open its sockets. Start enables it when NewBind is not set.
	FallbackBind bool
}

// Tunnel is a running WireGuard session.
type Tunnel struct {
	cfg      *wgconf.Config
	dev      *device.Device
	tnet     *netstack.Net
	endpoint netip.AddrPort
	mtu      int
	hasV4    bool
	hasV6    bool
	local4   netip.Addr
	local6   netip.Addr
	started  time.Time
	dns      *dnsCache

	closeOnce sync.Once
	closed    chan struct{}
}

// Stats is a snapshot of the tunnel counters.
type Stats struct {
	LastHandshake time.Time `json:"last_handshake"`
	RxBytes       uint64    `json:"rx_bytes"`
	TxBytes       uint64    `json:"tx_bytes"`
}

// Start brings the tunnel up and waits for the first handshake. When the
// configured port does not answer, the other ports in opts.Ports are tried.
func Start(ctx context.Context, cfg *wgconf.Config, opts Options) (*Tunnel, error) {
	if opts.Logf == nil {
		opts.Logf = func(string, ...any) {}
	}
	if opts.Debugf == nil {
		opts.Debugf = func(string, ...any) {}
	}
	if opts.FirstTimeout <= 0 {
		opts.FirstTimeout = 8 * time.Second
	}
	if opts.NextTimeout <= 0 {
		opts.NextTimeout = 5 * time.Second
	}
	if opts.LookupEndpoint == nil {
		opts.LookupEndpoint = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
	}
	if opts.NewBind == nil {
		opts.NewBind = conn.NewDefaultBind
		opts.FallbackBind = true
	}

	endpoints := make([]netip.AddrPort, len(cfg.Peers))
	for i, p := range cfg.Peers {
		addr, err := resolveEndpoint(ctx, p.EndpointHost, opts.LookupEndpoint)
		if err != nil {
			return nil, fmt.Errorf("cannot resolve server address %q: %w", p.EndpointHost, err)
		}
		endpoints[i] = netip.AddrPortFrom(addr, p.EndpointPort)
	}

	ports := []uint16{cfg.Peers[0].EndpointPort}
	if len(cfg.Peers) == 1 && len(opts.Ports) > 0 {
		ports = dedupePorts(opts.Ports)
	}

	var lastErr error
	for i, port := range ports {
		eps := append([]netip.AddrPort(nil), endpoints...)
		eps[0] = netip.AddrPortFrom(eps[0].Addr(), port)
		timeout := opts.FirstTimeout
		if i > 0 {
			timeout = opts.NextTimeout
		}
		opts.Logf("Connecting to %s (UDP), waiting up to %s for the handshake", eps[0], timeout.Round(time.Second))
		t, err := startOnce(cfg, eps, opts)
		if err != nil {
			return nil, err
		}
		err = t.waitHandshake(ctx, timeout)
		if err == nil {
			opts.Logf("Handshake with %s completed", eps[0])
			return t, nil
		}
		t.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		lastErr = err
		opts.Logf("No answer from %s", eps[0])
	}
	return nil, lastErr
}

func startOnce(cfg *wgconf.Config, endpoints []netip.AddrPort, opts Options) (*Tunnel, error) {
	mtu := opts.MTU
	if mtu <= 0 {
		mtu = cfg.MTU
	}
	if mtu <= 0 {
		mtu = DefaultMTU
	}
	if mtu < 1280 {
		mtu = 1280 // smaller values break IPv6 and are never needed in practice
	}
	t := &Tunnel{cfg: cfg, mtu: mtu, endpoint: endpoints[0], closed: make(chan struct{})}
	for _, a := range cfg.LocalAddrs() {
		if a.Is4() && !t.hasV4 {
			t.hasV4, t.local4 = true, a
		} else if a.Is6() && !t.hasV6 {
			t.hasV6, t.local6 = true, a
		}
	}
	var dns []netip.Addr
	for _, d := range cfg.DNS {
		if (d.Is4() && t.hasV4) || (d.Is6() && t.hasV6) {
			dns = append(dns, d)
		}
	}
	if len(dns) == 0 {
		// No usable DNS server in the file: use public resolvers, still
		// reached through the tunnel so nothing leaks.
		if t.hasV4 {
			dns = append(dns, netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("9.9.9.9"))
		}
		if t.hasV6 {
			dns = append(dns, netip.MustParseAddr("2606:4700:4700::1111"))
		}
	}

	uapi, err := cfg.UAPI(wgconf.UAPIOptions{Endpoints: endpoints, DefaultKeepalive: opts.DefaultKeepalive})
	if err != nil {
		return nil, err
	}
	logger := &device.Logger{
		Verbosef: func(format string, args ...any) { opts.Debugf("wireguard: "+format, args...) },
		Errorf:   func(format string, args ...any) { opts.Debugf("wireguard error: "+format, args...) },
	}
	// The default bind is the fastest, but it gives up when, for example,
	// IPv6 is unavailable; fall back to the plain IPv4/IPv6 bind then.
	binds := []func() conn.Bind{opts.NewBind}
	if opts.FallbackBind {
		binds = append(binds, newUDPBind)
	}
	var lastErr error
	for i, newBind := range binds {
		tunDev, tnet, err := netstack.CreateNetTUN(cfg.LocalAddrs(), dns, mtu)
		if err != nil {
			return nil, fmt.Errorf("cannot create the user-space network stack: %w", err)
		}
		dev := device.NewDevice(tunDev, newBind(), logger)
		if err := dev.IpcSet(uapi); err != nil {
			dev.Close()
			return nil, fmt.Errorf("invalid WireGuard settings: %w", err)
		}
		if err := dev.Up(); err != nil {
			dev.Close()
			lastErr = fmt.Errorf("cannot open the UDP socket: %w", err)
			if i+1 < len(binds) {
				opts.Debugf("default UDP bind failed (%v), using the fallback bind", err)
			}
			continue
		}
		t.dev = dev
		t.tnet = tnet
		t.started = time.Now()
		t.dns = newDNSCache(tnet)
		return t, nil
	}
	return nil, lastErr
}

func (t *Tunnel) waitHandshake(ctx context.Context, timeout time.Duration) error {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		if st, err := t.Stats(); err == nil && !st.LastHandshake.IsZero() {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return ErrNoHandshake
		case <-tick.C:
		}
	}
}

// Stats returns the current counters (summed over all peers).
func (t *Tunnel) Stats() (Stats, error) {
	var st Stats
	text, err := t.dev.IpcGet()
	if err != nil {
		return st, err
	}
	var hsSec, hsNsec int64
	sc := bufio.NewScanner(strings.NewReader(text))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), "=")
		if !ok {
			continue
		}
		switch k {
		case "public_key":
			hsSec, hsNsec = 0, 0
		case "last_handshake_time_sec":
			hsSec, _ = strconv.ParseInt(v, 10, 64)
		case "last_handshake_time_nsec":
			hsNsec, _ = strconv.ParseInt(v, 10, 64)
			if hsSec != 0 || hsNsec != 0 {
				if hs := time.Unix(hsSec, hsNsec); hs.After(st.LastHandshake) {
					st.LastHandshake = hs
				}
			}
		case "rx_bytes":
			n, _ := strconv.ParseUint(v, 10, 64)
			st.RxBytes += n
		case "tx_bytes":
			n, _ := strconv.ParseUint(v, 10, 64)
			st.TxBytes += n
		}
	}
	return st, nil
}

// Endpoint is the server address actually in use.
func (t *Tunnel) Endpoint() netip.AddrPort { return t.endpoint }

// MTU is the MTU of the user-space interface.
func (t *Tunnel) MTU() int { return t.mtu }

// Started is when the tunnel was created.
func (t *Tunnel) Started() time.Time { return t.started }

// Done is closed when the tunnel is closed.
func (t *Tunnel) Done() <-chan struct{} { return t.closed }

// Close tears the tunnel down. It is safe to call more than once.
func (t *Tunnel) Close() error {
	t.closeOnce.Do(func() {
		close(t.closed)
		if t.dev != nil {
			t.dev.Close()
		}
	})
	return nil
}

// LookupHost resolves a name through the tunnel's DNS servers (cached).
// IPv4 addresses come first.
func (t *Tunnel) LookupHost(ctx context.Context, host string) ([]netip.Addr, error) {
	if a, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		return []netip.Addr{a.Unmap()}, nil
	}
	return t.dns.lookup(ctx, host)
}

// DialContext opens a connection inside the tunnel. network is "tcp",
// "tcp4", "tcp6", "udp", "udp4" or "udp6"; address is host:port.
func (t *Tunnel) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	select {
	case <-t.closed:
		return nil, &net.OpError{Op: "dial", Net: network, Err: errors.New("VPN tunnel is closed")}
	default:
	}
	host, portStr, err := net.SplitHostPort(address)
	if err != nil {
		return nil, &net.OpError{Op: "dial", Net: network, Err: err}
	}
	port, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil {
		return nil, &net.OpError{Op: "dial", Net: network, Err: fmt.Errorf("invalid port %q", portStr)}
	}
	var wantV4, wantV6 bool
	switch network {
	case "tcp", "udp":
		wantV4, wantV6 = true, true
	case "tcp4", "udp4":
		wantV4 = true
	case "tcp6", "udp6":
		wantV6 = true
	default:
		return nil, &net.OpError{Op: "dial", Net: network, Err: net.UnknownNetworkError(network)}
	}
	addrs, err := t.LookupHost(ctx, host)
	if err != nil {
		return nil, &net.OpError{Op: "dial", Net: network, Err: err}
	}
	var targets []netip.AddrPort
	for _, a := range addrs {
		if (a.Is4() && wantV4 && t.hasV4) || (a.Is6() && wantV6 && t.hasV6) {
			targets = append(targets, netip.AddrPortFrom(a, uint16(port)))
		}
	}
	if len(targets) == 0 {
		return nil, &net.OpError{Op: "dial", Net: network, Err: fmt.Errorf("no usable address for %s", host)}
	}
	udp := strings.HasPrefix(network, "udp")
	var firstErr error
	for i, target := range targets {
		if udp {
			c, err := t.tnet.DialUDPAddrPort(netip.AddrPort{}, target)
			if err == nil {
				return c, nil
			}
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		attemptCtx := ctx
		cancel := func() {}
		if deadline, ok := ctx.Deadline(); ok && len(targets)-i > 1 {
			remaining := time.Until(deadline)
			share := remaining / time.Duration(len(targets)-i)
			if share < 2*time.Second {
				share = min(2*time.Second, remaining)
			}
			attemptCtx, cancel = context.WithTimeout(ctx, share)
		}
		c, err := t.tnet.DialContextTCPAddrPort(attemptCtx, target)
		cancel()
		if err == nil {
			return c, nil
		}
		if firstErr == nil {
			firstErr = err
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, &net.OpError{Op: "dial", Net: network, Err: firstErr}
}

// ListenUDP opens an unconnected UDP socket inside the tunnel (used for
// SOCKS5 UDP ASSOCIATE). It returns nil, nil when the tunnel has no address
// of that family.
func (t *Tunnel) ListenUDP(ipv6 bool) (net.PacketConn, error) {
	var (
		c   *gonet.UDPConn
		err error
	)
	// gVisor treats an explicit 0.0.0.0 as a real (unroutable) address, so
	// bind to the tunnel's own address instead.
	switch {
	case ipv6 && t.hasV6:
		c, err = t.tnet.ListenUDPAddrPort(netip.AddrPortFrom(t.local6, 0))
	case !ipv6 && t.hasV4:
		c, err = t.tnet.ListenUDPAddrPort(netip.AddrPortFrom(t.local4, 0))
	default:
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return c, nil
}

// HasIPv6 reports whether the tunnel carries IPv6.
func (t *Tunnel) HasIPv6() bool { return t.hasV6 }

func resolveEndpoint(ctx context.Context, host string, lookup func(context.Context, string) ([]netip.Addr, error)) (netip.Addr, error) {
	if a, err := netip.ParseAddr(host); err == nil {
		return a.Unmap(), nil
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	addrs, err := lookup(ctx, host)
	if err != nil {
		return netip.Addr{}, err
	}
	for _, a := range addrs { // IPv4 is far more likely to work
		if a.Unmap().Is4() {
			return a.Unmap(), nil
		}
	}
	if len(addrs) > 0 {
		return addrs[0], nil
	}
	return netip.Addr{}, errors.New("no address found")
}

func dedupePorts(in []uint16) []uint16 {
	seen := map[uint16]bool{}
	var out []uint16
	for _, p := range in {
		if p != 0 && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}
