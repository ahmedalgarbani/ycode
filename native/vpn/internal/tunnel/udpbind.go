package tunnel

import (
	"errors"
	"net"
	"net/netip"
	"sync"

	"golang.zx2c4.com/wireguard/conn"
)

// udpBind is a minimal conn.Bind on top of the standard library.
//
// wireguard-go's own binds refuse to start when an IPv6 socket cannot be
// created (for example WSAEAFNOSUPPORT on Windows systems without IPv6).
// This one opens an IPv4 socket and, when possible, an IPv6 one, and works
// with whatever is available. It is used as a fallback.
type udpBind struct {
	mu     sync.Mutex
	v4, v6 *net.UDPConn
}

func newUDPBind() conn.Bind { return &udpBind{} }

type udpEndpoint netip.AddrPort

func (e udpEndpoint) ClearSrc()           {}
func (e udpEndpoint) SrcToString() string { return "" }
func (e udpEndpoint) DstToString() string { return netip.AddrPort(e).String() }
func (e udpEndpoint) DstToBytes() []byte {
	b, _ := netip.AddrPort(e).MarshalBinary()
	return b
}
func (e udpEndpoint) DstIP() netip.Addr { return netip.AddrPort(e).Addr() }
func (e udpEndpoint) SrcIP() netip.Addr { return netip.Addr{} }

var errNoSocketForFamily = errors.New("no UDP socket for this address family")

func (b *udpBind) Open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.v4 != nil || b.v6 != nil {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	var fns []conn.ReceiveFunc
	v4, err4 := net.ListenUDP("udp4", &net.UDPAddr{Port: int(port)})
	if err4 == nil {
		port = uint16(v4.LocalAddr().(*net.UDPAddr).Port)
		tuneSocket(v4)
		b.v4 = v4
		fns = append(fns, receiveFunc(v4))
	}
	v6, err6 := net.ListenUDP("udp6", &net.UDPAddr{Port: int(port)})
	if err6 != nil && port != 0 && err4 == nil {
		v6, err6 = net.ListenUDP("udp6", &net.UDPAddr{})
	}
	if err6 == nil {
		if err4 != nil {
			port = uint16(v6.LocalAddr().(*net.UDPAddr).Port)
		}
		tuneSocket(v6)
		b.v6 = v6
		fns = append(fns, receiveFunc(v6))
	}
	if len(fns) == 0 {
		return nil, 0, err4
	}
	return fns, port, nil
}

func tuneSocket(c *net.UDPConn) {
	c.SetReadBuffer(4 << 20)
	c.SetWriteBuffer(4 << 20)
}

func receiveFunc(c *net.UDPConn) conn.ReceiveFunc {
	return func(packets [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		n, ap, err := c.ReadFromUDPAddrPort(packets[0])
		if err != nil {
			return 0, err
		}
		sizes[0] = n
		eps[0] = udpEndpoint(netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port()))
		return 1, nil
	}
}

func (b *udpBind) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	var err error
	if b.v4 != nil {
		err = b.v4.Close()
		b.v4 = nil
	}
	if b.v6 != nil {
		if e := b.v6.Close(); err == nil {
			err = e
		}
		b.v6 = nil
	}
	return err
}

func (b *udpBind) SetMark(uint32) error { return nil }

func (b *udpBind) Send(bufs [][]byte, ep conn.Endpoint) error {
	e, ok := ep.(udpEndpoint)
	if !ok {
		return conn.ErrWrongEndpointType
	}
	ap := netip.AddrPort(e)
	b.mu.Lock()
	c := b.v4
	if ap.Addr().Is6() {
		c = b.v6
	}
	b.mu.Unlock()
	if c == nil {
		return errNoSocketForFamily
	}
	for _, buf := range bufs {
		if _, err := c.WriteToUDPAddrPort(buf, ap); err != nil {
			return err
		}
	}
	return nil
}

func (b *udpBind) ParseEndpoint(s string) (conn.Endpoint, error) {
	ap, err := netip.ParseAddrPort(s)
	if err != nil {
		return nil, err
	}
	return udpEndpoint(netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port())), nil
}

func (b *udpBind) BatchSize() int { return 1 }
