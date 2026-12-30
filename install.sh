#!/usr/bin/env bash
# ============================================================================
# Codeg Linux Self-Hosted Edition Installer (arm64 / x64 / Termux proot)
#
# Installs the complete 3-process Web workbench stack:
#   - codeg-gateway (Go Edge Security & LAN Gateway) -> default port 3088
#   - codeg-server  (Rust Core + Native Wallpaper Engine) -> 127.0.0.1:13088
#   - codeg-plugins (Node.js Microservice: CLI/ACP Installer, Usage, Group Chat) -> 127.0.0.1:13089
#   - codeg-mcp, codeg-cli, codeg-web, codeg-update-web
#
# Designed for Linux arm64 / x64 servers, desktops, containers, and simulated
# Linux environments (Termux + proot-distro without systemd).
#
# Quick Install (human or AI agent):
#   curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash
#
# Non-interactive flags:
#   --port <PORT>            Public listening port (default: 3088)
#   --arch <auto|arm64|x64>  Target CPU architecture (default: auto)
#   --tag <latest|TAG>       Release tag to install (default: latest)
#   --repo <owner/repo>      GitHub repo (default: XHR666/codeg)
#   --prefix <DIR>           Install prefix (default: /usr/local, or ~/.local if non-root)
#   --data-dir <DIR>         Data directory (default: $HOME/.local/share/codeg)
#   --lan                    Enable LAN access (0.0.0.0) in gateway-config.json
#   --install-agents <LIST>  Comma-separated official CLIs to install after setup
#                            (e.g. codebuddy,codebuddy-cn,qoder,qoder-cn,muse,codex,claude,opencode,gemini)
#   --local-bundle <FILE>    Install from a local codeg-linux-<arch>.tar.gz (skip download)
#   --skip-start             Install binaries/assets without starting services
#   --help                   Show this usage message
# ============================================================================
set -euo pipefail

REPO="${CODEG_CUSTOM_REPO:-XHR666/codeg}"
TAG="${CODEG_RELEASE_TAG:-latest}"
PORT="${CODEG_PORT:-3088}"
INTERNAL_PORT="${CODEG_INTERNAL_PORT:-13088}"
PLUGINS_PORT="${CODEG_PLUGINS_PORT:-13089}"
ARCH="auto"
PREFIX=""
DATA_DIR="${CODEG_DATA_DIR:-${HOME}/.local/share/codeg}"
ENABLE_LAN="false"
INSTALL_AGENTS=""
LOCAL_BUNDLE=""
SKIP_START="false"

log()  { printf '\033[1;34m[codeg-install]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[codeg-install]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[codeg-install]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[codeg-install] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port)           PORT="${2:?missing value for --port}"; shift 2 ;;
    --arch)           ARCH="${2:?missing value for --arch}"; shift 2 ;;
    --tag)            TAG="${2:?missing value for --tag}"; shift 2 ;;
    --repo)           REPO="${2:?missing value for --repo}"; shift 2 ;;
    --prefix)         PREFIX="${2:?missing value for --prefix}"; shift 2 ;;
    --data-dir)       DATA_DIR="${2:?missing value for --data-dir}"; shift 2 ;;
    --lan)            ENABLE_LAN="true"; shift ;;
    --install-agents) INSTALL_AGENTS="${2:?missing value for --install-agents}"; shift 2 ;;
    --local-bundle)   LOCAL_BUNDLE="${2:?missing value for --local-bundle}"; shift 2 ;;
    --skip-start)     SKIP_START="true"; shift ;;
    -h|--help)        usage ;;
    *)                die "Unknown argument: $1 (use --help for usage)" ;;
  esac
done

# 1. Verify Linux OS & CPU architecture (arm64 / x64 only)
OS="$(uname -s)"
if [ "$OS" != "Linux" ]; then
  die "This customized edition supports Linux (arm64 / x64 / Termux proot) only. Detected OS: ${OS}"
fi

if [ "$ARCH" = "auto" ]; then
  RAW_ARCH="$(uname -m)"
  case "$RAW_ARCH" in
    aarch64|arm64) ARCH="arm64" ;;
    x86_64|amd64)  ARCH="x64" ;;
    *) die "Unsupported Linux architecture: ${RAW_ARCH} (supported: arm64, x64)" ;;
  esac
fi

SIMULATED_ENV="native-linux"
if [ -n "${PROOT_TMP_DIR:-}" ] || [ -n "${TERMUX_VERSION:-}" ]; then
  SIMULATED_ENV="termux-proot"
elif [ -r /proc/self/status ] && awk '/^TracerPid:/{exit ($2>0?0:1)}' /proc/self/status 2>/dev/null; then
  SIMULATED_ENV="proot-simulated"
elif [ -f /.dockerenv ]; then
  SIMULATED_ENV="container"
fi

# Choose install prefix automatically (writable /usr/local vs ~/.local)
if [ -z "$PREFIX" ]; then
  if [ "$(id -u)" -eq 0 ] || [ -w /usr/local/bin ]; then
    PREFIX="/usr/local"
  else
    PREFIX="${HOME}/.local"
  fi
fi

BIN_DIR="${PREFIX}/bin"
SHARE_DIR="${PREFIX}/share/codeg"

log "Platform: Linux/${ARCH} (${SIMULATED_ENV})"
log "Install prefix: ${PREFIX} (bin=${BIN_DIR}, share=${SHARE_DIR})"
log "Data directory: ${DATA_DIR}, default port: ${PORT}"

# 2. Check runtime prerequisites (curl, tar, sha256sum, node >= 20, optional ffmpeg/sqlite3)
for req_cmd in curl tar sha256sum python3; do
  command -v "$req_cmd" >/dev/null 2>&1 || die "Required command '${req_cmd}' not found. Please install it first."
done

export PATH="/opt/node/bin:${PREFIX}/bin:${HOME}/.local/bin:${PATH}"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  warn "Node.js (>= 20) not found on PATH. codeg-plugins (CLI/ACP installer, usage enrichment, group chat) requires Node.js 20+."
  warn "Install Node.js 22/24 (e.g. via https://nodejs.org or nvm) before starting codeg-web."
else
  NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
    warn "Detected Node.js v${NODE_MAJOR} at ${NODE_BIN}; Node.js >= 20 is recommended."
  else
    ok "Node.js verified: $("$NODE_BIN" -v) (${NODE_BIN})"
  fi
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  warn "Optional tool 'ffmpeg' not found. Native video thumbnails and MKV/AVI/MOV transcoding will be disabled until ffmpeg is installed."
fi

# 3. Resolve & download release bundle (supports anonymous public download + GH_TOKEN/gh auth)
TMP_DIR="$(mktemp -d /tmp/codeg-install-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

BUNDLE_NAME="codeg-linux-${ARCH}.tar.gz"
SHA_NAME="${BUNDLE_NAME}.sha256"

auth_header_args=()
TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
if [ -z "$TOKEN" ] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  TOKEN="$(gh auth token 2>/dev/null || true)"
fi
if [ -n "$TOKEN" ]; then
  auth_header_args=(-H "Authorization: Bearer ${TOKEN}")
fi

resolve_latest_tag() {
  local api_url="https://api.github.com/repos/${REPO}/releases/latest"
  local tag_out=""
  tag_out="$(curl -fsSL "${auth_header_args[@]}" -H "Accept: application/vnd.github+json" "$api_url" 2>/dev/null \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("tag_name",""))' 2>/dev/null || true)"
  if [ -z "$tag_out" ]; then
    # Fallback to most recent release in list (handles prereleases)
    tag_out="$(curl -fsSL "${auth_header_args[@]}" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/${REPO}/releases?per_page=10" 2>/dev/null \
      | python3 -c 'import json,sys; rs=json.load(sys.stdin); print(next((r["tag_name"] for r in rs if any(a["name"].startswith("codeg-linux-") for a in r.get("assets",[]))), ""))' 2>/dev/null || true)"
  fi
  printf '%s' "$tag_out"
}

download_release_asset() {
  local tag="$1"
  local asset_name="$2"
  local dest="$3"

  if [ -n "$TOKEN" ]; then
    local asset_id
    asset_id="$(curl -fsSL "${auth_header_args[@]}" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/${REPO}/releases/tags/${tag}" \
      | python3 -c 'import json,sys; d=json.load(sys.stdin); name=sys.argv[1]; print(next((str(a["id"]) for a in d.get("assets",[]) if a.get("name")==name), ""))' "$asset_name")"
    if [ -n "$asset_id" ]; then
      curl -fL --retry 3 --connect-timeout 20 \
        -H "Authorization: Bearer ${TOKEN}" \
        -H "Accept: application/octet-stream" \
        "https://api.github.com/repos/${REPO}/releases/assets/${asset_id}" \
        -o "$dest"
      return 0
    fi
  fi

  local direct_url="https://github.com/${REPO}/releases/download/${tag}/${asset_name}"
  curl -fL --retry 3 --connect-timeout 20 "$direct_url" -o "$dest"
}

if [ -n "$LOCAL_BUNDLE" ]; then
  [ -f "$LOCAL_BUNDLE" ] || die "Local bundle not found: ${LOCAL_BUNDLE}"
  log "Installing from local bundle: ${LOCAL_BUNDLE}"
  cp "$LOCAL_BUNDLE" "${TMP_DIR}/${BUNDLE_NAME}"
  if [ -f "${LOCAL_BUNDLE}.sha256" ]; then
    cp "${LOCAL_BUNDLE}.sha256" "${TMP_DIR}/${SHA_NAME}"
    (cd "$TMP_DIR" && awk -v f="$BUNDLE_NAME" '{print $1 "  " f}' "$SHA_NAME" | sha256sum -c -)
  fi
else
  if [ "$TAG" = "latest" ]; then
    log "Resolving latest release from ${REPO}..."
    TAG="$(resolve_latest_tag)"
    [ -n "$TAG" ] || die "Unable to resolve latest release tag from ${REPO}. Pass --tag <release-tag> or set GH_TOKEN if repository is private."
  fi
  log "Downloading ${BUNDLE_NAME} (${TAG}) from ${REPO}..."
  download_release_asset "$TAG" "$BUNDLE_NAME" "${TMP_DIR}/${BUNDLE_NAME}"
  download_release_asset "$TAG" "$SHA_NAME" "${TMP_DIR}/${SHA_NAME}"
  log "Verifying SHA-256 checksum..."
  (cd "$TMP_DIR" && sha256sum -c "$SHA_NAME")
fi

# 4. Extract & validate bundle layout
EXTRACT_DIR="${TMP_DIR}/extracted"
mkdir -p "$EXTRACT_DIR"
tar xzf "${TMP_DIR}/${BUNDLE_NAME}" -C "$EXTRACT_DIR"

ROOT_DIR="$EXTRACT_DIR"
if [ ! -d "${ROOT_DIR}/bin" ]; then
  SUB="$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1 || true)"
  if [ -n "$SUB" ] && [ -d "${SUB}/bin" ]; then
    ROOT_DIR="$SUB"
  fi
fi

for required in bin/codeg-server bin/codeg-gateway bin/codeg-web share/web/index.html share/sidecar/server.mjs share/sidecar/webloader.mjs share/sidecar/storage-and-auth.mjs share/sidecar/wallpaper-logs.mjs share/sidecar/adb-connections.mjs share/sidecar/group-collab.mjs; do
  [ -e "${ROOT_DIR}/${required}" ] || die "Bundle missing required file: ${required}"
done

# 5. Stop running Codeg stack cleanly before swapping binaries (never kills unrelated processes)
if [ -x "${BIN_DIR}/codeg-web" ]; then
  log "Stopping existing codeg-web stack before upgrade..."
  "${BIN_DIR}/codeg-web" stop || true
fi

# 6. Install binaries, static web bundle, and sidecar plugins atomically
mkdir -p "$BIN_DIR" "$SHARE_DIR" "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

for bin_name in codeg-server codeg-mcp codeg-cli codeg-gateway codeg-web codeg-update-web; do
  if [ -f "${ROOT_DIR}/bin/${bin_name}" ]; then
    install -m 0755 "${ROOT_DIR}/bin/${bin_name}" "${BIN_DIR}/${bin_name}"
  fi
done

rm -rf "${SHARE_DIR}/web.new" "${SHARE_DIR}/web.prev"
cp -a "${ROOT_DIR}/share/web" "${SHARE_DIR}/web.new"
if [ -d "${SHARE_DIR}/web" ]; then
  mv "${SHARE_DIR}/web" "${SHARE_DIR}/web.prev"
fi
mv "${SHARE_DIR}/web.new" "${SHARE_DIR}/web"
rm -rf "${SHARE_DIR}/web.prev"

rm -rf "${SHARE_DIR}/sidecar.new" "${SHARE_DIR}/sidecar.prev"
cp -a "${ROOT_DIR}/share/sidecar" "${SHARE_DIR}/sidecar.new"
if [ -d "${SHARE_DIR}/sidecar" ]; then
  mv "${SHARE_DIR}/sidecar" "${SHARE_DIR}/sidecar.prev"
fi
mv "${SHARE_DIR}/sidecar.new" "${SHARE_DIR}/sidecar"
rm -rf "${SHARE_DIR}/sidecar.prev"

ok "Installed binaries into ${BIN_DIR} and assets into ${SHARE_DIR}"

# 7. Write/preserve codeg-web.env (defaults to port 3088, non-destructive if existing)
ENV_FILE="${DATA_DIR}/codeg-web.env"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<EOF
# Codeg Linux Self-Hosted Configuration
CODEG_HOST=127.0.0.1
CODEG_PORT=${PORT}
CODEG_INTERNAL_PORT=${INTERNAL_PORT}
CODEG_PLUGINS_PORT=${PLUGINS_PORT}
CODEG_SERVER_BIN=${BIN_DIR}/codeg-server
CODEG_GATEWAY_BIN=${BIN_DIR}/codeg-gateway
CODEG_PLUGINS_SCRIPT=${SHARE_DIR}/sidecar/server.mjs
CODEG_STATIC_DIR=${SHARE_DIR}/web
CODEG_DATA_DIR=${DATA_DIR}
CODEG_CUSTOM_REPO=${REPO}
EOF
  chmod 600 "$ENV_FILE"
  ok "Created configuration: ${ENV_FILE}"
else
  log "Preserving existing configuration: ${ENV_FILE}"
fi

# Optionally pre-enable LAN access if --lan was requested
if [ "$ENABLE_LAN" = "true" ]; then
  GW_CONF="${DATA_DIR}/gateway-config.json"
  if [ -f "$GW_CONF" ]; then
    python3 - "$GW_CONF" "$PORT" <<'PY'
import json, sys
p, port = sys.argv[1], int(sys.argv[2])
with open(p, "r", encoding="utf-8") as f:
    d = json.load(f)
d["lanEnabled"] = True
d["port"] = port
with open(p, "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2)
PY
  else
    sed -i 's/^CODEG_HOST=.*/CODEG_HOST=0.0.0.0/' "$ENV_FILE" 2>/dev/null || true
  fi
fi

# 8. Optional CLI pre-installs (--install-agents codebuddy,qoder,muse,...)
install_optional_agents() {
  [ -n "$INSTALL_AGENTS" ] || return 0
  IFS=',' read -r -a list <<< "$INSTALL_AGENTS"
  mkdir -p "${HOME}/.local/bin"
  for item in "${list[@]}"; do
    item="$(printf '%s' "$item" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    case "$item" in
      codebuddy)
        log "Installing CodeBuddy CLI (@tencent-ai/codebuddy-code)..."
        npm install -g @tencent-ai/codebuddy-code@latest || warn "CodeBuddy install failed"
        ;;
      codebuddy-cn)
        log "Installing CodeBuddy CN wrapper..."
        npm install -g @tencent-ai/codebuddy-code@latest || warn "CodeBuddy CN install failed"
        mkdir -p "${HOME}/.codebuddy-cn"
        cat > "${HOME}/.local/bin/codebuddy-cn" <<'WRAP'
#!/usr/bin/env bash
export CODEBUDDY_INTERNET_ENVIRONMENT="internal"
export CODEBUDDY_CONFIG_DIR="$HOME/.codebuddy-cn"
exec codebuddy "$@"
WRAP
        chmod +x "${HOME}/.local/bin/codebuddy-cn"
        ;;
      qoder)
        log "Installing Qoder CLI (@qoder-ai/qodercli)..."
        npm install -g @qoder-ai/qodercli@latest || warn "Qoder install failed"
        ;;
      qoder-cn)
        log "Installing Qoder CN CLI (@qodercn-ai/qoderclicn)..."
        npm install -g @qodercn-ai/qoderclicn@latest || warn "Qoder CN install failed"
        ;;
      muse|muse-code)
        log "Installing Meta Muse binary (${ARCH})..."
        local mfile msha
        if [ "$ARCH" = "arm64" ]; then
          mfile="muse-aarch64-linux"
          msha="ca1f71034563d1542d8a0d3a78cf1f2ecc1aa9342fa2976de66de3f04e102a13"
        else
          mfile="muse-x86-linux"
          msha="cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af"
        fi
        curl -fL --retry 3 "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=${mfile}" -o "${TMP_DIR}/muse"
        echo "${msha}  ${TMP_DIR}/muse" | sha256sum -c -
        install -m 0755 "${TMP_DIR}/muse" "${HOME}/.local/bin/muse"
        ;;
      codex)
        log "Installing Codex CLI + codex-acp..."
        npm install -g @openai/codex@latest @agentclientprotocol/codex-acp@latest || warn "Codex install failed"
        ;;
      claude|claude-code)
        log "Installing Claude Code + claude-agent-acp..."
        npm install -g @anthropic-ai/claude-code@latest @zed-industries/claude-agent-acp@latest || warn "Claude install failed"
        ;;
      opencode)
        log "Installing OpenCode..."
        curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path || warn "OpenCode install failed"
        ;;
      gemini)
        log "Installing Gemini CLI..."
        npm install -g @google/gemini-cli@latest || warn "Gemini install failed"
        ;;
      "") ;;
      *)
        warn "Unknown agent in --install-agents: ${item} (use Web UI Settings -> Agents -> CLI & ACP Installer for full catalog)"
        ;;
    esac
  done
}

install_optional_agents

# 9. Start services & verify health
if [ "$SKIP_START" = "false" ]; then
  if [ -z "$NODE_BIN" ]; then
    warn "Skipping auto-start because Node.js is not installed yet. After installing Node.js 20+, run: ${BIN_DIR}/codeg-web start"
  else
    log "Starting Codeg 3-process stack via ${BIN_DIR}/codeg-web start..."
    "${BIN_DIR}/codeg-web" start

    sleep 1
    if curl -fsS "http://127.0.0.1:${PORT}/sidecar/health" >/dev/null 2>&1; then
      ok "Health check passed: http://127.0.0.1:${PORT}/sidecar/health"
    else
      warn "Gateway started but /sidecar/health did not respond immediately; check '${BIN_DIR}/codeg-web logs'"
    fi
  fi
fi

# 10. Print clear post-install guide (human & AI agent friendly)
echo ""
echo "============================================================================"
echo "  Codeg Linux Self-Hosted Edition Installed Successfully!"
echo "============================================================================"
echo "  Web Workbench URL : http://127.0.0.1:${PORT}"
echo "  Data Directory    : ${DATA_DIR}"
echo "  Env Config        : ${ENV_FILE}"
echo "  Service Manager   : ${BIN_DIR}/codeg-web {start|stop|restart|reload-plugins|status|token|logs}"
echo "  Fast Web Updater  : ${BIN_DIR}/codeg-update-web <release-tag>"
echo ""
echo "  Next Steps:"
echo "    1. Get your initial Web access token:"
echo "         ${BIN_DIR}/codeg-web token"
echo "    2. Open http://127.0.0.1:${PORT} in your browser (or Android Chrome on Termux)."
echo "    3. Go to Settings -> Agents -> 'CLI / ACP 一键安装' to download official"
echo "       CLIs & ACP adapters (background-safe) and verify default presets:"
echo "       CodeBuddy (Global & CN), Qoder (Global & CN), Muse Code."
echo "    4. For LAN / mobile access, go to Settings -> Remote Access to toggle"
echo "       LAN binding and issue an expiring access token link."
echo "    5. For dynamic wallpapers, go to Settings -> Preferences -> Appearance"
echo "       and switch to the built-in Native Rust Wallpaper Engine."
echo "============================================================================"
