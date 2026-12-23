package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/testwg"
)

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func startClient(t *testing.T, dir string) *ready {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c := newClient(dir, t.Logf)
	c.patience = time.Second
	info, err := start(ctx, c)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func control(t *testing.T, info *ready, method, path, token string) (int, Status) {
	t.Helper()
	req, _ := http.NewRequest(method, info.Control+path, nil)
	req.Header.Set("X-Ycode-Token", token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var status Status
	_ = json.NewDecoder(resp.Body).Decode(&status)
	return resp.StatusCode, status
}

func waitFor(t *testing.T, info *ready, what string, ok func(Status) bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if _, status := control(t, info, "GET", "/status", info.Token); ok(status) {
			return
		}
	}
	t.Fatalf("not %s in time", what)
}

func get(info *ready, address string, timeout time.Duration) (string, error) {
	proxy, _ := url.Parse(info.Proxy)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy)}, Timeout: timeout}
	resp, err := client.Get(address)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	return string(body), err
}

func testServer(t *testing.T) *testwg.Server {
	t.Helper()
	server, err := testwg.Start(testwg.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Close)
	return server
}

func TestRequestsWaitForTheTunnelAndGoThroughIt(t *testing.T) {
	server := testServer(t)
	dir := t.TempDir()
	write(t, filepath.Join(dir, "configs", "a.conf"), server.ClientConfig("a"))
	info := startClient(t, dir) // nothing is chosen yet
	reply := make(chan string, 1)
	go func() {
		body, err := get(info, "http://test.example/", 20*time.Second)
		if err != nil {
			body = err.Error()
		}
		reply <- body
	}()
	waitFor(t, info, "asking for a choice", func(s Status) bool { return s.Error != "" })
	select {
	case body := <-reply:
		t.Fatalf("answered without a tunnel: %q", body)
	default:
	}
	write(t, filepath.Join(dir, "selected"), "a.conf")
	control(t, info, "POST", "/reconnect", info.Token)
	if body := <-reply; !strings.Contains(body, testwg.Greeting) {
		t.Fatalf("got %q", body)
	}
	waitFor(t, info, "connected", func(s Status) bool {
		return s.State == "connected" && s.Server == "a.conf" && s.Error == "" && s.RxBytes > 0
	})
}

func TestSwitchingToADeadServerStopsTraffic(t *testing.T) {
	alive, dead := testServer(t), testServer(t)
	dir := t.TempDir()
	write(t, filepath.Join(dir, "configs", "alive.conf"), alive.ClientConfig("alive"))
	write(t, filepath.Join(dir, "configs", "dead.conf"), dead.ClientConfig("dead"))
	dead.Close()
	write(t, filepath.Join(dir, "selected"), "alive.conf")
	info := startClient(t, dir)
	waitFor(t, info, "connected", func(s Status) bool { return s.State == "connected" })
	write(t, filepath.Join(dir, "selected"), "dead.conf")
	control(t, info, "POST", "/reconnect", info.Token)
	waitFor(t, info, "explaining", func(s Status) bool { return s.State == "connecting" && strings.Contains(s.Error, "did not answer") })
	if body, err := get(info, "http://test.example/", 3*time.Second); err == nil && strings.Contains(body, testwg.Greeting) {
		t.Fatal("traffic went on without a tunnel")
	}
	write(t, filepath.Join(dir, "selected"), "alive.conf")
	control(t, info, "POST", "/reconnect", info.Token)
	waitFor(t, info, "connected again", func(s Status) bool { return s.State == "connected" && s.Error == "" })
}

func TestControlNeedsTheToken(t *testing.T) {
	info := startClient(t, t.TempDir())
	if code, _ := control(t, info, "GET", "/status", "wrong"); code != http.StatusForbidden {
		t.Fatalf("got %d", code)
	}
}

func TestKeepsItsPort(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	first, err := start(ctx, newClient(dir, t.Logf))
	if err != nil {
		t.Fatal(err)
	}
	if other := startClient(t, dir); other.Proxy == first.Proxy {
		t.Fatal("two proxies on one port")
	}
	cancel()
	port := newClient(dir, t.Logf).saved.ProxyPort
	if port == 0 {
		t.Fatal("the port was not remembered")
	}
}
