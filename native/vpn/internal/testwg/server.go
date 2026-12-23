// Package testwg runs a tiny WireGuard *server* in user space, used by the
// tests and by `go run ./tools/testserver` to try the app without a real VPN
// account. Inside the tunnel it offers:
//
//	10.2.0.1:53   DNS: "test.example" and "*.test.example" -> 10.2.0.50
//	10.2.0.50:80  HTTP: "/" greeting, "/ip" caller address, "/big" 4 MiB, "/echo"
//	10.2.0.50:7   TCP and UDP echo
package testwg

import (
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/crypto/curve25519"
	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/wgconf"
)

// Addresses used inside the test tunnel.
var (
	ServerAddr = netip.MustParseAddr("10.2.0.1")
	ClientAddr = netip.MustParseAddr("10.2.0.2")
	WebAddr    = netip.MustParseAddr("10.2.0.50")
)

// Greeting is returned by GET http://test.example/.
const Greeting = "hello from inside the tunnel"

// Server is a running test server.
type Server struct {
	Port          int
	ServerPublic  wgconf.Key
	ClientPrivate wgconf.Key
	Host          string // address clients use to reach Port, default 127.0.0.1

	dev   *device.Device
	tnet  *netstack.Net
	close []io.Closer
	once  sync.Once
}

// Options for Start.
type Options struct {
	ListenPort int    // 0 = random
	Host       string // advertised host in ClientConfig
	Verbose    bool
}

// GenerateKeyPair returns a new Curve25519 key pair.
func GenerateKeyPair() (priv, pub wgconf.Key, err error) {
	if _, err = rand.Read(priv[:]); err != nil {
		return
	}
	priv[0] &= 248
	priv[31] = (priv[31] & 127) | 64
	out, err := curve25519.X25519(priv[:], curve25519.Basepoint)
	if err != nil {
		return
	}
	copy(pub[:], out)
	return
}

// Start launches the server.
func Start(opts Options) (*Server, error) {
	srvPriv, srvPub, err := GenerateKeyPair()
	if err != nil {
		return nil, err
	}
	cliPriv, cliPub, err := GenerateKeyPair()
	if err != nil {
		return nil, err
	}
	tunDev, tnet, err := netstack.CreateNetTUN([]netip.Addr{ServerAddr, WebAddr}, nil, 1420)
	if err != nil {
		return nil, err
	}
	if opts.ListenPort == 0 {
		// wireguard-go reports port 0 when IPv6 is unavailable, so pick one.
		c, err := net.ListenUDP("udp4", &net.UDPAddr{})
		if err != nil {
			return nil, err
		}
		opts.ListenPort = c.LocalAddr().(*net.UDPAddr).Port
		c.Close()
	}
	level := device.LogLevelSilent
	if opts.Verbose {
		level = device.LogLevelVerbose
	}
	dev := device.NewDevice(tunDev, conn.NewStdNetBind(), device.NewLogger(level, "test-server: "))
	uapi := fmt.Sprintf("private_key=%s\nlisten_port=%d\npublic_key=%s\nallowed_ip=%s/32\n",
		srvPriv.Hex(), opts.ListenPort, cliPub.Hex(), ClientAddr)
	if err := dev.IpcSet(uapi); err != nil {
		dev.Close()
		return nil, err
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return nil, err
	}
	port := opts.ListenPort
	s := &Server{Port: port, ServerPublic: srvPub, ClientPrivate: cliPriv, Host: opts.Host, dev: dev, tnet: tnet}
	if s.Host == "" {
		s.Host = "127.0.0.1"
	}
	if err := s.startServices(); err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

// ClientConfig returns a wg-quick configuration for the client side.
func (s *Server) ClientConfig(name string) string {
	return fmt.Sprintf(`[Interface]
# Key for test
PrivateKey = %s
Address = %s/32
DNS = %s

[Peer]
# %s
PublicKey = %s
AllowedIPs = 0.0.0.0/0
Endpoint = %s
`, s.ClientPrivate.Base64(), ClientAddr, ServerAddr, name, s.ServerPublic.Base64(),
		net.JoinHostPort(s.Host, strconv.Itoa(s.Port)))
}

// Close stops the server.
func (s *Server) Close() {
	s.once.Do(func() {
		for _, c := range s.close {
			c.Close()
		}
		s.dev.Close()
	})
}

func (s *Server) startServices() error {
	// DNS
	dnsConn, err := s.tnet.ListenUDPAddrPort(netip.AddrPortFrom(ServerAddr, 53))
	if err != nil {
		return err
	}
	s.close = append(s.close, dnsConn)
	go serveDNS(dnsConn)

	// HTTP
	httpLn, err := s.tnet.ListenTCPAddrPort(netip.AddrPortFrom(WebAddr, 80))
	if err != nil {
		return err
	}
	s.close = append(s.close, httpLn)
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		io.WriteString(w, Greeting)
	})
	mux.HandleFunc("/ip", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, r.RemoteAddr)
	})
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		io.Copy(w, r.Body)
	})
	mux.HandleFunc("/big", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(4<<20))
		buf := make([]byte, 32<<10)
		for i := range buf {
			buf[i] = byte(i)
		}
		for i := 0; i < (4<<20)/len(buf); i++ {
			if _, err := w.Write(buf); err != nil {
				return
			}
		}
	})
	go http.Serve(httpLn, mux)

	// TCP echo
	echoLn, err := s.tnet.ListenTCPAddrPort(netip.AddrPortFrom(WebAddr, 7))
	if err != nil {
		return err
	}
	s.close = append(s.close, echoLn)
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				io.Copy(c, c)
			}()
		}
	}()

	// UDP echo
	udpEcho, err := s.tnet.ListenUDPAddrPort(netip.AddrPortFrom(WebAddr, 7))
	if err != nil {
		return err
	}
	s.close = append(s.close, udpEcho)
	go func() {
		buf := make([]byte, 65535)
		for {
			n, addr, err := udpEcho.ReadFrom(buf)
			if err != nil {
				return
			}
			udpEcho.WriteTo(buf[:n], addr)
		}
	}()
	return nil
}

func serveDNS(c net.PacketConn) {
	buf := make([]byte, 1500)
	for {
		n, addr, err := c.ReadFrom(buf)
		if err != nil {
			return
		}
		if resp := answerDNS(buf[:n]); resp != nil {
			c.WriteTo(resp, addr)
		}
	}
}

func answerDNS(req []byte) []byte {
	var p dnsmessage.Parser
	h, err := p.Start(req)
	if err != nil {
		return nil
	}
	q, err := p.Question()
	if err != nil {
		return nil
	}
	name := strings.ToLower(q.Name.String())
	known := name == "test.example." || strings.HasSuffix(name, ".test.example.")
	rh := dnsmessage.Header{ID: h.ID, Response: true, Authoritative: true, RecursionDesired: h.RecursionDesired, RecursionAvailable: true}
	if !known {
		rh.RCode = dnsmessage.RCodeNameError
	}
	b := dnsmessage.NewBuilder(nil, rh)
	b.EnableCompression()
	b.StartQuestions()
	b.Question(q)
	b.StartAnswers()
	if known && q.Type == dnsmessage.TypeA {
		b.AResource(dnsmessage.ResourceHeader{Name: q.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
			dnsmessage.AResource{A: WebAddr.As4()})
	}
	out, err := b.Finish()
	if err != nil {
		return nil
	}
	return out
}
