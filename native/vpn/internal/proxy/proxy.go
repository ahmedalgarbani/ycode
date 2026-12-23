// Package proxy implements a local "mixed" proxy: one TCP port that speaks
// HTTP (CONNECT and plain requests), SOCKS5 (CONNECT and UDP ASSOCIATE) and
// SOCKS4/4a. Every outgoing connection is made through a Backend, which in
// this program is the user-space WireGuard tunnel.
package proxy

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Backend opens connections on behalf of proxy clients.
type Backend interface {
	DialContext(ctx context.Context, network, address string) (net.Conn, error)
	LookupHost(ctx context.Context, host string) ([]netip.Addr, error)
	// ListenUDP returns an unconnected UDP socket, or nil, nil when the
	// address family is not available.
	ListenUDP(ipv6 bool) (net.PacketConn, error)
}

// ErrNotConnected is reported to clients while no backend is set.
var ErrNotConnected = errors.New("YCode VPN is not connected")

const (
	handshakeTimeout = 30 * time.Second
	dialTimeout      = 20 * time.Second
)

// Server is a running proxy.
type Server struct {
	ln      net.Listener
	logf    func(string, ...any)
	backend atomic.Pointer[backendBox]
	httpLn  *chanListener
	httpSrv *http.Server
	tr      *http.Transport
	rp      *httputil.ReverseProxy

	mu      sync.Mutex
	conns   map[net.Conn]struct{}
	closed  bool
	active  atomic.Int64
	total   atomic.Uint64
	wg      sync.WaitGroup
	closeCh chan struct{}
}

type backendBox struct{ b Backend }

// Listen starts a proxy on addr (for example "127.0.0.1:1080"). logf may be nil.
func Listen(addr string, logf func(string, ...any)) (*Server, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	s := &Server{
		ln:      ln,
		logf:    logf,
		conns:   map[net.Conn]struct{}{},
		closeCh: make(chan struct{}),
	}
	s.httpLn = newChanListener(ln.Addr())
	s.tr = &http.Transport{
		Proxy:                 nil,
		DialContext:           s.dial,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: time.Second,
		ResponseHeaderTimeout: 2 * time.Minute,
		DisableCompression:    true,
		ForceAttemptHTTP2:     false,
	}
	s.rp = s.reverseProxy()
	s.httpSrv = &http.Server{
		Handler:           http.HandlerFunc(s.serveHTTP),
		ReadHeaderTimeout: handshakeTimeout,
		IdleTimeout:       2 * time.Minute,
		ErrorLog:          nil,
		ConnState: func(_ net.Conn, st http.ConnState) {
			switch st {
			case http.StateNew:
				s.active.Add(1)
			case http.StateHijacked, http.StateClosed:
				s.active.Add(-1)
			}
		},
	}
	s.httpSrv.SetKeepAlivesEnabled(true)
	go s.httpSrv.Serve(s.httpLn)
	go s.acceptLoop()
	return s, nil
}

// Addr is the listening address.
func (s *Server) Addr() netip.AddrPort {
	ap, _ := netip.ParseAddrPort(s.ln.Addr().String())
	return ap
}

// SetBackend switches the backend used for new connections (nil = not
// connected). Connections made through the previous backend are closed.
func (s *Server) SetBackend(b Backend) {
	if b == nil {
		s.backend.Store(nil)
	} else {
		s.backend.Store(&backendBox{b: b})
	}
	s.tr.CloseIdleConnections()
	s.closeRelays()
}

func (s *Server) currentBackend() Backend {
	if box := s.backend.Load(); box != nil {
		return box.b
	}
	return nil
}

// ActiveConnections is the number of client connections being served.
func (s *Server) ActiveConnections() int64 { return s.active.Load() }

// TotalConnections counts all client connections since start.
func (s *Server) TotalConnections() uint64 { return s.total.Load() }

// Close stops the proxy and closes every connection.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	close(s.closeCh)
	s.mu.Unlock()
	err := s.ln.Close()
	s.httpSrv.Close()
	s.tr.CloseIdleConnections()
	s.closeRelays()
	return err
}

func (s *Server) closeRelays() {
	s.mu.Lock()
	for c := range s.conns {
		c.Close()
	}
	s.mu.Unlock()
}

func (s *Server) track(c net.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.conns[c] = struct{}{}
	return true
}

func (s *Server) untrack(c net.Conn) {
	s.mu.Lock()
	delete(s.conns, c)
	s.mu.Unlock()
}

func (s *Server) acceptLoop() {
	var delay time.Duration
	for {
		c, err := s.ln.Accept()
		if err != nil {
			select {
			case <-s.closeCh:
				return
			default:
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() || isTemporaryAccept(err) {
				if delay == 0 {
					delay = 5 * time.Millisecond
				} else if delay *= 2; delay > time.Second {
					delay = time.Second
				}
				time.Sleep(delay)
				continue
			}
			s.logf("proxy: accept failed: %v", err)
			return
		}
		delay = 0
		s.total.Add(1)
		go s.handle(c)
	}
}

func isTemporaryAccept(err error) bool {
	msg := err.Error()
	return strings.Contains(msg, "too many open files") || strings.Contains(msg, "resource temporarily unavailable") ||
		strings.Contains(msg, "WSAEMFILE") || strings.Contains(msg, "An operation on a socket could not be performed")
}

func (s *Server) handle(c net.Conn) {
	c.SetReadDeadline(time.Now().Add(handshakeTimeout))
	br := bufio.NewReaderSize(c, 4096)
	first, err := br.Peek(1)
	if err != nil {
		c.Close()
		return
	}
	switch first[0] {
	case 0x05:
		s.serveSOCKS5(c, br)
	case 0x04:
		s.serveSOCKS4(c, br)
	default:
		// Hand the connection to net/http, which deals with keep-alive,
		// chunked bodies, pipelining and so on.
		c.SetReadDeadline(time.Time{})
		if !s.httpLn.push(&bufferedConn{Conn: c, r: br}) {
			c.Close()
		}
	}
}

// dial is used by every protocol.
func (s *Server) dial(ctx context.Context, network, address string) (net.Conn, error) {
	b := s.currentBackend()
	if b == nil {
		return nil, ErrNotConnected
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	if isForbiddenHost(host) {
		return nil, fmt.Errorf("refusing to send %s through the VPN", host)
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, dialTimeout)
		defer cancel()
	}
	return b.DialContext(ctx, network, address)
}

// isForbiddenHost blocks loopback and unspecified destinations: sending
// them to the VPN server makes no sense and could loop back to the proxy.
func isForbiddenHost(host string) bool {
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return true
	}
	if a, err := netip.ParseAddr(host); err == nil {
		a = a.Unmap()
		return a.IsLoopback() || a.IsUnspecified()
	}
	return false
}

// relay copies data in both directions until both sides are finished.
func (s *Server) relay(client, upstream net.Conn) {
	if !s.track(client) {
		client.Close()
		upstream.Close()
		return
	}
	s.track(upstream)
	s.active.Add(1)
	defer func() {
		s.active.Add(-1)
		s.untrack(client)
		s.untrack(upstream)
		client.Close()
		upstream.Close()
	}()
	client.SetDeadline(time.Time{})
	upstream.SetDeadline(time.Time{})

	var idle atomic.Int64 // read idle timeout (ns) once one side is done
	done := make(chan error, 2)
	go func() { done <- copyHalf(upstream, client, &idle) }()
	go func() { done <- copyHalf(client, upstream, &idle) }()
	err := <-done
	if err != nil && !errors.Is(err, io.EOF) {
		// A real error: tear both sides down.
		client.Close()
		upstream.Close()
		<-done
		return
	}
	// Clean half-close: give the other direction time to finish.
	idle.Store(int64(90 * time.Second))
	client.SetReadDeadline(time.Now().Add(90 * time.Second))
	upstream.SetReadDeadline(time.Now().Add(90 * time.Second))
	<-done
}

var bufPool = sync.Pool{New: func() any { b := make([]byte, 32*1024); return &b }}

// copyHalf copies src to dst and then half-closes dst. It returns io.EOF
// when src finished normally.
func copyHalf(dst, src net.Conn, idle *atomic.Int64) error {
	bp := bufPool.Get().(*[]byte)
	defer bufPool.Put(bp)
	buf := *bp
	for {
		if t := idle.Load(); t > 0 {
			src.SetReadDeadline(time.Now().Add(time.Duration(t)))
		}
		n, err := src.Read(buf)
		if n > 0 {
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if cw, ok := dst.(interface{ CloseWrite() error }); ok {
					cw.CloseWrite()
				}
				return io.EOF
			}
			return err
		}
	}
}

// bufferedConn replays bytes already read into r.
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func (c *bufferedConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// chanListener feeds connections chosen by handle() to http.Server.
type chanListener struct {
	addr   net.Addr
	ch     chan net.Conn
	done   chan struct{}
	closed sync.Once
}

func newChanListener(addr net.Addr) *chanListener {
	return &chanListener{addr: addr, ch: make(chan net.Conn), done: make(chan struct{})}
}

func (l *chanListener) push(c net.Conn) bool {
	select {
	case l.ch <- c:
		return true
	case <-l.done:
		return false
	}
}

func (l *chanListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *chanListener) Close() error {
	l.closed.Do(func() { close(l.done) })
	return nil
}

func (l *chanListener) Addr() net.Addr { return l.addr }

// dialErrorKind classifies a dial error for SOCKS replies and log messages.
func dialErrorKind(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, ErrNotConnected) {
		return "not-connected"
	}
	var dnsErr *net.DNSError
	msg := strings.ToLower(err.Error())
	switch {
	case errors.As(err, &dnsErr), strings.Contains(msg, "no such host"), strings.Contains(msg, "no usable address"):
		return "dns"
	case strings.Contains(msg, "refused"):
		return "refused"
	case strings.Contains(msg, "timeout"), strings.Contains(msg, "timed out"), errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case strings.Contains(msg, "unreachable"), strings.Contains(msg, "no route"):
		return "unreachable"
	case strings.Contains(msg, "refusing to send"):
		return "forbidden"
	}
	return "other"
}

func joinHostPort(host string, port uint16) string {
	return net.JoinHostPort(host, strconv.Itoa(int(port)))
}
