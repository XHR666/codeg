package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	sessionCookieName  = "codeg_gw_session"
	rateLimitMaxFails  = 12
	rateLimitWindow    = 5 * time.Minute
	maxCookieTTL       = 7 * 24 * time.Hour
	overlayLinkTag     = `<link rel="stylesheet" href="/sidecar/overlay.css" data-codeg-sidecar="1"/>`
	gatewayVersion     = "1.0.0-go"
)

type GatewayToken struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	Prefix     string `json:"prefix"`
	HashSha256 string `json:"hashSha256"`
	CreatedAt  string `json:"createdAt"`
	ExpiresAt  string `json:"expiresAt,omitempty"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
	LastUsedIP string `json:"lastUsedIp,omitempty"`
	Revoked    bool   `json:"revoked"`
}

type PublicTokenView struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	Prefix     string `json:"prefix"`
	CreatedAt  string `json:"createdAt"`
	ExpiresAt  string `json:"expiresAt,omitempty"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
	LastUsedIP string `json:"lastUsedIp,omitempty"`
	Revoked    bool   `json:"revoked"`
	Expired    bool   `json:"expired"`
	Active     bool   `json:"active"`
}

type GatewayConfig struct {
	LanEnabled       bool           `json:"lanEnabled"`
	Port             int            `json:"port"`
	TLSEnabled       bool           `json:"tlsEnabled"`
	TLSPort          int            `json:"tlsPort,omitempty"`
	SessionSecretHex string         `json:"sessionSecretHex"`
	Tokens           []GatewayToken `json:"tokens"`
}

type RateBucket struct {
	Fails []time.Time
}

type Gateway struct {
	dataDir     string
	configPath  string
	coreAddr    string
	pluginsAddr string
	coreURL     *url.URL
	pluginsURL  *url.URL
	coreProxy   *httputil.ReverseProxy
	pluginProxy *httputil.ReverseProxy

	mu          sync.RWMutex
	cfg         GatewayConfig
	masterToken string
	masterRead  time.Time

	rlMu        sync.Mutex
	rateBuckets map[string]*RateBucket
	rlBlocked   atomic.Int64

	wsMu     sync.Mutex
	wsByTok  map[string]map[net.Conn]struct{}
	wsTotal  atomic.Int64

	srvMu               sync.Mutex
	activeSrv           *http.Server
	activeBind          string
	activeSinglePortTLS bool
	activeTLSSrv        *http.Server
	activeTLSBind       string
	rebindCh            chan struct{}
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func randomToken() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return "cgw_" + base64.RawURLEncoding.EncodeToString(b)
}

func sha256Hex(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func isLoopbackIP(ipStr string) bool {
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}
	return ip.IsLoopback()
}

func isHTTPSRequest(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

// pqTLSConfig enforces TLS 1.3 with Go 1.24 native post-quantum hybrid key
// exchange (ML-KEM-768 + X25519, RFC/IETF X25519MLKEM768), falling back only
// to classical X25519 if the peer does not yet advertise ML-KEM-768.
func pqTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{
			tls.X25519MLKEM768,
			tls.X25519,
		},
	}
}

func loadOrCreateSelfSignedCert(dataDir string) (tls.Certificate, error) {
	tlsDir := filepath.Join(dataDir, "tls")
	if err := os.MkdirAll(tlsDir, 0o700); err != nil {
		return tls.Certificate{}, err
	}
	certPath := filepath.Join(tlsDir, "gateway.crt")
	keyPath := filepath.Join(tlsDir, "gateway.key")
	if cert, err := tls.LoadX509KeyPair(certPath, keyPath); err == nil {
		return cert, nil
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return tls.Certificate{}, err
	}
	ips := []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")}
	for _, s := range listLanIPs() {
		if ip := net.ParseIP(s); ip != nil {
			ips = append(ips, ip)
		}
	}
	tmpl := x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "codeg-gateway"},
		NotBefore:    time.Now().Add(-1 * time.Hour),
		NotAfter:     time.Now().Add(365 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost"},
		IPAddresses:  ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		return tls.Certificate{}, err
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(certPEM, keyPEM)
}

func writeSecurityHeaders(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
	if !isLoopbackRequest(r) {
		h.Set("X-Robots-Tag", "noindex, nofollow, noarchive")
	}
	if isHTTPSRequest(r) {
		h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
}

// writeBareUnauthorized returns a minimal fail-closed error with zero HTML,
// zero app fingerprinting, and zero asset exposure (modeled on strict tunnel
// origin gating).
func writeBareUnauthorized(w http.ResponseWriter, status int) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write([]byte("授权失败 / Unauthorized\n缺少或无效的访问令牌。\n"))
}

func hasReverseProxyHeaders(r *http.Request) bool {
	return strings.TrimSpace(r.Header.Get("CF-Connecting-IP")) != "" ||
		strings.TrimSpace(r.Header.Get("CF-Ray")) != "" ||
		strings.TrimSpace(r.Header.Get("X-Forwarded-For")) != "" ||
		strings.TrimSpace(r.Header.Get("X-Real-IP")) != ""
}

// isAllowedWSOrigin defends against Cross-Site WebSocket Hijacking (CSWSH).
// Non-browser clients without an Origin header are allowed; browser upgrades
// must match the request Host (or X-Forwarded-Host behind a proxy).
func isAllowedWSOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	expectedHost := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
	if expectedHost != "" {
		if idx := strings.IndexByte(expectedHost, ','); idx >= 0 {
			expectedHost = strings.TrimSpace(expectedHost[:idx])
		}
	} else {
		expectedHost = strings.TrimSpace(r.Host)
	}
	if expectedHost == "" {
		return false
	}
	if strings.EqualFold(u.Host, expectedHost) {
		return true
	}
	// Strip default port if one side omits :80 / :443
	stripDefaultPort := func(h string) string {
		host, port, err := net.SplitHostPort(h)
		if err != nil {
			return strings.ToLower(h)
		}
		if port == "80" || port == "443" {
			return strings.ToLower(host)
		}
		return strings.ToLower(h)
	}
	if stripDefaultPort(u.Host) == stripDefaultPort(expectedHost) {
		return true
	}
	// Permit localhost <-> 127.0.0.1 loopback equivalents on direct loopback requests
	if isLoopbackRequest(r) {
		oh := strings.ToLower(u.Hostname())
		if oh == "localhost" || isLoopbackIP(oh) {
			eh := expectedHost
			if h, _, err := net.SplitHostPort(expectedHost); err == nil {
				eh = h
			}
			eh = strings.ToLower(eh)
			if eh == "localhost" || isLoopbackIP(eh) {
				return true
			}
		}
	}
	return false
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	// When traffic arrives via a local reverse proxy / Cloudflare Tunnel on loopback,
	// extract the real remote IP for rate-limiting and audit logging.
	if isLoopbackIP(host) {
		if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" {
			return cf
		}
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if first != "" {
				return first
			}
		}
		if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
			return xr
		}
	}
	return host
}

func isLoopbackRequest(r *http.Request) bool {
	// Traffic forwarded from Cloudflare Tunnel or another reverse proxy on 127.0.0.1
	// is remote traffic and MUST authenticate with a valid token / session cookie.
	if hasReverseProxyHeaders(r) {
		return false
	}
	return isLoopbackIP(clientIP(r))
}

func listLanIPs() []string {
	var ips []string
	ifaces, err := net.Interfaces()
	if err != nil {
		return ips
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			v4 := ip.To4()
			if v4 != nil {
				ips = append(ips, v4.String())
			}
		}
	}
	return ips
}

func newGateway() (*Gateway, error) {
	home, _ := os.UserHomeDir()
	dataDir := envOr("CODEG_DATA_DIR", filepath.Join(home, ".local", "share", "codeg"))
	_ = os.MkdirAll(dataDir, 0o700)

	port, _ := strconv.Atoi(envOr("CODEG_PUBLIC_PORT", envOr("CODEG_PORT", "3088")))
	if port <= 0 || port > 65535 {
		port = 3088
	}
	coreHost := envOr("CODEG_UPSTREAM_HOST", "127.0.0.1")
	corePort := envOr("CODEG_UPSTREAM_PORT", "13088")
	pluginsHost := envOr("CODEG_PLUGINS_HOST", "127.0.0.1")
	pluginsPort := envOr("CODEG_PLUGINS_PORT", "13089")

	coreAddr := net.JoinHostPort(coreHost, corePort)
	pluginsAddr := net.JoinHostPort(pluginsHost, pluginsPort)
	coreURL, err := url.Parse("http://" + coreAddr)
	if err != nil {
		return nil, err
	}
	pluginsURL, err := url.Parse("http://" + pluginsAddr)
	if err != nil {
		return nil, err
	}

	g := &Gateway{
		dataDir:     dataDir,
		configPath:  filepath.Join(dataDir, "gateway-config.json"),
		coreAddr:    coreAddr,
		pluginsAddr: pluginsAddr,
		coreURL:     coreURL,
		pluginsURL:  pluginsURL,
		rateBuckets: make(map[string]*RateBucket),
		wsByTok:     make(map[string]map[net.Conn]struct{}),
		rebindCh:    make(chan struct{}, 4),
	}

	if err := g.loadOrInitConfig(port); err != nil {
		return nil, err
	}

	g.pluginProxy = httputil.NewSingleHostReverseProxy(pluginsURL)
	g.pluginProxy.FlushInterval = -1
	g.pluginProxy.Transport = &http.Transport{TLSClientConfig: pqTLSConfig()}
	g.pluginProxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":    false,
			"error": "codeg-plugins service unavailable",
		})
	}

	g.coreProxy = httputil.NewSingleHostReverseProxy(coreURL)
	g.coreProxy.FlushInterval = -1
	g.coreProxy.Transport = &http.Transport{TLSClientConfig: pqTLSConfig()}
	g.coreProxy.ModifyResponse = func(resp *http.Response) error {
		if resp.StatusCode != http.StatusOK {
			return nil
		}
		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if !strings.Contains(ct, "text/html") {
			return nil
		}
		if resp.Header.Get("Content-Encoding") != "" {
			return nil
		}
		raw, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			return err
		}
		if !bytes.Contains(raw, []byte("data-codeg-sidecar=")) {
			if idx := bytes.Index(raw, []byte("</head>")); idx >= 0 {
				var buf bytes.Buffer
				buf.Grow(len(raw) + len(overlayLinkTag))
				buf.Write(raw[:idx])
				buf.WriteString(overlayLinkTag)
				buf.Write(raw[idx:])
				raw = buf.Bytes()
			} else {
				raw = append([]byte(overlayLinkTag), raw...)
			}
		}
		resp.Body = io.NopCloser(bytes.NewReader(raw))
		resp.ContentLength = int64(len(raw))
		resp.Header.Set("Content-Length", strconv.Itoa(len(raw)))
		resp.Header.Del("Transfer-Encoding")
		return nil
	}
	g.coreProxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = fmt.Fprintf(w, "codeg-server upstream unavailable: %v", err)
	}

	return g, nil
}

func (g *Gateway) loadOrInitConfig(defaultPort int) error {
	g.mu.Lock()
	defer g.mu.Unlock()

	if raw, err := os.ReadFile(g.configPath); err == nil {
		if err := json.Unmarshal(raw, &g.cfg); err == nil {
			if g.cfg.Port <= 0 {
				g.cfg.Port = defaultPort
			}
			if len(g.cfg.SessionSecretHex) < 32 {
				g.cfg.SessionSecretHex = randomHex(32)
				_ = g.saveConfigLocked()
			}
			return nil
		}
	}

	// Default: loopback-only (safe default), explicit opt-in for LAN
	hostEnv := strings.TrimSpace(os.Getenv("CODEG_PUBLIC_HOST"))
	lanInit := hostEnv == "0.0.0.0" || hostEnv == "::"
	g.cfg = GatewayConfig{
		LanEnabled:       lanInit,
		Port:             defaultPort,
		SessionSecretHex: randomHex(32),
		Tokens:           []GatewayToken{},
	}
	return g.saveConfigLocked()
}

func (g *Gateway) saveConfigLocked() error {
	raw, err := json.MarshalIndent(g.cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := g.configPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, g.configPath)
}

func (g *Gateway) getMasterToken() string {
	g.mu.RLock()
	tok := g.masterToken
	readAt := g.masterRead
	g.mu.RUnlock()
	if tok != "" && time.Since(readAt) < 30*time.Second {
		return tok
	}

	if envTok := strings.TrimSpace(os.Getenv("CODEG_TOKEN")); envTok != "" {
		g.mu.Lock()
		g.masterToken = envTok
		g.masterRead = time.Now()
		g.mu.Unlock()
		return envTok
	}

	dbPath := filepath.Join(g.dataDir, "codeg.db")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "sqlite3", dbPath,
		"SELECT value FROM app_metadata WHERE key='web_service_token';").Output()
	if err == nil {
		v := strings.TrimSpace(string(out))
		if v != "" {
			g.mu.Lock()
			g.masterToken = v
			g.masterRead = time.Now()
			g.mu.Unlock()
			return v
		}
	}
	return tok
}

func (g *Gateway) checkRateLimited(ip string) bool {
	if isLoopbackIP(ip) {
		return false
	}
	g.rlMu.Lock()
	defer g.rlMu.Unlock()
	b, ok := g.rateBuckets[ip]
	if !ok {
		return false
	}
	cutoff := time.Now().Add(-rateLimitWindow)
	kept := b.Fails[:0]
	for _, ts := range b.Fails {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	b.Fails = kept
	if len(kept) >= rateLimitMaxFails {
		g.rlBlocked.Add(1)
		return true
	}
	return false
}

func (g *Gateway) recordAuthFail(ip string) {
	if isLoopbackIP(ip) {
		return
	}
	g.rlMu.Lock()
	defer g.rlMu.Unlock()
	b, ok := g.rateBuckets[ip]
	if !ok {
		b = &RateBucket{}
		g.rateBuckets[ip] = b
	}
	b.Fails = append(b.Fails, time.Now())
}

func isTokenExpired(t GatewayToken, now time.Time) bool {
	if t.ExpiresAt == "" {
		return false
	}
	exp, err := time.Parse(time.RFC3339, t.ExpiresAt)
	if err != nil {
		return true
	}
	return now.After(exp)
}

// validateRawToken checks a raw token against issued sub-tokens (and optionally master token).
// Returns (tokenID, isMaster, expiryTime, ok).
func (g *Gateway) validateRawToken(raw string, ip string, allowMaster bool) (string, bool, time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false, time.Time{}, false
	}
	now := time.Now()

	if allowMaster {
		master := g.getMasterToken()
		if master != "" && subtle.ConstantTimeCompare([]byte(raw), []byte(master)) == 1 {
			return "master", true, now.Add(maxCookieTTL), true
		}
	}

	sum := sha256Hex(raw)
	g.mu.Lock()
	defer g.mu.Unlock()
	for i := range g.cfg.Tokens {
		t := &g.cfg.Tokens[i]
		if t.Revoked || isTokenExpired(*t, now) {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(sum), []byte(t.HashSha256)) == 1 {
			t.LastUsedAt = now.UTC().Format(time.RFC3339)
			t.LastUsedIP = ip
			_ = g.saveConfigLocked()
			exp := now.Add(maxCookieTTL)
			if t.ExpiresAt != "" {
				if parsed, err := time.Parse(time.RFC3339, t.ExpiresAt); err == nil && parsed.Before(exp) {
					exp = parsed
				}
			}
			return t.ID, false, exp, true
		}
	}
	return "", false, time.Time{}, false
}

func (g *Gateway) signSession(tokenID string, expUnix int64) string {
	g.mu.RLock()
	secret := g.cfg.SessionSecretHex
	g.mu.RUnlock()
	payload := fmt.Sprintf("%s.%d", tokenID, expUnix)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	sig := hex.EncodeToString(mac.Sum(nil))
	return payload + "." + sig
}

func (g *Gateway) verifySessionCookie(val string) (string, bool, bool) {
	parts := strings.Split(val, ".")
	if len(parts) != 3 {
		return "", false, false
	}
	tokenID := parts[0]
	expUnix, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return "", false, false
	}
	if time.Now().Unix() > expUnix {
		return "", false, false
	}
	expected := g.signSession(tokenID, expUnix)
	if subtle.ConstantTimeCompare([]byte(val), []byte(expected)) != 1 {
		return "", false, false
	}
	if tokenID == "master" {
		return "master", true, true
	}
	now := time.Now()
	g.mu.RLock()
	defer g.mu.RUnlock()
	for _, t := range g.cfg.Tokens {
		if t.ID == tokenID {
			if t.Revoked || isTokenExpired(t, now) {
				return "", false, false
			}
			return tokenID, false, true
		}
	}
	return "", false, false
}

func (g *Gateway) setSessionCookie(w http.ResponseWriter, r *http.Request, tokenID string, exp time.Time) {
	maxAge := int(time.Until(exp).Seconds())
	if maxAge < 60 {
		maxAge = 60
	}
	val := g.signSession(tokenID, exp.Unix())
	isHTTPS := strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") || r.TLS != nil
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    val,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   isHTTPS,
		SameSite: http.SameSiteLaxMode,
	})
}

func extractBearer(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

// isAdminRequest authorizes gateway management endpoints (/api/gateway/config, /tokens).
// Allowed ONLY from loopback OR with valid master Bearer token (never from a LAN sub-token).
func (g *Gateway) isAdminRequest(r *http.Request) bool {
	if isLoopbackRequest(r) {
		return true
	}
	if bearer := extractBearer(r); bearer != "" {
		master := g.getMasterToken()
		if master != "" && subtle.ConstantTimeCompare([]byte(bearer), []byte(master)) == 1 {
			return true
		}
	}
	if c, err := r.Cookie(sessionCookieName); err == nil {
		if _, isMaster, ok := g.verifySessionCookie(c.Value); ok && isMaster {
			return true
		}
	}
	return false
}

// authenticateRequest checks session cookie or Bearer token.
// Returns (tokenID, isSubToken, authenticated).
func (g *Gateway) authenticateRequest(r *http.Request) (string, bool, bool) {
	ip := clientIP(r)
	if c, err := r.Cookie(sessionCookieName); err == nil {
		if tid, isMaster, ok := g.verifySessionCookie(c.Value); ok {
			return tid, !isMaster, true
		}
	}
	if bearer := extractBearer(r); bearer != "" {
		if tid, isMaster, _, ok := g.validateRawToken(bearer, ip, true); ok {
			return tid, !isMaster, true
		}
	}
	return "", false, false
}

func (g *Gateway) trackWS(tokenID string, conn net.Conn) {
	g.wsMu.Lock()
	if g.wsByTok[tokenID] == nil {
		g.wsByTok[tokenID] = make(map[net.Conn]struct{})
	}
	g.wsByTok[tokenID][conn] = struct{}{}
	g.wsMu.Unlock()
	g.wsTotal.Add(1)
}

func (g *Gateway) untrackWS(tokenID string, conn net.Conn) {
	g.wsMu.Lock()
	if m := g.wsByTok[tokenID]; m != nil {
		delete(m, conn)
		if len(m) == 0 {
			delete(g.wsByTok, tokenID)
		}
	}
	g.wsMu.Unlock()
	g.wsTotal.Add(-1)
}

func (g *Gateway) kickWSForToken(tokenID string) int {
	g.wsMu.Lock()
	var conns []net.Conn
	if tokenID == "*" {
		for k, m := range g.wsByTok {
			if k == "master" || k == "loopback" {
				continue
			}
			for c := range m {
				conns = append(conns, c)
			}
			delete(g.wsByTok, k)
		}
	} else if m := g.wsByTok[tokenID]; m != nil {
		for c := range m {
			conns = append(conns, c)
		}
		delete(g.wsByTok, tokenID)
	}
	g.wsMu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
	return len(conns)
}

func probeTCP(addr string) bool {
	c, err := net.DialTimeout("tcp", addr, 400*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (g *Gateway) handleGatewayAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path

	// Health endpoint (loopback or authenticated; bare 403 fail-closed over proxy)
	if path == "/api/gateway/health" && r.Method == http.MethodGet {
		if !isLoopbackRequest(r) {
			if _, _, authed := g.authenticateRequest(r); !authed {
				if hasReverseProxyHeaders(r) {
					writeBareUnauthorized(w, http.StatusForbidden)
				} else {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "Unauthorized"})
				}
				return
			}
		}
		g.mu.RLock()
		lanOn := g.cfg.LanEnabled
		port := g.cfg.Port
		g.mu.RUnlock()
		g.srvMu.Lock()
		bind := g.activeBind
		g.srvMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":               true,
			"mode":             "codeg-gateway-go",
			"version":          gatewayVersion,
			"lanEnabled":       lanOn,
			"bindAddr":         bind,
			"port":             port,
			"coreUp":           probeTCP(g.coreAddr),
			"pluginsUp":        probeTCP(g.pluginsAddr),
			"activeWs":         g.wsTotal.Load(),
			"rateLimitBlocked": g.rlBlocked.Load(),
		})
		return
	}

	// Token login form submission (allowed from direct LAN with rate limiting;
	// strict fail-closed bare 403 over reverse proxies / Cloudflare so no JSON
	// schema or gateway endpoint fingerprint is exposed).
	if path == "/api/gateway/login" && r.Method == http.MethodPost {
		if hasReverseProxyHeaders(r) {
			writeBareUnauthorized(w, http.StatusForbidden)
			return
		}
		ip := clientIP(r)
		if g.checkRateLimited(ip) {
			w.Header().Set("Retry-After", "300")
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"ok":    false,
				"error": "Too many invalid attempts. Please retry in 5 minutes.",
			})
			return
		}
		var body struct {
			Token string `json:"token"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid json"})
			return
		}
		tid, _, exp, ok := g.validateRawToken(body.Token, ip, true)
		if !ok {
			g.recordAuthFail(ip)
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "Invalid or expired access token"})
			return
		}
		g.setSessionCookie(w, r, tid, exp)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tokenId": tid})
		return
	}

	if path == "/api/gateway/logout" && r.Method == http.MethodPost {
		http.SetCookie(w, &http.Cookie{
			Name:     sessionCookieName,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   isHTTPSRequest(r),
			SameSite: http.SameSiteLaxMode,
		})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}

	// All management routes below require admin privilege (loopback or master token)
	if !g.isAdminRequest(r) {
		if hasReverseProxyHeaders(r) {
			writeBareUnauthorized(w, http.StatusForbidden)
			return
		}
		writeJSON(w, http.StatusForbidden, map[string]any{
			"ok":    false,
			"error": "Gateway management is restricted to the host machine or master token",
		})
		return
	}

	if path == "/api/gateway/status" && r.Method == http.MethodGet {
		now := time.Now()
		g.mu.RLock()
		lanOn := g.cfg.LanEnabled
		port := g.cfg.Port
		tlsCfgEnabled := g.cfg.TLSEnabled
		views := make([]PublicTokenView, 0, len(g.cfg.Tokens))
		for _, t := range g.cfg.Tokens {
			exp := isTokenExpired(t, now)
			views = append(views, PublicTokenView{
				ID:         t.ID,
				Label:      t.Label,
				Prefix:     t.Prefix,
				CreatedAt:  t.CreatedAt,
				ExpiresAt:  t.ExpiresAt,
				LastUsedAt: t.LastUsedAt,
				LastUsedIP: t.LastUsedIP,
				Revoked:    t.Revoked,
				Expired:    exp,
				Active:     !t.Revoked && !exp,
			})
		}
		g.mu.RUnlock()

		g.srvMu.Lock()
		bind := g.activeBind
		tlsBind := g.activeTLSBind
		singlePortTLS := g.activeSinglePortTLS
		dedicatedTLS := g.activeTLSSrv != nil
		g.srvMu.Unlock()

		envSinglePortTLS := os.Getenv("CODEG_ENABLE_TLS") == "1" ||
			(strings.TrimSpace(os.Getenv("CODEG_TLS_CERT")) != "" && strings.TrimSpace(os.Getenv("CODEG_TLS_KEY")) != "" && os.Getenv("CODEG_TLS_DEDICATED") != "1")
		tlsActive := singlePortTLS || dedicatedTLS
		effectiveTLSPort := g.desiredTLSPort()
		if singlePortTLS {
			effectiveTLSPort = port
			tlsBind = bind
		}

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                     true,
			"lanEnabled":             lanOn,
			"bindAddr":               bind,
			"port":                   port,
			"lanIps":                 listLanIPs(),
			"tokens":                 views,
			"activeWs":               g.wsTotal.Load(),
			"rateLimitBlocked":       g.rlBlocked.Load(),
			"pluginsUp":              probeTCP(g.pluginsAddr),
			"coreUp":                 probeTCP(g.coreAddr),
			"tlsEnabled":             tlsCfgEnabled || envSinglePortTLS,
			"tlsActive":              tlsActive,
			"tlsPort":                effectiveTLSPort,
			"tlsBindAddr":            tlsBind,
			"tlsMinVersion":          "TLSv1.3",
			"tlsPqMode":              "X25519MLKEM768+X25519",
			"strictTunnelFailClosed": true,
			"wsOriginGuard":          true,
		})
		return
	}

	if path == "/api/gateway/config" && r.Method == http.MethodPost {
		var body struct {
			LanEnabled *bool `json:"lanEnabled"`
			TLSEnabled *bool `json:"tlsEnabled"`
			TLSPort    *int  `json:"tlsPort"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid json"})
			return
		}
		changed := false
		g.mu.Lock()
		if body.LanEnabled != nil && g.cfg.LanEnabled != *body.LanEnabled {
			g.cfg.LanEnabled = *body.LanEnabled
			changed = true
		}
		if body.TLSEnabled != nil && g.cfg.TLSEnabled != *body.TLSEnabled {
			g.cfg.TLSEnabled = *body.TLSEnabled
			changed = true
		}
		if body.TLSPort != nil {
			p := *body.TLSPort
			if p < 1024 || p > 65535 || p == g.cfg.Port {
				g.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid tlsPort (must be 1024..65535 and distinct from HTTP port)"})
				return
			}
			if g.cfg.TLSPort != p {
				g.cfg.TLSPort = p
				changed = true
			}
		}
		if changed {
			if err := g.saveConfigLocked(); err != nil {
				g.mu.Unlock()
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		lanOn := g.cfg.LanEnabled
		tlsOn := g.cfg.TLSEnabled
		port := g.cfg.Port
		g.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"lanEnabled": lanOn,
			"tlsEnabled": tlsOn,
			"tlsPort":    g.desiredTLSPort(),
			"port":       port,
			"lanIps":     listLanIPs(),
			"rebound":    changed,
		})
		if changed {
			// Rebind listener asynchronously so the HTTP 200 response flushes cleanly first
			go func() {
				time.Sleep(80 * time.Millisecond)
				select {
				case g.rebindCh <- struct{}{}:
				default:
				}
			}()
		}
		return
	}

	if path == "/api/gateway/tokens" && r.Method == http.MethodPost {
		var body struct {
			Label       string `json:"label"`
			CustomToken string `json:"customToken"`
			TTLSeconds  int64  `json:"ttlSeconds"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid json"})
			return
		}
		label := strings.TrimSpace(body.Label)
		if label == "" {
			label = "Remote Device"
		}
		rawTok := strings.TrimSpace(body.CustomToken)
		if rawTok != "" {
			if len(rawTok) < 8 || len(rawTok) > 128 {
				writeJSON(w, http.StatusBadRequest, map[string]any{
					"ok":    false,
					"error": "Custom token must be 8–128 characters",
				})
				return
			}
		} else {
			rawTok = randomToken()
		}

		now := time.Now().UTC()
		expiresAt := ""
		if body.TTLSeconds > 0 {
			expiresAt = now.Add(time.Duration(body.TTLSeconds) * time.Second).Format(time.RFC3339)
		}
		prefix := rawTok
		if len(prefix) > 10 {
			prefix = prefix[:10] + "…"
		}
		entry := GatewayToken{
			ID:         "tok_" + randomHex(6),
			Label:      label,
			Prefix:     prefix,
			HashSha256: sha256Hex(rawTok),
			CreatedAt:  now.Format(time.RFC3339),
			ExpiresAt:  expiresAt,
			Revoked:    false,
		}

		g.mu.Lock()
		g.cfg.Tokens = append([]GatewayToken{entry}, g.cfg.Tokens...)
		if err := g.saveConfigLocked(); err != nil {
			g.mu.Unlock()
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		port := g.cfg.Port
		g.mu.Unlock()

		ips := listLanIPs()
		urls := make([]string, 0, len(ips)+1)
		for _, ip := range ips {
			urls = append(urls, fmt.Sprintf("http://%s:%d/?token=%s", ip, port, url.QueryEscape(rawTok)))
		}
		urls = append(urls, fmt.Sprintf("http://127.0.0.1:%d/?token=%s", port, url.QueryEscape(rawTok)))

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    true,
			"token": rawTok, // shown ONCE at creation; only SHA-256 hash is stored
			"item": PublicTokenView{
				ID:        entry.ID,
				Label:     entry.Label,
				Prefix:    entry.Prefix,
				CreatedAt: entry.CreatedAt,
				ExpiresAt: entry.ExpiresAt,
				Revoked:   false,
				Expired:   false,
				Active:    true,
			},
			"directUrls": urls,
		})
		return
	}

	if path == "/api/gateway/tokens/revoke-all" && r.Method == http.MethodPost {
		g.mu.Lock()
		for i := range g.cfg.Tokens {
			g.cfg.Tokens[i].Revoked = true
		}
		_ = g.saveConfigLocked()
		g.mu.Unlock()
		kicked := g.kickWSForToken("*")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "kickedWs": kicked})
		return
	}

	if strings.HasPrefix(path, "/api/gateway/tokens/") && r.Method == http.MethodDelete {
		id := strings.TrimPrefix(path, "/api/gateway/tokens/")
		found := false
		g.mu.Lock()
		for i := range g.cfg.Tokens {
			if g.cfg.Tokens[i].ID == id {
				g.cfg.Tokens[i].Revoked = true
				found = true
				break
			}
		}
		if found {
			_ = g.saveConfigLocked()
		}
		g.mu.Unlock()
		if !found {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "token not found"})
			return
		}
		kicked := g.kickWSForToken(id)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "kickedWs": kicked})
		return
	}

	writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "unknown gateway endpoint"})
}

func renderLoginPage(w http.ResponseWriter, errMsg string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	errHtml := ""
	if errMsg != "" {
		errHtml = `<p class="err">` + errMsg + `</p>`
	}
	_, _ = fmt.Fprintf(w, `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<title>Codeg 安全网关验证</title>
<style>
  :root{color-scheme:dark light}
  body{margin:0;min-height:100dvh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#f4f4f5;padding:20px}
  .card{width:100%%;max-width:380px;background:#18181b;border:1px solid #27272a;border-radius:16px;padding:24px;box-shadow:0 16px 40px rgba(0,0,0,.4)}
  h1{margin:0 0 8px;font-size:18px;font-weight:600}
  p.sub{margin:0 0 18px;font-size:13px;color:#a1a1aa;line-height:1.5}
  input{width:100%%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #3f3f46;background:#09090b;color:#f4f4f5;font-size:14px;outline:none}
  input:focus{border-color:#3b82f6}
  button{margin-top:12px;width:100%%;padding:10px 14px;border:0;border-radius:10px;background:#3b82f6;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
  button:hover{background:#2563eb}
  .err{margin:12px 0 0;padding:8px 10px;border-radius:8px;background:rgba(239,68,68,.15);color:#fca5a5;font-size:12px}
</style>
</head>
<body>
<div class="card">
  <h1>Codeg 局域网安全验证</h1>
  <p class="sub">请输入在主机「设置 → 远程访问」生成的访问令牌，或直接打开带令牌的直达链接。验证通过后地址栏令牌将自动清除。</p>
  <form id="f">
    <input id="tok" type="password" autocomplete="current-password" placeholder="输入访问令牌 (cgw_...)" required/>
    <button type="submit">验证并进入工作台</button>
    %s
    <p id="msg" class="err" style="display:none"></p>
  </form>
</div>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('msg');
  msg.style.display = 'none';
  const tok = document.getElementById('tok').value.trim();
  const res = await fetch('/api/gateway/login', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({token: tok})
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.ok) {
    location.replace('/');
  } else {
    msg.textContent = data.error || '令牌无效或已过期';
    msg.style.display = 'block';
  }
});
</script>
</body>
</html>`, errHtml)
}

func isWebSocketUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket") &&
		strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade")
}

func (g *Gateway) proxyWebSocket(w http.ResponseWriter, r *http.Request, tokenID string, injectMaster bool) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	upstreamConn, err := net.DialTimeout("tcp", g.coreAddr, 5*time.Second)
	if err != nil {
		http.Error(w, "upstream websocket unavailable", http.StatusBadGateway)
		return
	}
	clientConn, clientBuf, err := hj.Hijack()
	if err != nil {
		_ = upstreamConn.Close()
		return
	}

	g.trackWS(tokenID, clientConn)
	defer func() {
		g.untrackWS(tokenID, clientConn)
		_ = clientConn.Close()
		_ = upstreamConn.Close()
	}()

	// Rewrite request headers for loopback upstream; isolate master token to loopback only
	outReq := r.Clone(r.Context())
	if injectMaster {
		if master := g.getMasterToken(); master != "" {
			outReq.Header.Set("Authorization", "Bearer "+master)
		}
	}
	if err := outReq.Write(upstreamConn); err != nil {
		return
	}

	errCh := make(chan error, 2)
	go func() {
		var err error
		if clientBuf.Reader.Buffered() > 0 {
			_, err = io.Copy(upstreamConn, clientBuf)
		} else {
			_, err = io.Copy(upstreamConn, clientConn)
		}
		errCh <- err
	}()
	go func() {
		_, err := io.Copy(clientConn, upstreamConn)
		errCh <- err
	}()
	<-errCh
}

func isPluginRoute(method, path string) bool {
	if strings.HasPrefix(path, "/api/mpkg-wallpaper/") ||
		path == "/api/mpkg-wallpaper" ||
		strings.HasPrefix(path, "/webloader") ||
		strings.HasPrefix(path, "/shaders/") ||
		strings.HasPrefix(path, "/weassist") ||
		strings.HasPrefix(path, "/sidecar/") ||
		strings.HasPrefix(path, "/api/custom/") {
		return true
	}
	if method == http.MethodPost &&
		(path == "/api/usage_limits_snapshot" || path == "/api/usage_limits_refresh") {
		return true
	}
	return false
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	writeSecurityHeaders(w, r)
	path := r.URL.Path
	ip := clientIP(r)
	loopback := isLoopbackRequest(r)
	viaProxy := hasReverseProxyHeaders(r)

	// 1. Gateway native API
	if strings.HasPrefix(path, "/api/gateway/") {
		g.handleGatewayAPI(w, r)
		return
	}

	// 1b. Cloudflare Tunnel, Installer & Storage admin control endpoints are strictly loopback/master-token only
	if strings.HasPrefix(path, "/api/custom/cloudflare/") || path == "/api/custom/cloudflare" ||
		strings.HasPrefix(path, "/api/custom/installer/") || path == "/api/custom/installer" ||
		strings.HasPrefix(path, "/api/custom/storage/") || path == "/api/custom/storage" {
		if !g.isAdminRequest(r) {
			if viaProxy {
				writeBareUnauthorized(w, http.StatusForbidden)
				return
			}
			writeJSON(w, http.StatusForbidden, map[string]any{
				"ok":    false,
				"error": "Restricted to localhost (127.0.0.1) or master token",
			})
			return
		}
		g.pluginProxy.ServeHTTP(w, r)
		return
	}

	// 2. URL ?token=... zero-leak auto-login (GET pages only; never applies to /api/wallpaper/stream?token=...)
	if r.Method == http.MethodGet &&
		!strings.HasPrefix(path, "/api/") &&
		!strings.HasPrefix(path, "/ws/") &&
		r.URL.Query().Get("token") != "" {
		if g.checkRateLimited(ip) {
			w.Header().Set("Retry-After", "300")
			if viaProxy {
				writeBareUnauthorized(w, http.StatusTooManyRequests)
			} else {
				renderLoginPage(w, "尝试次数过多，请 5 分钟后再试。")
			}
			return
		}
		rawTok := r.URL.Query().Get("token")
		tid, _, exp, ok := g.validateRawToken(rawTok, ip, true)
		if !ok {
			g.recordAuthFail(ip)
			if viaProxy {
				writeBareUnauthorized(w, http.StatusForbidden)
			} else {
				renderLoginPage(w, "链接中的访问令牌无效、已过期或已被吊销。")
			}
			return
		}
		g.setSessionCookie(w, r, tid, exp)
		// Strip ?token= via 302 redirect so it never remains in browser address bar, history, or Referer
		cleanURL := *r.URL
		q := cleanURL.Query()
		q.Del("token")
		cleanURL.RawQuery = q.Encode()
		target := cleanURL.RequestURI()
		if target == "" {
			target = "/"
		}
		http.Redirect(w, r, target, http.StatusFound)
		return
	}

	// 3. Authentication check (strict fail-closed bare 403 over Cloudflare / reverse proxies!)
	tokenID, isSubToken, authed := g.authenticateRequest(r)
	if !loopback && !authed {
		if g.checkRateLimited(ip) {
			w.Header().Set("Retry-After", "300")
			writeBareUnauthorized(w, http.StatusTooManyRequests)
			return
		}
		if extractBearer(r) != "" {
			g.recordAuthFail(ip)
		}
		if viaProxy {
			writeBareUnauthorized(w, http.StatusForbidden)
			return
		}
		if strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/ws/") || isWebSocketUpgrade(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"ok":    false,
				"error": "Authentication required",
			})
			return
		}
		renderLoginPage(w, "")
		return
	}
	if loopback && tokenID == "" {
		tokenID = "loopback"
	}

	// 4. WebSocket Upgrade -> Origin CSRF guard + direct raw TCP pipe to codeg-server (zero-drop when plugins reload!)
	loopbackWallpaperGet := loopback && r.Method == http.MethodGet && strings.HasPrefix(path, "/api/wallpaper/") && extractBearer(r) == "" && r.URL.Query().Get("token") == ""
	needMasterInject := isSubToken || (authed && extractBearer(r) == "") || loopbackWallpaperGet
	if isWebSocketUpgrade(r) {
		if !isAllowedWSOrigin(r) {
			if viaProxy {
				writeBareUnauthorized(w, http.StatusForbidden)
			} else {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "WebSocket Origin mismatch"})
			}
			return
		}
		g.proxyWebSocket(w, r, tokenID, needMasterInject)
		return
	}

	// 5. Inject master token ONLY on internal loopback hop for cookie/sub-token sessions (master token isolation!)
	if needMasterInject {
		if master := g.getMasterToken(); master != "" {
			r.Header.Set("Authorization", "Bearer "+master)
		}
	}

	// 6. Route to Node 24 Plugins Microservice (:13089) vs Rust Core (:13088)
	if isPluginRoute(r.Method, path) {
		g.pluginProxy.ServeHTTP(w, r)
		return
	}

	// For HTML pages, strip accept-encoding over loopback so ModifyResponse can cleanly inject overlay.css
	if r.Method == http.MethodGet &&
		!strings.HasPrefix(path, "/api/") &&
		!strings.HasPrefix(path, "/_next/") {
		r.Header.Del("Accept-Encoding")
	}
	g.coreProxy.ServeHTTP(w, r)
}

func (g *Gateway) desiredBindAddr() string {
	g.mu.RLock()
	lan := g.cfg.LanEnabled
	port := g.cfg.Port
	g.mu.RUnlock()
	if lan {
		return fmt.Sprintf("0.0.0.0:%d", port)
	}
	return fmt.Sprintf("127.0.0.1:%d", port)
}

func (g *Gateway) desiredTLSPort() int {
	if raw := strings.TrimSpace(os.Getenv("CODEG_TLS_PORT")); raw != "" {
		if p, err := strconv.Atoi(raw); err == nil && p >= 1024 && p <= 65535 {
			return p
		}
	}
	g.mu.RLock()
	tp := g.cfg.TLSPort
	port := g.cfg.Port
	g.mu.RUnlock()
	if tp >= 1024 && tp <= 65535 && tp != port {
		return tp
	}
	candidate := port + 355 // e.g. 3088 -> 3443
	if candidate > 65535 {
		candidate = 3443
	}
	return candidate
}

func (g *Gateway) desiredTLSBindAddr() string {
	g.mu.RLock()
	lan := g.cfg.LanEnabled
	tlsOn := g.cfg.TLSEnabled
	g.mu.RUnlock()
	if !tlsOn {
		return ""
	}
	tp := g.desiredTLSPort()
	if lan {
		return fmt.Sprintf("0.0.0.0:%d", tp)
	}
	return fmt.Sprintf("127.0.0.1:%d", tp)
}

func (g *Gateway) loadTLSServerConfig() (*tls.Config, error) {
	certFile := strings.TrimSpace(os.Getenv("CODEG_TLS_CERT"))
	keyFile := strings.TrimSpace(os.Getenv("CODEG_TLS_KEY"))
	var (
		cert tls.Certificate
		err  error
	)
	if certFile != "" && keyFile != "" {
		cert, err = tls.LoadX509KeyPair(certFile, keyFile)
	} else {
		cert, err = loadOrCreateSelfSignedCert(g.dataDir)
	}
	if err != nil {
		return nil, err
	}
	cfg := pqTLSConfig()
	cfg.Certificates = []tls.Certificate{cert}
	return cfg, nil
}

func (g *Gateway) startListener() (*http.Server, error) {
	bind := g.desiredBindAddr()
	ln, err := net.Listen("tcp", bind)
	if err != nil {
		return nil, err
	}

	scheme := "http"
	certFile := strings.TrimSpace(os.Getenv("CODEG_TLS_CERT"))
	keyFile := strings.TrimSpace(os.Getenv("CODEG_TLS_KEY"))
	singlePortTLS := os.Getenv("CODEG_ENABLE_TLS") == "1" || (certFile != "" && keyFile != "" && os.Getenv("CODEG_TLS_DEDICATED") != "1")
	var tlsCfg *tls.Config
	if singlePortTLS {
		tlsCfg, err = g.loadTLSServerConfig()
		if err != nil {
			_ = ln.Close()
			return nil, fmt.Errorf("failed to initialize PQ TLS 1.3 cert: %w", err)
		}
		ln = tls.NewListener(ln, tlsCfg)
		scheme = "https"
	}

	srv := &http.Server{
		Handler:           g,
		ReadHeaderTimeout: 15 * time.Second,
		TLSConfig:         tlsCfg,
	}

	// Optional dedicated LAN PQ TLS 1.3 listener (keeps :3088 loopback/cloudflared safe!)
	var tlsSrv *http.Server
	var tlsBind string
	if !singlePortTLS {
		if wantTLSBind := g.desiredTLSBindAddr(); wantTLSBind != "" {
			dedCfg, err := g.loadTLSServerConfig()
			if err != nil {
				log.Printf("[codeg-gateway] WARN: dedicated PQ TLS cert init failed: %v", err)
			} else if tln, err := net.Listen("tcp", wantTLSBind); err != nil {
				log.Printf("[codeg-gateway] WARN: dedicated PQ TLS listen on %s failed: %v", wantTLSBind, err)
			} else {
				tln = tls.NewListener(tln, dedCfg)
				tlsSrv = &http.Server{
					Handler:           g,
					ReadHeaderTimeout: 15 * time.Second,
					TLSConfig:         dedCfg,
				}
				tlsBind = wantTLSBind
				log.Printf("[codeg-gateway] Listening on https://%s (dedicated PQ TLSv1.3 X25519MLKEM768+X25519)", tlsBind)
				go func(s *http.Server, l net.Listener, b string) {
					if err := s.Serve(l); err != nil && !errors.Is(err, http.ErrServerClosed) {
						log.Printf("[codeg-gateway] TLS serve error on %s: %v", b, err)
					}
				}(tlsSrv, tln, tlsBind)
			}
		}
	}

	g.srvMu.Lock()
	g.activeSrv = srv
	g.activeBind = bind
	g.activeSinglePortTLS = singlePortTLS
	g.activeTLSSrv = tlsSrv
	g.activeTLSBind = tlsBind
	g.srvMu.Unlock()

	if singlePortTLS {
		log.Printf("[codeg-gateway] Listening on %s://%s (TLSv1.3 X25519MLKEM768+X25519, core=%s, plugins=%s)", scheme, bind, g.coreAddr, g.pluginsAddr)
	} else {
		log.Printf("[codeg-gateway] Listening on %s://%s (core=%s, plugins=%s)", scheme, bind, g.coreAddr, g.pluginsAddr)
	}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("[codeg-gateway] serve error on %s: %v", bind, err)
		}
	}()
	return srv, nil
}

func (g *Gateway) shutdownActiveServers() {
	g.srvMu.Lock()
	old := g.activeSrv
	oldTLS := g.activeTLSSrv
	g.activeSrv = nil
	g.activeSinglePortTLS = false
	g.activeTLSSrv = nil
	g.activeTLSBind = ""
	g.srvMu.Unlock()

	if oldTLS != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = oldTLS.Shutdown(ctx)
		cancel()
	}
	if old != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = old.Shutdown(ctx)
		cancel()
	}
}

func main() {
	gw, err := newGateway()
	if err != nil {
		log.Fatalf("[codeg-gateway] init failed: %v", err)
	}
	if _, err := gw.startListener(); err != nil {
		log.Fatalf("[codeg-gateway] listen failed: %v", err)
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	for {
		select {
		case <-gw.rebindCh:
			gw.srvMu.Lock()
			oldBind := gw.activeBind
			oldTLSBind := gw.activeTLSBind
			gw.srvMu.Unlock()
			newBind := gw.desiredBindAddr()
			newTLSBind := gw.desiredTLSBindAddr()
			if oldBind == newBind && oldTLSBind == newTLSBind {
				continue
			}
			log.Printf("[codeg-gateway] Rebinding listener %s (tls=%q) -> %s (tls=%q)", oldBind, oldTLSBind, newBind, newTLSBind)
			gw.shutdownActiveServers()
			if _, err := gw.startListener(); err != nil {
				log.Printf("[codeg-gateway] rebind failed (%v), reverting to %s", err, oldBind)
				gw.mu.Lock()
				gw.cfg.LanEnabled = strings.HasPrefix(oldBind, "0.0.0.0")
				gw.cfg.TLSEnabled = oldTLSBind != ""
				_ = gw.saveConfigLocked()
				gw.mu.Unlock()
				_, _ = gw.startListener()
			}
		case sig := <-sigCh:
			log.Printf("[codeg-gateway] Received %s, shutting down...", sig)
			gw.shutdownActiveServers()
			return
		}
	}
}

// Keep bufio referenced cleanly if extended later
var _ = bufio.NewReader
