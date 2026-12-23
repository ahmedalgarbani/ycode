package proxy

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

const (
	socks5Version = 0x05

	authNone     = 0x00
	authUserPass = 0x02
	authNoAccept = 0xff

	cmdConnect      = 0x01
	cmdBind         = 0x02
	cmdUDPAssociate = 0x03

	atypIPv4   = 0x01
	atypDomain = 0x03
	atypIPv6   = 0x04

	repSuccess             = 0x00
	repGeneralFailure      = 0x01
	repNotAllowed          = 0x02
	repNetworkUnreachable  = 0x03
	repHostUnreachable     = 0x04
	repConnectionRefused   = 0x05
	repTTLExpired          = 0x06
	repCommandNotSupported = 0x07
	repAddrNotSupported    = 0x08
)

func (s *Server) serveSOCKS5(c net.Conn, br *bufio.Reader) {
	keep := false
	defer func() {
		if !keep {
			c.Close()
		}
	}()
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil || hdr[0] != socks5Version {
		return
	}
	methods := make([]byte, hdr[1])
	if _, err := io.ReadFull(br, methods); err != nil {
		return
	}
	method := byte(authNoAccept)
	for _, m := range methods {
		if m == authNone {
			method = authNone
			break
		}
		if m == authUserPass {
			method = authUserPass
		}
	}
	if _, err := c.Write([]byte{socks5Version, method}); err != nil || method == authNoAccept {
		return
	}
	if method == authUserPass {
		// RFC 1929. The proxy only listens on loopback, so any credentials
		// are accepted; some programs insist on sending them.
		var ver [2]byte
		if _, err := io.ReadFull(br, ver[:]); err != nil || ver[0] != 0x01 {
			return
		}
		if _, err := br.Discard(int(ver[1])); err != nil {
			return
		}
		plen, err := br.ReadByte()
		if err != nil {
			return
		}
		if _, err := br.Discard(int(plen)); err != nil {
			return
		}
		if _, err := c.Write([]byte{0x01, 0x00}); err != nil {
			return
		}
	}

	var req [4]byte
	if _, err := io.ReadFull(br, req[:]); err != nil || req[0] != socks5Version {
		return
	}
	host, port, err := readSOCKSAddr(br, req[3])
	if err != nil {
		writeSOCKS5Reply(c, repAddrNotSupported, netip.AddrPort{})
		return
	}
	switch req[1] {
	case cmdConnect:
		ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
		up, err := s.dial(ctx, "tcp", joinHostPort(host, port))
		cancel()
		if err != nil {
			s.logf("proxy: SOCKS5 %s: %v", joinHostPort(host, port), err)
			writeSOCKS5Reply(c, socksReplyFor(err), netip.AddrPort{})
			return
		}
		bind, _ := netip.ParseAddrPort(up.LocalAddr().String())
		if err := writeSOCKS5Reply(c, repSuccess, bind); err != nil {
			up.Close()
			return
		}
		keep = true
		s.relay(&bufferedConn{Conn: c, r: br}, up)
	case cmdUDPAssociate:
		keep = true
		s.serveUDPAssociate(c, br, host, port)
	case cmdBind:
		writeSOCKS5Reply(c, repCommandNotSupported, netip.AddrPort{})
	default:
		writeSOCKS5Reply(c, repCommandNotSupported, netip.AddrPort{})
	}
}

func readSOCKSAddr(r io.Reader, atyp byte) (string, uint16, error) {
	var host string
	switch atyp {
	case atypIPv4:
		var b [4]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return "", 0, err
		}
		host = netip.AddrFrom4(b).String()
	case atypIPv6:
		var b [16]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return "", 0, err
		}
		host = netip.AddrFrom16(b).Unmap().String()
	case atypDomain:
		var l [1]byte
		if _, err := io.ReadFull(r, l[:]); err != nil {
			return "", 0, err
		}
		b := make([]byte, l[0])
		if _, err := io.ReadFull(r, b); err != nil {
			return "", 0, err
		}
		host = string(b)
		if host == "" {
			return "", 0, errors.New("empty domain")
		}
	default:
		return "", 0, errors.New("unsupported address type")
	}
	var p [2]byte
	if _, err := io.ReadFull(r, p[:]); err != nil {
		return "", 0, err
	}
	return host, binary.BigEndian.Uint16(p[:]), nil
}

func appendSOCKSAddr(b []byte, ap netip.AddrPort) []byte {
	a := ap.Addr().Unmap()
	if a.Is6() {
		b = append(b, atypIPv6)
		ip := a.As16()
		b = append(b, ip[:]...)
	} else {
		b = append(b, atypIPv4)
		ip := [4]byte{}
		if a.Is4() {
			ip = a.As4()
		}
		b = append(b, ip[:]...)
	}
	return binary.BigEndian.AppendUint16(b, ap.Port())
}

func writeSOCKS5Reply(c net.Conn, rep byte, bind netip.AddrPort) error {
	b := appendSOCKSAddr([]byte{socks5Version, rep, 0x00}, bind)
	_, err := c.Write(b)
	return err
}

func socksReplyFor(err error) byte {
	switch dialErrorKind(err) {
	case "dns", "unreachable":
		return repHostUnreachable
	case "refused":
		return repConnectionRefused
	case "timeout":
		return repTTLExpired
	case "forbidden":
		return repNotAllowed
	case "not-connected":
		return repNetworkUnreachable
	}
	return repGeneralFailure
}

// serveSOCKS4 handles SOCKS4 and SOCKS4a CONNECT requests.
func (s *Server) serveSOCKS4(c net.Conn, br *bufio.Reader) {
	keep := false
	defer func() {
		if !keep {
			c.Close()
		}
	}()
	var hdr [8]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil || hdr[0] != 0x04 {
		return
	}
	readString := func() (string, bool) {
		b, err := br.ReadSlice(0)
		if err != nil || len(b) > 256 {
			return "", false
		}
		return string(b[:len(b)-1]), true
	}
	if _, ok := readString(); !ok { // user id
		return
	}
	port := binary.BigEndian.Uint16(hdr[2:4])
	ip := netip.AddrFrom4([4]byte(hdr[4:8]))
	host := ip.String()
	if hdr[4] == 0 && hdr[5] == 0 && hdr[6] == 0 && hdr[7] != 0 { // SOCKS4a
		name, ok := readString()
		if !ok || name == "" {
			return
		}
		host = name
	}
	reply := func(code byte) error {
		_, err := c.Write([]byte{0x00, code, hdr[2], hdr[3], hdr[4], hdr[5], hdr[6], hdr[7]})
		return err
	}
	if hdr[1] != cmdConnect {
		reply(91)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
	up, err := s.dial(ctx, "tcp4", joinHostPort(host, port))
	if err != nil && host != ip.String() {
		up, err = s.dial(ctx, "tcp", joinHostPort(host, port))
	}
	cancel()
	if err != nil {
		s.logf("proxy: SOCKS4 %s: %v", joinHostPort(host, port), err)
		reply(91)
		return
	}
	if err := reply(90); err != nil {
		up.Close()
		return
	}
	keep = true
	s.relay(&bufferedConn{Conn: c, r: br}, up)
}

// serveUDPAssociate implements SOCKS5 UDP ASSOCIATE: datagrams sent by the
// client to a local relay socket are forwarded through the tunnel.
func (s *Server) serveUDPAssociate(c net.Conn, br *bufio.Reader, reqHost string, reqPort uint16) {
	defer c.Close()
	b := s.currentBackend()
	if b == nil {
		writeSOCKS5Reply(c, repNetworkUnreachable, netip.AddrPort{})
		return
	}
	local, _ := netip.ParseAddrPort(c.LocalAddr().String())
	remote, _ := netip.ParseAddrPort(c.RemoteAddr().String())
	relay, err := net.ListenUDP("udp", net.UDPAddrFromAddrPort(netip.AddrPortFrom(local.Addr(), 0)))
	if err != nil {
		writeSOCKS5Reply(c, repGeneralFailure, netip.AddrPort{})
		return
	}
	defer relay.Close()
	relayAddr, _ := netip.ParseAddrPort(relay.LocalAddr().String())
	if err := writeSOCKS5Reply(c, repSuccess, relayAddr); err != nil {
		return
	}
	if !s.track(c) {
		return
	}
	defer s.untrack(c)
	s.active.Add(1)
	defer s.active.Add(-1)

	a := &udpAssoc{
		s:        s,
		backend:  b,
		relay:    relay,
		clientIP: remote.Addr().Unmap(),
		done:     make(chan struct{}),
	}
	if reqPort != 0 {
		if ip, err := netip.ParseAddr(reqHost); err == nil && !ip.IsUnspecified() {
			a.expect = netip.AddrPortFrom(ip.Unmap(), reqPort)
		}
	}
	go a.fromClient()

	// The association lives as long as the TCP control connection.
	c.SetReadDeadline(time.Time{})
	io.Copy(io.Discard, br)
	a.close()
}

type udpAssoc struct {
	s        *Server
	backend  Backend
	relay    *net.UDPConn
	clientIP netip.Addr
	expect   netip.AddrPort // optional, from the request
	client   atomic.Pointer[netip.AddrPort]

	mu       sync.Mutex
	pc4, pc6 net.PacketConn
	done     chan struct{}
	once     sync.Once
}

func (a *udpAssoc) close() {
	a.once.Do(func() {
		close(a.done)
		a.relay.Close()
		a.mu.Lock()
		if a.pc4 != nil {
			a.pc4.Close()
		}
		if a.pc6 != nil {
			a.pc6.Close()
		}
		a.mu.Unlock()
	})
}

const udpHeaderRoom = 3 + 1 + 16 + 2 // RSV FRAG ATYP IPv6 PORT

func (a *udpAssoc) fromClient() {
	defer a.close()
	buf := make([]byte, 65535)
	for {
		n, src, err := a.relay.ReadFromUDPAddrPort(buf)
		if err != nil {
			return
		}
		src = netip.AddrPortFrom(src.Addr().Unmap(), src.Port())
		if src.Addr() != a.clientIP {
			continue // only the client that opened the association may use it
		}
		if a.expect.IsValid() && src != a.expect {
			continue
		}
		a.client.Store(&src)
		pkt := buf[:n]
		if len(pkt) < 4 || pkt[0] != 0 || pkt[1] != 0 || pkt[2] != 0 {
			continue // reserved bytes must be zero; fragments are not supported
		}
		r := &sliceReader{b: pkt[3:]}
		host, port, err := readSOCKSAddrFromSlice(r)
		if err != nil {
			continue
		}
		payload := r.b
		dst, ok := a.resolve(host)
		if !ok {
			continue
		}
		pc, err := a.socket(dst.Is6())
		if err != nil || pc == nil {
			continue
		}
		pc.WriteTo(payload, net.UDPAddrFromAddrPort(netip.AddrPortFrom(dst, port)))
	}
}

func (a *udpAssoc) resolve(host string) (netip.Addr, bool) {
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		if ip.IsLoopback() || ip.IsUnspecified() {
			return netip.Addr{}, false
		}
		return ip, true
	}
	if isForbiddenHost(host) {
		return netip.Addr{}, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	addrs, err := a.backend.LookupHost(ctx, host)
	if err != nil || len(addrs) == 0 {
		return netip.Addr{}, false
	}
	for _, ip := range addrs {
		if ip.Is4() {
			return ip, true
		}
	}
	return addrs[0], true
}

func (a *udpAssoc) socket(v6 bool) (net.PacketConn, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	select {
	case <-a.done:
		return nil, net.ErrClosed
	default:
	}
	pp := &a.pc4
	if v6 {
		pp = &a.pc6
	}
	if *pp != nil {
		return *pp, nil
	}
	pc, err := a.backend.ListenUDP(v6)
	if err != nil || pc == nil {
		return nil, err
	}
	*pp = pc
	go a.toClient(pc)
	return pc, nil
}

func (a *udpAssoc) toClient(pc net.PacketConn) {
	buf := make([]byte, udpHeaderRoom+65535)
	for {
		n, from, err := pc.ReadFrom(buf[udpHeaderRoom:])
		if err != nil {
			return
		}
		client := a.client.Load()
		if client == nil {
			continue
		}
		src, err := netip.ParseAddrPort(from.String())
		if err != nil {
			continue
		}
		hdr := appendSOCKSAddr([]byte{0, 0, 0}, src)
		start := udpHeaderRoom - len(hdr)
		copy(buf[start:], hdr)
		a.relay.WriteToUDPAddrPort(buf[start:udpHeaderRoom+n], *client)
	}
}

type sliceReader struct{ b []byte }

func (r *sliceReader) Read(p []byte) (int, error) {
	if len(r.b) == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.b)
	r.b = r.b[n:]
	return n, nil
}

func readSOCKSAddrFromSlice(r *sliceReader) (string, uint16, error) {
	if len(r.b) < 1 {
		return "", 0, io.ErrUnexpectedEOF
	}
	atyp := r.b[0]
	r.b = r.b[1:]
	return readSOCKSAddr(r, atyp)
}
