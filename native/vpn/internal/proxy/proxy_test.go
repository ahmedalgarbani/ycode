package proxy_test

import (
	"bufio"
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	xproxy "golang.org/x/net/proxy"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/proxy"
	"github.com/ahmedalgarbani/ycode/native/vpn/internal/testwg"
	"github.com/ahmedalgarbani/ycode/native/vpn/internal/tunnel"
	"github.com/ahmedalgarbani/ycode/native/vpn/internal/wgconf"
)

func setup(t *testing.T) (*proxy.Server, *tunnel.Tunnel) {
	t.Helper()
	srv, err := testwg.Start(testwg.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	cfg, err := wgconf.Parse([]byte(srv.ClientConfig("TEST#1")))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tun, err := tunnel.Start(ctx, cfg, tunnel.Options{DefaultKeepalive: 25})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tun.Close() })
	p, err := proxy.Listen("127.0.0.1:0", t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { p.Close() })
	p.SetBackend(tun)
	return p, tun
}

func httpClient(p *proxy.Server) *http.Client {
	u, _ := url.Parse("http://" + p.Addr().String())
	return &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(u)}, Timeout: 15 * time.Second}
}

func get(t *testing.T, c *http.Client, u string) (int, string) {
	t.Helper()
	resp, err := c.Get(u)
	if err != nil {
		t.Fatalf("GET %s: %v", u, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestHTTPForward(t *testing.T) {
	p, _ := setup(t)
	c := httpClient(p)
	if code, body := get(t, c, "http://test.example/"); code != 200 || body != testwg.Greeting {
		t.Fatalf("%d %q", code, body)
	}
	// Query strings with semicolons must be forwarded untouched.
	if code, _ := get(t, c, "http://test.example/?a=1;b=2"); code != 200 {
		t.Fatalf("code %d", code)
	}
	resp, err := c.Get("http://test.example/big")
	if err != nil {
		t.Fatal(err)
	}
	n, _ := io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if n != 4<<20 {
		t.Fatalf("big: %d bytes", n)
	}
	resp, err = c.Post("http://test.example/echo", "text/plain", strings.NewReader("posted"))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(b) != "posted" {
		t.Fatalf("echo %q", b)
	}
	if code, _ := get(t, c, "http://nonexistent.invalid/"); code != http.StatusBadGateway {
		t.Fatalf("expected 502 for unknown host, got %d", code)
	}
}

func TestHTTPConnect(t *testing.T) {
	p, _ := setup(t)
	c, err := net.Dial("tcp", p.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	// CONNECT followed immediately by data, before the 200 arrives.
	io.WriteString(c, "CONNECT test.example:7 HTTP/1.1\r\nHost: test.example:7\r\n\r\nearly\n")
	br := bufio.NewReader(c)
	status, err := br.ReadString('\n')
	if err != nil || !strings.HasPrefix(status, "HTTP/1.1 200") {
		t.Fatalf("status %q %v", status, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	if line, _ := br.ReadString('\n'); line != "early\n" {
		t.Fatalf("got %q", line)
	}
	io.WriteString(c, "later\n")
	if line, _ := br.ReadString('\n'); line != "later\n" {
		t.Fatalf("got %q", line)
	}

	// Loopback destinations are refused.
	c2, err := net.Dial("tcp", p.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c2.Close()
	c2.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(c2, "CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: 127.0.0.1:22\r\n\r\n")
	status, _ = bufio.NewReader(c2).ReadString('\n')
	if !strings.Contains(status, "403") {
		t.Fatalf("status %q", status)
	}
}

func TestSOCKS5Connect(t *testing.T) {
	p, _ := setup(t)
	for _, auth := range []*xproxy.Auth{nil, {User: "u", Password: "p"}} {
		d, err := xproxy.SOCKS5("tcp", p.Addr().String(), auth, xproxy.Direct)
		if err != nil {
			t.Fatal(err)
		}
		c := &http.Client{Transport: &http.Transport{Dial: d.Dial}, Timeout: 15 * time.Second}
		// The name is resolved by the proxy, through the tunnel's DNS.
		if code, body := get(t, c, "http://www.test.example/"); code != 200 || body != testwg.Greeting {
			t.Fatalf("%d %q", code, body)
		}
		if _, err := d.Dial("tcp", "nonexistent.invalid:80"); err == nil {
			t.Fatal("expected failure")
		}
	}
}

func TestSOCKS4a(t *testing.T) {
	p, _ := setup(t)
	c, err := net.Dial("tcp", p.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	req := []byte{0x04, 0x01, 0x00, 0x07, 0, 0, 0, 1}
	req = append(req, "user\x00test.example\x00"...)
	c.Write(req)
	var rep [8]byte
	if _, err := io.ReadFull(c, rep[:]); err != nil || rep[1] != 90 {
		t.Fatalf("rep %v %v", rep, err)
	}
	io.WriteString(c, "hi\n")
	line, _ := bufio.NewReader(c).ReadString('\n')
	if line != "hi\n" {
		t.Fatalf("got %q", line)
	}
}

func TestSOCKS5UDP(t *testing.T) {
	p, _ := setup(t)
	c, err := net.Dial("tcp", p.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	c.Write([]byte{5, 1, 0})
	var m [2]byte
	io.ReadFull(c, m[:])
	c.Write([]byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0})
	var rep [10]byte
	if _, err := io.ReadFull(c, rep[:]); err != nil || rep[1] != 0 || rep[3] != 1 {
		t.Fatalf("rep %v %v", rep, err)
	}
	relay := &net.UDPAddr{IP: net.IP(rep[4:8]), Port: int(binary.BigEndian.Uint16(rep[8:10]))}
	uc, err := net.DialUDP("udp", nil, relay)
	if err != nil {
		t.Fatal(err)
	}
	defer uc.Close()
	uc.SetDeadline(time.Now().Add(10 * time.Second))
	name := "test.example"
	pkt := append([]byte{0, 0, 0, 3, byte(len(name))}, name...)
	pkt = append(pkt, 0, 7)
	pkt = append(pkt, "udp-hello"...)
	var buf [1500]byte
	for i := 0; i < 3; i++ { // the first datagram may race the tunnel socket setup
		uc.Write(pkt)
		uc.SetReadDeadline(time.Now().Add(2 * time.Second))
		n, err := uc.Read(buf[:])
		if err != nil {
			continue
		}
		got := buf[:n]
		if len(got) < 10 || got[3] != 1 || string(got[10:]) != "udp-hello" {
			t.Fatalf("reply %v", got)
		}
		if net.IP(got[4:8]).String() != testwg.WebAddr.String() || binary.BigEndian.Uint16(got[8:10]) != 7 {
			t.Fatalf("reply from %v", got[:10])
		}
		return
	}
	t.Fatal("no UDP reply")
}

func TestNotConnected(t *testing.T) {
	p, _ := setup(t)
	p.SetBackend(nil)
	c := httpClient(p)
	if code, body := get(t, c, "http://test.example/"); code != http.StatusServiceUnavailable || !strings.Contains(body, "not connected") {
		t.Fatalf("%d %q", code, body)
	}
	d, _ := xproxy.SOCKS5("tcp", p.Addr().String(), nil, xproxy.Direct)
	if _, err := d.Dial("tcp", "test.example:80"); err == nil {
		t.Fatal("expected failure")
	}
}

func TestLocalPages(t *testing.T) {
	p, _ := setup(t)
	resp, err := http.Get("http://" + p.Addr().String() + "/proxy.pac")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(b), "PROXY "+p.Addr().String()) {
		t.Fatalf("pac %q", b)
	}
	resp, err = http.Get("http://" + p.Addr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("code %d", resp.StatusCode)
	}
}

func TestSwitchBackendClosesRelays(t *testing.T) {
	p, tun := setup(t)
	c, err := net.Dial("tcp", p.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(c, "CONNECT test.example:7 HTTP/1.1\r\nHost: x\r\n\r\n")
	br := bufio.NewReader(c)
	br.ReadString('\n')
	br.ReadString('\n')
	deadline := time.Now().Add(5 * time.Second)
	for p.ActiveConnections() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if p.ActiveConnections() == 0 {
		t.Fatal("expected an active connection")
	}
	p.SetBackend(tun) // switching (even to the same tunnel) drops old relays
	if _, err := br.ReadByte(); err == nil {
		t.Fatal("expected the relay to be closed")
	}
}
