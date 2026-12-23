// Package wgconf parses WireGuard configuration files in the wg-quick format
// (the format used by the files downloaded from account.protonvpn.com) and
// converts them into the UAPI text understood by wireguard-go.
package wgconf

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

// Key is a Curve25519 key (private, public or pre-shared).
type Key [32]byte

// Hex returns the lowercase hex encoding expected by the UAPI protocol.
func (k Key) Hex() string { return hex.EncodeToString(k[:]) }

// Base64 returns the standard base64 encoding used in .conf files.
func (k Key) Base64() string { return base64.StdEncoding.EncodeToString(k[:]) }

// IsZero reports whether the key is all zeroes.
func (k Key) IsZero() bool { return k == Key{} }

// ParseKey decodes a base64 WireGuard key.
func ParseKey(s string) (Key, error) {
	var k Key
	// The value is never echoed back: it may be (part of) a private key.
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil {
		return k, errors.New("invalid key: not valid base64")
	}
	if len(b) != len(k) {
		return k, fmt.Errorf("invalid key: must decode to 32 bytes, got %d", len(b))
	}
	copy(k[:], b)
	return k, nil
}

// Config is a parsed WireGuard configuration.
type Config struct {
	PrivateKey Key
	Addresses  []netip.Prefix
	DNS        []netip.Addr
	// DNSSearch holds non-IP DNS entries (search domains). They are kept for
	// information only.
	DNSSearch  []string
	MTU        int // 0 means "not set"
	ListenPort int // 0 means "not set"
	Peers      []Peer

	// InterfaceComments are the full-line comments found inside [Interface].
	// Proton writes the key name and the enabled features there.
	InterfaceComments []string
	// Warnings lists settings that were ignored (for example PostUp scripts,
	// which have no meaning in proxy mode).
	Warnings []string
}

// Peer is a [Peer] section.
type Peer struct {
	PublicKey    Key
	PresharedKey *Key
	AllowedIPs   []netip.Prefix
	// Endpoint is exactly as written in the file (host:port).
	Endpoint     string
	EndpointHost string
	EndpointPort uint16
	// PersistentKeepalive in seconds; -1 means the file did not set it.
	PersistentKeepalive int
	// Comments are the full-line comments inside the section. Proton puts the
	// server name (for example "NL-FREE#1") in the first one.
	Comments []string
}

// Kind is the detected type of a configuration file.
type Kind string

const (
	KindWireGuard Kind = "wireguard"
	KindOpenVPN   Kind = "openvpn"
	KindUnknown   Kind = "unknown"
)

// Detect guesses what kind of VPN configuration data contains.
func Detect(data []byte) Kind {
	text := strings.ToLower(string(data))
	if strings.Contains(text, "[interface]") && strings.Contains(text, "privatekey") {
		return KindWireGuard
	}
	sc := bufio.NewScanner(strings.NewReader(text))
	score := 0
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		switch {
		case line == "client", strings.HasPrefix(line, "remote "), strings.HasPrefix(line, "dev tun"),
			strings.HasPrefix(line, "dev tap"), strings.HasPrefix(line, "proto "), line == "<ca>",
			strings.HasPrefix(line, "auth-user-pass"), line == "<tls-crypt>", line == "<tls-auth>",
			strings.HasPrefix(line, "remote-cert-tls"):
			score++
		}
	}
	if score >= 2 {
		return KindOpenVPN
	}
	if strings.Contains(text, "[interface]") || strings.Contains(text, "[peer]") {
		return KindWireGuard
	}
	return KindUnknown
}

// ErrOpenVPN is returned by Parse when the data is an OpenVPN profile.
var ErrOpenVPN = errors.New("this is an OpenVPN (.ovpn) profile; only WireGuard (.conf) files can run without administrator rights")

// Parse parses a wg-quick style configuration.
func Parse(data []byte) (*Config, error) {
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")) // UTF-8 BOM (Notepad)
	if Detect(data) == KindOpenVPN {
		return nil, ErrOpenVPN
	}
	cfg := &Config{}
	var peer *Peer
	section := ""
	hasPrivateKey := false

	sc := bufio.NewScanner(bytes.NewReader(data))
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		raw := strings.TrimSpace(sc.Text())
		if raw == "" {
			continue
		}
		if raw[0] == '#' || raw[0] == ';' {
			comment := strings.TrimSpace(strings.TrimLeft(raw, "#;"))
			if comment == "" {
				continue
			}
			switch section {
			case "interface":
				cfg.InterfaceComments = append(cfg.InterfaceComments, comment)
			case "peer":
				peer.Comments = append(peer.Comments, comment)
			}
			continue
		}
		line := raw
		if i := strings.IndexByte(line, '#'); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "[") {
			if !strings.HasSuffix(line, "]") {
				return nil, fmt.Errorf("line %d: malformed section header %q", lineNo, line)
			}
			name := strings.ToLower(strings.TrimSpace(line[1 : len(line)-1]))
			switch name {
			case "interface":
				section = "interface"
			case "peer":
				section = "peer"
				cfg.Peers = append(cfg.Peers, Peer{PersistentKeepalive: -1})
				peer = &cfg.Peers[len(cfg.Peers)-1]
			default:
				return nil, fmt.Errorf("line %d: unknown section [%s]", lineNo, name)
			}
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq < 0 {
			return nil, fmt.Errorf("line %d: expected \"key = value\", got %q", lineNo, line)
		}
		key := strings.ToLower(strings.TrimSpace(line[:eq]))
		val := strings.TrimSpace(line[eq+1:])
		var err error
		switch section {
		case "interface":
			err = cfg.setInterface(key, val, &hasPrivateKey)
		case "peer":
			err = peer.set(key, val, cfg)
		default:
			err = errors.New("setting outside of a section")
		}
		if err != nil {
			return nil, fmt.Errorf("line %d (%s): %w", lineNo, strings.TrimSpace(line[:eq]), err)
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if !hasPrivateKey {
		return nil, errors.New("missing PrivateKey in [Interface]")
	}
	if len(cfg.Addresses) == 0 {
		return nil, errors.New("missing Address in [Interface]")
	}
	if len(cfg.Peers) == 0 {
		return nil, errors.New("no [Peer] section found")
	}
	for i := range cfg.Peers {
		p := &cfg.Peers[i]
		if p.PublicKey.IsZero() {
			return nil, fmt.Errorf("peer %d: missing PublicKey", i+1)
		}
		if p.Endpoint == "" {
			return nil, fmt.Errorf("peer %d: missing Endpoint (the server address)", i+1)
		}
		if len(p.AllowedIPs) == 0 {
			p.AllowedIPs = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}
			cfg.Warnings = append(cfg.Warnings, "peer has no AllowedIPs; using 0.0.0.0/0, ::/0")
		}
	}
	return cfg, nil
}

func (cfg *Config) setInterface(key, val string, hasPrivateKey *bool) error {
	switch key {
	case "privatekey":
		k, err := ParseKey(val)
		if err != nil {
			return err
		}
		cfg.PrivateKey = k
		*hasPrivateKey = true
	case "address":
		for _, item := range splitList(val) {
			p, err := parsePrefixOrAddr(item)
			if err != nil {
				return err
			}
			cfg.Addresses = append(cfg.Addresses, p)
		}
	case "dns":
		for _, item := range splitList(val) {
			if a, err := netip.ParseAddr(item); err == nil {
				cfg.DNS = append(cfg.DNS, a.Unmap())
			} else {
				cfg.DNSSearch = append(cfg.DNSSearch, item)
			}
		}
	case "mtu":
		n, err := strconv.Atoi(val)
		if err != nil || n < 576 || n > 65535 {
			return fmt.Errorf("invalid MTU %q", val)
		}
		cfg.MTU = n
	case "listenport":
		n, err := strconv.Atoi(val)
		if err != nil || n < 0 || n > 65535 {
			return fmt.Errorf("invalid ListenPort %q", val)
		}
		cfg.ListenPort = n
	case "table", "preup", "postup", "predown", "postdown", "saveconfig", "fwmark":
		cfg.Warnings = append(cfg.Warnings, fmt.Sprintf("%s is ignored in proxy mode", key))
	default:
		cfg.Warnings = append(cfg.Warnings, fmt.Sprintf("unknown [Interface] setting %q ignored", key))
	}
	return nil
}

func (p *Peer) set(key, val string, cfg *Config) error {
	switch key {
	case "publickey":
		k, err := ParseKey(val)
		if err != nil {
			return err
		}
		p.PublicKey = k
	case "presharedkey":
		k, err := ParseKey(val)
		if err != nil {
			return err
		}
		p.PresharedKey = &k
	case "allowedips":
		for _, item := range splitList(val) {
			pr, err := parsePrefixOrAddr(item)
			if err != nil {
				return err
			}
			p.AllowedIPs = append(p.AllowedIPs, pr.Masked())
		}
	case "endpoint":
		host, port, err := net.SplitHostPort(val)
		if err != nil {
			return fmt.Errorf("invalid Endpoint %q: expected host:port", val)
		}
		n, err := strconv.Atoi(port)
		if err != nil || n <= 0 || n > 65535 {
			return fmt.Errorf("invalid Endpoint port %q", port)
		}
		if host == "" {
			return fmt.Errorf("invalid Endpoint %q: empty host", val)
		}
		p.Endpoint = val
		p.EndpointHost = host
		p.EndpointPort = uint16(n)
	case "persistentkeepalive":
		if strings.EqualFold(val, "off") {
			p.PersistentKeepalive = 0
			return nil
		}
		n, err := strconv.Atoi(val)
		if err != nil || n < 0 || n > 65535 {
			return fmt.Errorf("invalid PersistentKeepalive %q", val)
		}
		p.PersistentKeepalive = n
	default:
		cfg.Warnings = append(cfg.Warnings, fmt.Sprintf("unknown [Peer] setting %q ignored", key))
	}
	return nil
}

// UAPIOptions controls how a Config is turned into UAPI text.
type UAPIOptions struct {
	// Endpoints holds the resolved endpoint for every peer (same order as
	// Config.Peers). It is required because UAPI only accepts IP:port.
	Endpoints []netip.AddrPort
	// DefaultKeepalive is used for peers whose file does not set
	// PersistentKeepalive. 0 disables it.
	DefaultKeepalive int
}

// UAPI renders the configuration in the wireguard-go IPC format.
func (cfg *Config) UAPI(opts UAPIOptions) (string, error) {
	if len(opts.Endpoints) != len(cfg.Peers) {
		return "", fmt.Errorf("need %d resolved endpoints, got %d", len(cfg.Peers), len(opts.Endpoints))
	}
	var b strings.Builder
	fmt.Fprintf(&b, "private_key=%s\n", cfg.PrivateKey.Hex())
	if cfg.ListenPort > 0 {
		fmt.Fprintf(&b, "listen_port=%d\n", cfg.ListenPort)
	}
	b.WriteString("replace_peers=true\n")
	for i, p := range cfg.Peers {
		fmt.Fprintf(&b, "public_key=%s\n", p.PublicKey.Hex())
		if p.PresharedKey != nil {
			fmt.Fprintf(&b, "preshared_key=%s\n", p.PresharedKey.Hex())
		}
		ep := opts.Endpoints[i]
		if !ep.IsValid() {
			return "", fmt.Errorf("peer %d: endpoint not resolved", i+1)
		}
		fmt.Fprintf(&b, "endpoint=%s\n", ep.String())
		ka := p.PersistentKeepalive
		if ka < 0 {
			ka = opts.DefaultKeepalive
		}
		fmt.Fprintf(&b, "persistent_keepalive_interval=%d\n", ka)
		b.WriteString("replace_allowed_ips=true\n")
		for _, a := range p.AllowedIPs {
			fmt.Fprintf(&b, "allowed_ip=%s\n", a.String())
		}
	}
	return b.String(), nil
}

// LocalAddrs returns the interface addresses without their prefix length.
func (cfg *Config) LocalAddrs() []netip.Addr {
	out := make([]netip.Addr, 0, len(cfg.Addresses))
	for _, p := range cfg.Addresses {
		out = append(out, p.Addr())
	}
	return out
}

// HasIPv6 reports whether the tunnel has an IPv6 address.
func (cfg *Config) HasIPv6() bool {
	for _, p := range cfg.Addresses {
		if p.Addr().Is6() {
			return true
		}
	}
	return false
}

func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

func parsePrefixOrAddr(s string) (netip.Prefix, error) {
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return netip.Prefix{}, fmt.Errorf("invalid address %q", s)
		}
		return netip.PrefixFrom(p.Addr().Unmap(), p.Bits()), nil
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Prefix{}, fmt.Errorf("invalid address %q", s)
	}
	a = a.Unmap()
	return netip.PrefixFrom(a, a.BitLen()), nil
}
