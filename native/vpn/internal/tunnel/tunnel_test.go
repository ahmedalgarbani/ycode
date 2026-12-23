package tunnel_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/testwg"
	"github.com/ahmedalgarbani/ycode/native/vpn/internal/tunnel"
	"github.com/ahmedalgarbani/ycode/native/vpn/internal/wgconf"
)

func startServer(t *testing.T) *testwg.Server {
	t.Helper()
	srv, err := testwg.Start(testwg.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	return srv
}

func parse(t *testing.T, text string) *wgconf.Config {
	t.Helper()
	cfg, err := wgconf.Parse([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func freeUDPPort(t *testing.T) uint16 {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	return uint16(c.LocalAddr().(*net.UDPAddr).Port)
}

func TestTunnelEndToEnd(t *testing.T) {
	srv := startServer(t)
	cfg := parse(t, srv.ClientConfig("NL-FREE#1"))

	dead := freeUDPPort(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var logs []string
	tun, err := tunnel.Start(ctx, cfg, tunnel.Options{
		DefaultKeepalive: 25,
		Ports:            []uint16{dead, uint16(srv.Port)}, // first port is "blocked"
		FirstTimeout:     1500 * time.Millisecond,
		NextTimeout:      5 * time.Second,
		Logf:             func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) },
	})
	if err != nil {
		t.Fatalf("start: %v\n%s", err, strings.Join(logs, "\n"))
	}
	defer tun.Close()
	if int(tun.Endpoint().Port()) != srv.Port {
		t.Fatalf("expected fallback to port %d, using %s", srv.Port, tun.Endpoint())
	}

	// HTTP through the tunnel, resolving the name with the tunnel's DNS.
	client := &http.Client{Transport: &http.Transport{DialContext: tun.DialContext}, Timeout: 10 * time.Second}
	resp, err := client.Get("http://test.example/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != testwg.Greeting {
		t.Fatalf("body = %q", body)
	}

	resp, err = client.Get("http://www.test.example/ip")
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.HasPrefix(string(body), testwg.ClientAddr.String()+":") {
		t.Fatalf("server saw %q", body)
	}

	resp, err = client.Get("http://test.example/big")
	if err != nil {
		t.Fatal(err)
	}
	n, err := io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if err != nil || n != 4<<20 {
		t.Fatalf("big: n=%d err=%v", n, err)
	}

	// Unknown names fail cleanly.
	if _, err := tun.DialContext(ctx, "tcp", "nope.invalid:80"); err == nil {
		t.Fatal("expected DNS failure")
	}

	// UDP through the tunnel.
	uc, err := tun.DialContext(ctx, "udp", "test.example:7")
	if err != nil {
		t.Fatal(err)
	}
	uc.SetDeadline(time.Now().Add(5 * time.Second))
	uc.Write([]byte("ping"))
	buf := make([]byte, 16)
	m, err := uc.Read(buf)
	uc.Close()
	if err != nil || string(buf[:m]) != "ping" {
		t.Fatalf("udp echo: %q %v", buf[:m], err)
	}

	// TCP echo with a raw connection.
	tc, err := tun.DialContext(ctx, "tcp4", "10.2.0.50:7")
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(tc, "line\n")
	line, err := bufio.NewReader(tc).ReadString('\n')
	tc.Close()
	if err != nil || line != "line\n" {
		t.Fatalf("tcp echo: %q %v", line, err)
	}

	st, err := tun.Stats()
	if err != nil {
		t.Fatal(err)
	}
	if st.LastHandshake.IsZero() || st.RxBytes < 4<<20 || st.TxBytes == 0 {
		t.Fatalf("stats = %+v", st)
	}

	tun.Close()
	if _, err := tun.DialContext(ctx, "tcp", "10.2.0.50:80"); err == nil {
		t.Fatal("dial after close should fail")
	}
}

func TestTunnelNoAnswer(t *testing.T) {
	srv := startServer(t)
	cfg := parse(t, srv.ClientConfig("X"))
	// Wrong server key: the server silently drops the handshake.
	_, other, _ := testwg.GenerateKeyPair()
	cfg.Peers[0].PublicKey = other
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	start := time.Now()
	_, err := tunnel.Start(ctx, cfg, tunnel.Options{FirstTimeout: time.Second, DefaultKeepalive: 25})
	if !errors.Is(err, tunnel.ErrNoHandshake) {
		t.Fatalf("err = %v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("took too long: %s", time.Since(start))
	}
}

func TestTunnelCancel(t *testing.T) {
	srv := startServer(t)
	cfg := parse(t, srv.ClientConfig("X"))
	_, other, _ := testwg.GenerateKeyPair()
	cfg.Peers[0].PublicKey = other
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(300 * time.Millisecond); cancel() }()
	_, err := tunnel.Start(ctx, cfg, tunnel.Options{FirstTimeout: 10 * time.Second, DefaultKeepalive: 25})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
}

// failingBind simulates wireguard-go's bind refusing to open (as it does on
// Windows without IPv6); the tunnel must fall back to the plain bind.
type failingBind struct{ conn.Bind }

func (failingBind) Open(uint16) ([]conn.ReceiveFunc, uint16, error) {
	return nil, 0, errors.New("socket: winapi error #10047")
}

func TestTunnelBindFallback(t *testing.T) {
	srv := startServer(t)
	cfg := parse(t, srv.ClientConfig("X#1"))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tun, err := tunnel.Start(ctx, cfg, tunnel.Options{
		DefaultKeepalive: 25,
		NewBind:          func() conn.Bind { return failingBind{conn.NewStdNetBind()} },
		FallbackBind:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer tun.Close()
	client := &http.Client{Transport: &http.Transport{DialContext: tun.DialContext}, Timeout: 10 * time.Second}
	resp, err := client.Get("http://test.example/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != testwg.Greeting {
		t.Fatalf("body %q", body)
	}
}
