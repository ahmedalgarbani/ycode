package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// IPInfo is the public address seen by websites while connected.
type IPInfo struct {
	IP      string `json:"ip,omitempty"`
	Country string `json:"country,omitempty"`
	Source  string `json:"source,omitempty"`
}

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

// checkPublicIP asks a few well known "what is my IP" services, through the
// tunnel, and returns the first answer.
func checkPublicIP(ctx context.Context, dial dialFunc) (IPInfo, error) {
	tr := &http.Transport{
		DialContext:         dial,
		TLSHandshakeTimeout: 10 * time.Second,
		DisableKeepAlives:   true,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 12 * time.Second}

	type source struct {
		url   string
		parse func([]byte) IPInfo
	}
	sources := []source{
		{"https://www.cloudflare.com/cdn-cgi/trace", parseTrace},
		{"https://1.1.1.1/cdn-cgi/trace", parseTrace},
		{"https://api.ipify.org?format=json", func(b []byte) IPInfo {
			var v struct {
				IP string `json:"ip"`
			}
			json.Unmarshal(b, &v)
			return IPInfo{IP: v.IP}
		}},
	}
	var lastErr error
	for _, src := range sources {
		if ctx.Err() != nil {
			return IPInfo{}, ctx.Err()
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, src.url, nil)
		if err != nil {
			continue
		}
		req.Header.Set("User-Agent", "Mozilla/5.0")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
		resp.Body.Close()
		if err != nil || resp.StatusCode != http.StatusOK {
			lastErr = errors.New(resp.Status)
			continue
		}
		info := src.parse(body)
		if net.ParseIP(info.IP) == nil {
			lastErr = errors.New("unexpected answer")
			continue
		}
		info.Source = req.URL.Host
		return info, nil
	}
	if lastErr == nil {
		lastErr = errors.New("no answer")
	}
	return IPInfo{}, lastErr
}

func parseTrace(b []byte) IPInfo {
	var info IPInfo
	sc := bufio.NewScanner(strings.NewReader(string(b)))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), "=")
		if !ok {
			continue
		}
		switch k {
		case "ip":
			info.IP = strings.TrimSpace(v)
		case "loc":
			if c := strings.ToUpper(strings.TrimSpace(v)); len(c) == 2 && c != "XX" {
				info.Country = c
			}
		}
	}
	return info
}
