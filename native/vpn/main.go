// Command ycode-vpn runs WireGuard inside this process and offers it to YCode
// as a proxy on this computer. It needs no driver and no administrator rights.
//
// It ends when its standard input closes, so it never outlives YCode.
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/proxy"
)

// ready is the first and only line on standard output.
type ready struct {
	Proxy   string `json:"proxy"`
	Control string `json:"control"`
	Token   string `json:"token"`
}

func main() {
	dir := flag.String("dir", "", "folder with the configurations")
	flag.Parse()
	logger := log.New(os.Stderr, "", log.LstdFlags)
	if *dir == "" {
		logger.Fatal("-dir is missing")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	info, err := start(ctx, newClient(*dir, logger.Printf))
	if err != nil {
		logger.Fatal(err)
	}
	line, _ := json.Marshal(info)
	fmt.Println(string(line))
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func start(ctx context.Context, c *client) (*ready, error) {
	px, err := listen(c)
	if err != nil {
		return nil, err
	}
	control, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		px.Close()
		return nil, err
	}
	secret := make([]byte, 24)
	if _, err := rand.Read(secret); err != nil {
		return nil, err
	}
	token := hex.EncodeToString(secret)
	px.SetBackend(c)
	// Setting it again closes the connections made through the old tunnel.
	c.onSwap = func() { px.SetBackend(c) }
	server := &http.Server{Handler: controlHandler(c, token)}
	go func() { _ = server.Serve(control) }()
	go c.run(ctx)
	go func() {
		<-ctx.Done()
		server.Close()
		px.Close()
	}()
	return &ready{Proxy: "http://" + px.Addr().String(), Control: "http://" + control.Addr().String(), Token: token}, nil
}

// listen takes the port of the last run if it is free: terminals that are
// still open know that one.
func listen(c *client) (*proxy.Server, error) {
	px, err := proxy.Listen(fmt.Sprintf("127.0.0.1:%d", c.saved.ProxyPort), nil)
	if err != nil && c.saved.ProxyPort != 0 {
		px, err = proxy.Listen("127.0.0.1:0", nil)
	}
	if err == nil {
		c.update(func(s *saved) { s.ProxyPort = int(px.Addr().Port()) })
	}
	return px, err
}

func controlHandler(c *client, token string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(c.currentStatus())
	})
	mux.HandleFunc("POST /reconnect", func(http.ResponseWriter, *http.Request) { c.reconnect() })
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Ycode-Token")), []byte(token)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}
