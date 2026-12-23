package proxy

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"strings"
	"time"
)

func (s *Server) reverseProxy() *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			// Forward the request exactly as the client wrote it.
			pr.Out.URL.RawQuery = pr.In.URL.RawQuery
			pr.Out.Host = ""
			pr.Out.Header.Del("Proxy-Authorization")
		},
		Transport:     s.tr,
		FlushInterval: 50 * time.Millisecond,
		ErrorLog:      log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return // the client went away
			}
			s.logf("proxy: HTTP %s %s: %v", r.Method, r.URL.Host, err)
			writeErrorPage(w, statusFor(err), r.URL.Host, err)
		},
	}
}

func (s *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodConnect:
		s.serveConnect(w, r)
	case r.URL.IsAbs() && r.URL.Host != "":
		if r.URL.Scheme != "http" && r.URL.Scheme != "https" {
			http.Error(w, "unsupported scheme "+r.URL.Scheme, http.StatusBadRequest)
			return
		}
		s.rp.ServeHTTP(w, r)
	default:
		s.serveLocal(w, r)
	}
}

func (s *Server) serveConnect(w http.ResponseWriter, r *http.Request) {
	target := r.Host
	if target == "" {
		target = r.URL.Host
	}
	if _, _, err := net.SplitHostPort(target); err != nil {
		target = net.JoinHostPort(strings.Trim(target, "[]"), "443")
	}
	ctx, cancel := context.WithTimeout(r.Context(), dialTimeout)
	up, err := s.dial(ctx, "tcp", target)
	cancel()
	if err != nil {
		s.logf("proxy: CONNECT %s: %v", target, err)
		writeErrorPage(w, statusFor(err), target, err)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		up.Close()
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		up.Close()
		return
	}
	conn.SetDeadline(time.Time{})
	if _, err := conn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n")); err != nil {
		conn.Close()
		up.Close()
		return
	}
	// Bytes the client sent right after the CONNECT line (for example a
	// TLS ClientHello) may already sit in the server's buffer.
	if n := rw.Reader.Buffered(); n > 0 {
		b, _ := rw.Reader.Peek(n)
		if _, err := up.Write(b); err != nil {
			conn.Close()
			up.Close()
			return
		}
		rw.Reader.Discard(n)
	}
	s.relay(conn, up)
}

func (s *Server) serveLocal(w http.ResponseWriter, r *http.Request) {
	addr := s.Addr().String()
	switch r.URL.Path {
	case "/proxy.pac", "/wpad.dat":
		w.Header().Set("Content-Type", "application/x-ns-proxy-autoconfig")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, PAC(addr))
	case "/":
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>YCode VPN</title>
<body style="font-family:system-ui,sans-serif;max-width:40em;margin:3em auto;line-height:1.5">
<h1>YCode VPN</h1>
<p>This port is a local proxy. Configure your programs to use one of:</p>
<ul><li>HTTP / HTTPS proxy: <code>%[1]s</code></li><li>SOCKS5 proxy: <code>%[1]s</code></li>
<li>Automatic configuration (PAC): <code>http://%[1]s/proxy.pac</code></li></ul>
<p dir="rtl" lang="ar">هذا المنفذ بروكسي محلي. اضبط برامجك لاستخدام بروكسي HTTP أو SOCKS5 على العنوان <code>%[1]s</code></p>
</body>`, html.EscapeString(addr))
	default:
		http.NotFound(w, r)
	}
}

// PAC returns a proxy auto-config script that sends everything except
// local addresses to the proxy at addr.
func PAC(addr string) string {
	return `function FindProxyForURL(url, host) {
  if (isPlainHostName(host) || host == "localhost" || shExpMatch(host, "*.local") ||
      shExpMatch(host, "127.*") || shExpMatch(host, "10.*") || shExpMatch(host, "192.168.*") ||
      shExpMatch(host, "169.254.*") || host == "::1" || host == "[::1]" ||
      /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)) {
    return "DIRECT";
  }
  return "PROXY ` + addr + `; SOCKS5 ` + addr + `";
}
`
}

func statusFor(err error) int {
	switch dialErrorKind(err) {
	case "not-connected":
		return http.StatusServiceUnavailable
	case "timeout":
		return http.StatusGatewayTimeout
	case "forbidden":
		return http.StatusForbidden
	}
	return http.StatusBadGateway
}

func writeErrorPage(w http.ResponseWriter, status int, target string, err error) {
	title := "YCode VPN could not reach " + target
	titleAR := "تعذّر الوصول إلى " + target + " عبر الـ VPN"
	if errors.Is(err, ErrNotConnected) {
		title = "YCode VPN is not connected"
		titleAR = "YCode VPN غير متصل"
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Proxy-Connection", "close")
	w.Header().Set("Connection", "close")
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>%[1]s</title>
<body style="font-family:system-ui,sans-serif;max-width:40em;margin:3em auto;line-height:1.5">
<h2>%[1]s</h2><p dir="rtl" lang="ar"><b>%[2]s</b></p><pre style="white-space:pre-wrap">%[3]s</pre></body>`,
		html.EscapeString(title), html.EscapeString(titleAR), html.EscapeString(err.Error()))
}
