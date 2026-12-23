// Command testserver runs a local user-space WireGuard server for trying
// the VPN without a VPN account (see internal/testwg for what it offers
// inside the tunnel). It writes a matching client configuration file.
//
//	go run ./tools/testserver -out TEST-1.conf
package main

import (
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/ahmedalgarbani/ycode/native/vpn/internal/testwg"
)

func main() {
	port := flag.Int("port", 51820, "UDP port to listen on")
	host := flag.String("host", "127.0.0.1", "address written into the client configuration")
	out := flag.String("out", "TEST-1.conf", "where to write the client configuration")
	name := flag.String("name", "TEST#1", "server name written into the configuration")
	verbose := flag.Bool("v", false, "verbose WireGuard log")
	flag.Parse()

	srv, err := testwg.Start(testwg.Options{ListenPort: *port, Host: *host, Verbose: *verbose})
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
	defer srv.Close()
	if err := os.WriteFile(*out, []byte(srv.ClientConfig(*name)), 0o600); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
	fmt.Printf("Test WireGuard server on UDP %s:%d\nClient configuration: %s\n", *host, srv.Port, *out)
	fmt.Println("Inside the tunnel: http://test.example/ (DNS 10.2.0.1). Press Ctrl+C to stop.")
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
}
