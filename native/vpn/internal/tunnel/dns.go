package tunnel

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/tun/netstack"
)

const (
	dnsPositiveTTL = 2 * time.Minute
	dnsNegativeTTL = 10 * time.Second
	dnsMaxEntries  = 4096
)

// dnsCache resolves names through the tunnel and caches the answers, so a
// browser opening dozens of connections to the same site does not pay a DNS
// round trip through the VPN for every one of them.
type dnsCache struct {
	tnet *netstack.Net

	mu      sync.Mutex
	entries map[string]*dnsEntry
}

type dnsEntry struct {
	ready   chan struct{} // closed when the lookup finished
	addrs   []netip.Addr
	err     error
	expires time.Time
}

func newDNSCache(tnet *netstack.Net) *dnsCache {
	return &dnsCache{tnet: tnet, entries: map[string]*dnsEntry{}}
}

func (c *dnsCache) lookup(ctx context.Context, host string) ([]netip.Addr, error) {
	name := strings.ToLower(strings.TrimSuffix(host, "."))
	if name == "" {
		return nil, &net.DNSError{Err: "empty host name", Name: host, IsNotFound: true}
	}
	for {
		c.mu.Lock()
		e, ok := c.entries[name]
		if ok {
			select {
			case <-e.ready:
				if time.Now().Before(e.expires) {
					c.mu.Unlock()
					return e.addrs, e.err
				}
				delete(c.entries, name) // expired
				ok = false
			default:
			}
		}
		if ok { // a lookup is in flight: wait for it
			c.mu.Unlock()
			select {
			case <-e.ready:
				if e.err != nil && isTemporary(e.err) {
					// The other caller's context may have been the one
					// that failed; try ourselves.
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					c.mu.Lock()
					if c.entries[name] == e {
						delete(c.entries, name)
					}
					c.mu.Unlock()
					continue
				}
				return e.addrs, e.err
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if len(c.entries) >= dnsMaxEntries {
			c.evictLocked()
		}
		e = &dnsEntry{ready: make(chan struct{})}
		c.entries[name] = e
		c.mu.Unlock()

		e.addrs, e.err = c.resolve(ctx, name)
		switch {
		case e.err == nil:
			e.expires = time.Now().Add(dnsPositiveTTL)
		case isTemporary(e.err):
			e.expires = time.Now() // do not cache timeouts
		default:
			e.expires = time.Now().Add(dnsNegativeTTL)
		}
		close(e.ready)
		return e.addrs, e.err
	}
}

func (c *dnsCache) resolve(ctx context.Context, name string) ([]netip.Addr, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
	}
	strs, err := c.tnet.LookupContextHost(ctx, name)
	if err != nil {
		return nil, err
	}
	var v4, v6 []netip.Addr
	for _, s := range strs {
		a, err := netip.ParseAddr(s)
		if err != nil {
			continue
		}
		a = a.Unmap()
		if a.Is4() {
			v4 = append(v4, a)
		} else {
			v6 = append(v6, a)
		}
	}
	addrs := append(v4, v6...)
	if len(addrs) == 0 {
		return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
	}
	return addrs, nil
}

func (c *dnsCache) evictLocked() {
	now := time.Now()
	for k, e := range c.entries {
		select {
		case <-e.ready:
			if now.After(e.expires) {
				delete(c.entries, k)
			}
		default:
		}
	}
	if len(c.entries) < dnsMaxEntries {
		return
	}
	n := 0
	for k, e := range c.entries { // still full: drop an arbitrary quarter
		select {
		case <-e.ready:
			delete(c.entries, k)
			n++
		default:
		}
		if n >= dnsMaxEntries/4 {
			return
		}
	}
}

func isTemporary(err error) bool {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return !dnsErr.IsNotFound
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return true
	}
	// netstack returns plain errors such as "no answer from DNS server" or
	// "i/o timeout" for transient problems; only "no such host" is final.
	return !strings.Contains(strings.ToLower(err.Error()), "no such host")
}
