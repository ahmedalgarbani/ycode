package wgconf

import (
	"errors"
	"net/netip"
	"strings"
	"testing"
)

// Dummy keys: these are NOT real Proton keys.
const (
	testPriv = "yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk="
	testPub  = "xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg="
	testPSK  = "FpCyhws9cxwWoV4xELtfJvjJN+zQVRPISllRWgeopVE="
)

const protonSample = "\ufeff[Interface]\r\n" +
	"# Key for My Laptop\r\n" +
	"# Bouncing = 6\r\n" +
	"# NetShield = 1\r\n" +
	"# Moderate NAT = off\r\n" +
	"# NAT-PMP (Port Forwarding) = off\r\n" +
	"# VPN Accelerator = on\r\n" +
	"PrivateKey = " + testPriv + "\r\n" +
	"Address = 10.2.0.2/32\r\n" +
	"DNS = 10.2.0.1\r\n" +
	"\r\n" +
	"[Peer]\r\n" +
	"# NL-FREE#1\r\n" +
	"PublicKey = " + testPub + "\r\n" +
	"AllowedIPs = 0.0.0.0/0\r\n" +
	"Endpoint = 185.107.56.1:51820\r\n"

func TestParseProton(t *testing.T) {
	cfg, err := Parse([]byte(protonSample))
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.PrivateKey.Base64(); got != testPriv {
		t.Fatalf("private key = %s", got)
	}
	if len(cfg.Addresses) != 1 || cfg.Addresses[0] != netip.MustParsePrefix("10.2.0.2/32") {
		t.Fatalf("addresses = %v", cfg.Addresses)
	}
	if len(cfg.DNS) != 1 || cfg.DNS[0] != netip.MustParseAddr("10.2.0.1") {
		t.Fatalf("dns = %v", cfg.DNS)
	}
	if len(cfg.Peers) != 1 {
		t.Fatalf("peers = %d", len(cfg.Peers))
	}
	p := cfg.Peers[0]
	if p.EndpointHost != "185.107.56.1" || p.EndpointPort != 51820 {
		t.Fatalf("endpoint = %s %d", p.EndpointHost, p.EndpointPort)
	}
	if p.PersistentKeepalive != -1 {
		t.Fatalf("keepalive = %d", p.PersistentKeepalive)
	}
	info := Describe(cfg, "whatever.conf")
	if info.Name != "NL-FREE#1" || info.Country != "NL" || !info.Free || !info.Proton || info.SecureCore {
		t.Fatalf("info = %+v", info)
	}
	if info.KeyName != "My Laptop" || info.Features["NetShield"] != "1" {
		t.Fatalf("info = %+v", info)
	}

	uapi, err := cfg.UAPI(UAPIOptions{
		Endpoints:        []netip.AddrPort{netip.MustParseAddrPort("185.107.56.1:443")},
		DefaultKeepalive: 25,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"private_key=" + mustHex(t, testPriv) + "\n",
		"public_key=" + mustHex(t, testPub) + "\n",
		"endpoint=185.107.56.1:443\n",
		"persistent_keepalive_interval=25\n",
		"allowed_ip=0.0.0.0/0\n",
		"replace_peers=true\n",
	} {
		if !strings.Contains(uapi, want) {
			t.Errorf("uapi missing %q:\n%s", want, uapi)
		}
	}
}

func TestParseDualStackAndOptions(t *testing.T) {
	conf := `[Interface]
PrivateKey = ` + testPriv + `
Address = 10.2.0.2/32, 2a07:b944::2:2/128
DNS = 10.2.0.1, 2a07:b944::2:1, corp.example
MTU = 1380
PostUp = iptables -A FORWARD -j ACCEPT

[Peer]
# CH-US#1
PublicKey = ` + testPub + `
PresharedKey = ` + testPSK + `
AllowedIPs = 0.0.0.0/0, ::/0 # everything
Endpoint = [2001:db8::1]:51820
PersistentKeepalive = 15
`
	cfg, err := Parse([]byte(conf))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.HasIPv6() || len(cfg.DNS) != 2 || len(cfg.DNSSearch) != 1 || cfg.MTU != 1380 {
		t.Fatalf("cfg = %+v", cfg)
	}
	if len(cfg.Warnings) != 1 {
		t.Fatalf("warnings = %v", cfg.Warnings)
	}
	p := cfg.Peers[0]
	if p.PresharedKey == nil || p.PersistentKeepalive != 15 || len(p.AllowedIPs) != 2 {
		t.Fatalf("peer = %+v", p)
	}
	if p.EndpointHost != "2001:db8::1" {
		t.Fatalf("endpoint host = %q", p.EndpointHost)
	}
	info := Describe(cfg, "x.conf")
	if !info.SecureCore || info.EntryCountry != "CH" || info.Country != "US" {
		t.Fatalf("info = %+v", info)
	}
	uapi, err := cfg.UAPI(UAPIOptions{Endpoints: []netip.AddrPort{netip.MustParseAddrPort("[2001:db8::1]:51820")}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(uapi, "endpoint=[2001:db8::1]:51820\n") || !strings.Contains(uapi, "persistent_keepalive_interval=15\n") ||
		!strings.Contains(uapi, "preshared_key=") || !strings.Contains(uapi, "allowed_ip=::/0\n") {
		t.Fatalf("uapi:\n%s", uapi)
	}
}

func TestParseErrors(t *testing.T) {
	cases := map[string]string{
		"no private key": "[Interface]\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = " + testPub + "\nEndpoint = 1.2.3.4:51820\n",
		"bad key":        "[Interface]\nPrivateKey = abc\nAddress = 10.0.0.2/32\n",
		"no peer":        "[Interface]\nPrivateKey = " + testPriv + "\nAddress = 10.0.0.2/32\n",
		"no endpoint":    "[Interface]\nPrivateKey = " + testPriv + "\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = " + testPub + "\n",
		"bad endpoint":   "[Interface]\nPrivateKey = " + testPriv + "\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = " + testPub + "\nEndpoint = 1.2.3.4\n",
		"no address":     "[Interface]\nPrivateKey = " + testPriv + "\n[Peer]\nPublicKey = " + testPub + "\nEndpoint = 1.2.3.4:5\n",
		"junk":           "hello world",
	}
	for name, conf := range cases {
		if _, err := Parse([]byte(conf)); err == nil {
			t.Errorf("%s: expected error", name)
		} else if strings.Contains(err.Error(), "abc") {
			t.Errorf("%s: error echoes key material: %v", name, err)
		}
	}
}

func TestDetectOpenVPN(t *testing.T) {
	ovpn := `client
dev tun
proto udp
remote 185.159.157.1 80
remote 185.159.157.1 51820
cipher AES-256-GCM
auth-user-pass
<ca>
-----BEGIN CERTIFICATE-----
-----END CERTIFICATE-----
</ca>
`
	if Detect([]byte(ovpn)) != KindOpenVPN {
		t.Fatal("expected openvpn")
	}
	if _, err := Parse([]byte(ovpn)); !errors.Is(err, ErrOpenVPN) {
		t.Fatalf("err = %v", err)
	}
	if Detect([]byte(protonSample)) != KindWireGuard {
		t.Fatal("expected wireguard")
	}
}

func TestDescribeFromFileName(t *testing.T) {
	base := "[Interface]\nPrivateKey = " + testPriv + "\nAddress = 10.2.0.2/32\nDNS = 10.2.0.1\n[Peer]\nPublicKey = " + testPub + "\nEndpoint = 1.2.3.4:51820\n"
	cfg, err := Parse([]byte(base))
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		file, name, country, entry, city string
		free, sc                         bool
	}{
		{"NL-FREE-1.conf", "NL-FREE#1", "NL", "", "", true, false},
		{"wg-NL-FREE-12.conf", "NL-FREE#12", "NL", "", "", true, false},
		{"US-NY-123.conf", "US-NY#123", "US", "", "NY", false, false},
		{"laptop-CH-US-1.conf", "CH-US#1", "US", "CH", "", false, true},
		{"UK-7.conf", "UK#7", "GB", "", "", false, false},
		{"my-NL-12.conf", "NL#12", "NL", "", "", false, false},
		{"office.conf", "office", "", "", "", false, false},
	}
	for _, c := range cases {
		info := Describe(cfg, c.file)
		if info.Name != c.name || info.Country != c.country || info.EntryCountry != c.entry ||
			info.City != c.city || info.Free != c.free || info.SecureCore != c.sc {
			t.Errorf("%s: got %+v", c.file, info)
		}
		if !info.Proton {
			t.Errorf("%s: expected Proton detection from addressing", c.file)
		}
	}
}

func mustHex(t *testing.T, b64 string) string {
	k, err := ParseKey(b64)
	if err != nil {
		t.Fatal(err)
	}
	return k.Hex()
}
