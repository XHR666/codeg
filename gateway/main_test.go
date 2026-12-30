package main

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
)

func newTestGateway(t *testing.T) *Gateway {
	t.Helper()
	t.Setenv("CODEG_DATA_DIR", t.TempDir())
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK-UPSTREAM"))
	}))
	t.Cleanup(upstream.Close)
	u, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	gw, err := newGateway()
	if err != nil {
		t.Fatal(err)
	}
	gw.coreURL = u
	gw.pluginsURL = u
	gw.coreAddr = u.Host
	gw.pluginsAddr = u.Host
	_ = filepath.Clean(gw.configPath)
	return gw
}

func TestCloudflareUnauthenticatedReturnsBare403FailClosed(t *testing.T) {
	gw := newTestGateway(t)

	for _, path := range []string{"/", "/workspace", "/_next/static/app.js", "/api/custom/groups", "/api/gateway/health", "/api/gateway/status", "/api/custom/cloudflare/status", "/api/custom/installer/run"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("CF-Connecting-IP", "203.0.113.42")
		req.Header.Set("CF-Ray", "test-ray")
		req.Header.Set("X-Forwarded-Proto", "https")

		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("path %s: expected 403 fail-closed over Cloudflare, got %d (body=%q)", path, rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		if strings.Contains(strings.ToLower(body), "<form") || strings.Contains(strings.ToLower(body), "codeg") || strings.Contains(body, "OK-UPSTREAM") {
			t.Fatalf("path %s: bare 403 must not leak HTML form, brand name, or upstream content: %q", path, body)
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("path %s: missing X-Content-Type-Options: nosniff", path)
		}
		if rec.Header().Get("X-Robots-Tag") == "" {
			t.Fatalf("path %s: missing X-Robots-Tag for remote request", path)
		}
		if !strings.Contains(rec.Header().Get("Strict-Transport-Security"), "max-age=") {
			t.Fatalf("path %s: missing HSTS header on HTTPS request", path)
		}
	}
}

func TestCloudflareInvalidTokenQueryReturnsBare403(t *testing.T) {
	gw := newTestGateway(t)
	req := httptest.NewRequest(http.MethodGet, "/?token=invalid-token-attempt", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("CF-Connecting-IP", "198.51.100.7")
	req.Header.Set("X-Forwarded-Proto", "https")

	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for invalid Cloudflare ?token=, got %d", rec.Code)
	}
	if strings.Contains(strings.ToLower(rec.Body.String()), "<form") {
		t.Fatalf("invalid Cloudflare ?token= must return bare error, not login form")
	}
}

func TestInstallerRouteIsAdminOnly(t *testing.T) {
	gw := newTestGateway(t)
	req := httptest.NewRequest(http.MethodPost, "/api/custom/installer/run", strings.NewReader(`{"agentId":"codex"}`))
	req.RemoteAddr = "192.168.1.50:41234"
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote /api/custom/installer/run, got %d", rec.Code)
	}
}

func TestPQTLSConfigPrefersX25519MLKEM768AndTLS13(t *testing.T) {
	cfg := pqTLSConfig()
	if cfg.MinVersion != tls.VersionTLS13 {
		t.Fatalf("expected TLS 1.3 minimum, got %#x", cfg.MinVersion)
	}
	if len(cfg.CurvePreferences) < 2 || cfg.CurvePreferences[0] != tls.X25519MLKEM768 || cfg.CurvePreferences[1] != tls.X25519 {
		t.Fatalf("expected CurvePreferences [X25519MLKEM768, X25519], got %#v", cfg.CurvePreferences)
	}
}

func TestSelfSignedTLSGenerationWorksWithPQTLS(t *testing.T) {
	cert, err := loadOrCreateSelfSignedCert(t.TempDir())
	if err != nil {
		t.Fatalf("loadOrCreateSelfSignedCert failed: %v", err)
	}
	if len(cert.Certificate) == 0 {
		t.Fatalf("expected non-empty certificate chain")
	}
}

func TestCloudflareLoginPostReturnsBare403(t *testing.T) {
	gw := newTestGateway(t)
	req := httptest.NewRequest(http.MethodPost, "/api/gateway/login", strings.NewReader(`{"token":"bad"}`))
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("CF-Connecting-IP", "203.0.113.88")
	req.Header.Set("X-Forwarded-Proto", "https")

	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for Cloudflare POST /api/gateway/login, got %d (body=%q)", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Header().Get("Content-Type"), "application/json") || strings.Contains(rec.Body.String(), "{") {
		t.Fatalf("expected bare plain-text 403 over Cloudflare, got ct=%q body=%q", rec.Header().Get("Content-Type"), rec.Body.String())
	}
}

func TestWebSocketOriginValidation(t *testing.T) {
	cases := []struct {
		name     string
		host     string
		xfHost   string
		origin   string
		remote   string
		cfHeader string
		want     bool
	}{
		{"empty origin cli allowed", "127.0.0.1:3088", "", "", "127.0.0.1:5000", "", true},
		{"same origin http", "192.168.1.10:3088", "", "http://192.168.1.10:3088", "192.168.1.20:5000", "", true},
		{"same origin https forwarded", "127.0.0.1:3088", "codeg.example.com", "https://codeg.example.com", "127.0.0.1:5000", "203.0.113.10", true},
		{"cross origin evil rejected", "192.168.1.10:3088", "", "https://evil.example", "192.168.1.20:5000", "", false},
		{"cross origin over cf rejected", "127.0.0.1:3088", "codeg.example.com", "https://evil.example", "127.0.0.1:5000", "203.0.113.10", false},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodGet, "/ws", nil)
		req.Host = tc.host
		req.RemoteAddr = tc.remote
		if tc.xfHost != "" {
			req.Header.Set("X-Forwarded-Host", tc.xfHost)
		}
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		if tc.cfHeader != "" {
			req.Header.Set("CF-Connecting-IP", tc.cfHeader)
		}
		if got := isAllowedWSOrigin(req); got != tc.want {
			t.Fatalf("%s: isAllowedWSOrigin()=%v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestWebSocketCrossOriginUpgradeRejected(t *testing.T) {
	gw := newTestGateway(t)
	req := httptest.NewRequest(http.MethodGet, "/ws", nil)
	req.Host = "127.0.0.1:3088"
	req.RemoteAddr = "127.0.0.1:5000"
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Origin", "https://evil.example")

	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin WebSocket upgrade, got %d", rec.Code)
	}
}

func TestStorageRouteIsAdminOnly(t *testing.T) {
	gw := newTestGateway(t)
	req := httptest.NewRequest(http.MethodGet, "/api/custom/storage/summary", nil)
	req.RemoteAddr = "192.168.1.50:41234"
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote /api/custom/storage/summary, got %d", rec.Code)
	}
}

func TestDedicatedLanTLSPortConfig(t *testing.T) {
	gw := newTestGateway(t)

	// Before enabling TLS, status must report tlsActive:false and default dedicated tlsPort
	stReq := httptest.NewRequest(http.MethodGet, "/api/gateway/status", nil)
	stReq.RemoteAddr = "127.0.0.1:54321"
	stRec := httptest.NewRecorder()
	gw.ServeHTTP(stRec, stReq)
	if !strings.Contains(stRec.Body.String(), `"tlsActive":false`) {
		t.Fatalf("expected tlsActive:false before enabling TLS, got %s", stRec.Body.String())
	}

	req := httptest.NewRequest(http.MethodPost, "/api/gateway/config", strings.NewReader(`{"lanEnabled":true,"tlsEnabled":true}`))
	req.RemoteAddr = "127.0.0.1:54321"
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 updating tlsEnabled, got %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"tlsEnabled":true`) {
		t.Fatalf("expected tlsEnabled:true in config response, got %s", rec.Body.String())
	}
	if gw.desiredTLSPort() <= 0 || gw.desiredTLSPort() == gw.cfg.Port {
		t.Fatalf("expected dedicated tlsPort distinct from HTTP port, got tlsPort=%d httpPort=%d", gw.desiredTLSPort(), gw.cfg.Port)
	}
}
