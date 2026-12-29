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
