package wgconf

import (
	"net/netip"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// ProtonWireGuardPorts are the UDP ports Proton VPN servers accept WireGuard
// on (the official apps use the same list). When the port in the file is
// blocked by the local network, one of the others often works.
var ProtonWireGuardPorts = []uint16{51820, 443, 88, 1224, 500, 4500}

// ServerInfo is a human friendly description of a configuration.
type ServerInfo struct {
	Name         string            `json:"name"`
	Country      string            `json:"country,omitempty"`       // ISO 3166-1 alpha-2 of the exit country
	EntryCountry string            `json:"entry_country,omitempty"` // Secure Core entry country
	City         string            `json:"city,omitempty"`          // region/city code, e.g. "NY"
	Number       int               `json:"number,omitempty"`
	Free         bool              `json:"free"`
	SecureCore   bool              `json:"secure_core"`
	Tor          bool              `json:"tor"`
	Proton       bool              `json:"proton"`
	KeyName      string            `json:"key_name,omitempty"`
	Features     map[string]string `json:"features,omitempty"`
}

// secureCoreEntries are the countries Proton routes Secure Core traffic through.
var secureCoreEntries = map[string]bool{"CH": true, "IS": true, "SE": true}

// "NL-FREE#1", "US-NY#123", "CH-US#1", "JP#12", "CH#11-TOR", "IS-DE#2"
var protonNameRe = regexp.MustCompile(`(?i)^([A-Za-z]{2})(?:-([A-Za-z]{2,3}))?(-FREE)?#(\d+)(-TOR)?$`)

// Countries for which Proton appends a state/city code ("US-NY#12").
var cityCodeCountries = map[string]bool{"US": true, "CA": true, "AU": true}

var fileTokenSplit = regexp.MustCompile(`[-_ .#]+`)

// Describe extracts the server name and location from a configuration.
// fileName is used when the file itself carries no server name.
func Describe(cfg *Config, fileName string) ServerInfo {
	info := ServerInfo{Features: map[string]string{}}
	for _, c := range cfg.InterfaceComments {
		if strings.HasPrefix(strings.ToLower(c), "key for ") {
			info.KeyName = strings.TrimSpace(c[len("key for "):])
			info.Proton = true
			continue
		}
		if k, v, ok := strings.Cut(c, "="); ok {
			k, v = strings.TrimSpace(k), strings.TrimSpace(v)
			if k != "" && v != "" && len(k) < 64 {
				info.Features[k] = v
				switch strings.ToLower(k) {
				case "netshield", "vpn accelerator", "moderate nat", "bouncing":
					info.Proton = true
				}
			}
		}
	}
	if len(info.Features) == 0 {
		info.Features = nil
	}
	if !info.Proton && looksLikeProtonAddressing(cfg) {
		info.Proton = true
	}

	base := strings.TrimSuffix(filepath.Base(fileName), filepath.Ext(fileName))
	for _, p := range cfg.Peers {
		for _, c := range p.Comments {
			if m := protonNameRe.FindStringSubmatch(strings.TrimSpace(c)); m != nil {
				fillFromMatch(&info, m)
				info.Name = strings.ToUpper(strings.TrimSpace(c))
				info.Proton = true
				return info
			}
		}
	}
	if m := matchFileName(base); m != nil {
		fillFromMatch(&info, m)
		info.Name = strings.ToUpper(m[1])
		if m[2] != "" {
			info.Name += "-" + strings.ToUpper(m[2])
		}
		if m[3] != "" {
			info.Name += "-FREE"
		}
		info.Name += "#" + m[4]
		if m[5] != "" {
			info.Name += "-TOR"
		}
		info.Proton = true
		return info
	}
	// Not a recognised Proton name: use the first peer comment or the file name.
	for _, p := range cfg.Peers {
		if len(p.Comments) > 0 && len(p.Comments[0]) <= 64 {
			info.Name = p.Comments[0]
			return info
		}
	}
	info.Name = base
	return info
}

// matchFileName recognises Proton style server names inside file names such
// as "NL-FREE-1.conf", "wg-US-NY-123.conf" or "laptop-CH-US-1.conf". It
// returns the same groups as protonNameRe (full, first, second, free, number,
// tor) or nil.
func matchFileName(base string) []string {
	tokens := fileTokenSplit.Split(strings.TrimSpace(base), -1)
	isLetters := func(s string, min, max int) bool {
		if len(s) < min || len(s) > max {
			return false
		}
		for _, r := range s {
			if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') {
				return false
			}
		}
		return true
	}
	isNumber := func(s string) bool {
		if s == "" || len(s) > 5 {
			return false
		}
		for _, r := range s {
			if r < '0' || r > '9' {
				return false
			}
		}
		return true
	}
	n := len(tokens) - 1
	tor := ""
	if n >= 0 && strings.EqualFold(tokens[n], "TOR") {
		tor = "-TOR"
		n--
	}
	if n < 1 || !isNumber(tokens[n]) {
		return nil
	}
	j := n - 1
	free := ""
	if strings.EqualFold(tokens[j], "FREE") {
		free = "-FREE"
		j--
	}
	if j < 0 || !isLetters(tokens[j], 2, 3) {
		return nil
	}
	t2 := strings.ToUpper(tokens[j])
	t1 := ""
	if j >= 1 && isLetters(tokens[j-1], 2, 2) {
		t1 = strings.ToUpper(tokens[j-1])
	}
	switch {
	case t1 != "" && secureCoreEntries[t1] && len(t2) == 2:
		return []string{base, t1, t2, free, tokens[n], tor}
	case t1 != "" && cityCodeCountries[t1]:
		return []string{base, t1, t2, free, tokens[n], tor}
	case len(t2) == 2:
		return []string{base, t2, "", free, tokens[n], tor}
	case t1 != "":
		return []string{base, t1, t2, free, tokens[n], tor}
	}
	return nil
}

func fillFromMatch(info *ServerInfo, m []string) {
	first := normalizeCountry(m[1])
	second := strings.ToUpper(m[2])
	if second != "" && second != "FREE" && secureCoreEntries[first] && len(second) == 2 {
		info.SecureCore = true
		info.EntryCountry = first
		info.Country = normalizeCountry(second)
	} else {
		info.Country = first
		if second != "" && second != "FREE" {
			info.City = second
		}
	}
	info.Free = m[3] != ""
	info.Number, _ = strconv.Atoi(m[4])
	info.Tor = m[5] != ""
}

// normalizeCountry maps Proton's codes to ISO 3166-1 (Proton uses "UK").
func normalizeCountry(code string) string {
	code = strings.ToUpper(code)
	if code == "UK" {
		return "GB"
	}
	return code
}

func looksLikeProtonAddressing(cfg *Config) bool {
	protonAddr := netip.MustParseAddr("10.2.0.2")
	protonDNS := netip.MustParseAddr("10.2.0.1")
	hasAddr, hasDNS := false, false
	for _, a := range cfg.Addresses {
		if a.Addr() == protonAddr {
			hasAddr = true
		}
	}
	for _, d := range cfg.DNS {
		if d == protonDNS {
			hasDNS = true
		}
	}
	return hasAddr && hasDNS
}
