# Codeg — Self-Hosted Linux Multi-Agent Web Workbench (Personal Custom Edition)

> **Notice**: This is a personal customized edition forked from [`spacering-net/codeg`](https://github.com/spacering-net/codeg) (Apache-2.0).  
> It targets **Linux (`arm64` and `x64`)** and **simulated Linux environments (Android Termux + `proot-distro`, containers, non-`systemd` hosts)** on default port **`3088`**. Windows, macOS, and desktop/mobile packaging workflows have been pruned.

[中文文档 →](./README.md)

---

## Key Customizations

- **3-Process Architecture (Default Port `3088`)**:
  - `codeg-gateway` (Go edge gateway on `:3088`): loopback-first security, opt-in LAN binding (`0.0.0.0`), expiring/revocable access tokens (`?token=` 302 auto-login that strips the token from the URL bar), `HttpOnly` session cookies, brute-force rate limiting, and zero-drop WebSocket tunneling.
  - `codeg-server` (Rust core on `127.0.0.1:13088`): ACP orchestration, SQLite storage, and **Built-in Native Rust Wallpaper Engine**.
  - `codeg-plugins` (Node.js microservice on `127.0.0.1:13089`): `0.2s` zero-drop reload (`codeg-web reload-plugins`), detached background CLI/ACP installer, multi-agent group chat studio, and usage-limit enrichments.
- **Built-in Native Rust Wallpaper Engine**:
  - Mutually exclusive toggle with Default Static Appearance under **Settings → Preferences → Appearance**.
  - Pure-Rust `.mpkg` / `scene.pkg` binary entry-table parser, HTTP `206` zero-copy video streaming, static HTML Web wallpaper serving, streaming multipart uploads, cached `ffmpeg` thumbnails, and one-click MKV/AVI/MOV → H.264 MP4 transcoding.
  - Optional `CODEG_WALLPAPER_PLUGIN_DIR` hook for external WebGL scene plugins.
- **Expanded Default Agent Presets + Detached Background CLI & ACP Installer**:
  - Auto-seeds **CodeBuddy (Global & CN)**, **Qoder (Global & CN)**, and **Muse Code (Linux `arm64`/`x64` SHA-256 verified)** alongside Codex CLI, Claude Code, OpenCode, Gemini CLI, Cursor CLI, DeepSeek Harness, ZCode, Trae CLI, and Google Antigravity.
  - Installs from official vendor sources in detached process groups (`detached: true`) with persistent log files — closing the modal, switching tabs, or backgrounding the browser never interrupts downloads.

---

## Prerequisites

- **OS**: Linux (`arm64` / `x64`), including Termux + `proot-distro` (no `systemd` required)
- **Tools**: `bash`, `curl`, `tar`, `sha256sum`, `python3`, `sqlite3`, **Node.js ≥ 20**
- **Optional**: `ffmpeg` (for video thumbnails and MKV/AVI/MOV transcoding)

---

## Installation (Human & AI-Agent Friendly)

### One-Line Install (Default Port `3088`)

```bash
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash
```

### Non-Interactive Install with Custom Flags

```bash
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash -s -- \
  --port 3088 \
  --arch auto \
  --data-dir "$HOME/.local/share/codeg" \
  --install-agents "codebuddy,codebuddy-cn,qoder,qoder-cn,muse"
```

> If installing while the repository is private, export `GH_TOKEN="<PAT>"` (or sign in via `gh auth login`) before running `install.sh`.

### Termux + `proot-distro` Quick Start

```bash
proot-distro login debian
apt-get update && apt-get install -y curl tar ca-certificates python3 sqlite3 ffmpeg
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash -s -- --port 3088
codeg-web token
# Open http://127.0.0.1:3088 in Android Chrome and paste the token.
```

---

## Operations & Verification

```bash
# Lifecycle management
codeg-web status
codeg-web token
codeg-web reload-plugins   # 0.2s hot reload without dropping WebSockets
codeg-web restart
codeg-web logs

# Fast web-only frontend update
codeg-update-web <release-tag>

# Health verification (suitable for automated agent checks)
curl -fsS http://127.0.0.1:3088/sidecar/health
curl -fsS http://127.0.0.1:3088/api/gateway/status
curl -fsS http://127.0.0.1:3088/api/custom/installer/catalog
```

---

## License & Upstream Attribution

Licensed under the **Apache License 2.0** (see [`LICENSE`](./LICENSE)), based on upstream [`spacering-net/codeg`](https://github.com/spacering-net/codeg). Provided as-is for Linux self-hosted usage.
