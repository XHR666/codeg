#!/usr/bin/env bash
# Fast local deployer for Web-only releases (codeg-web-static.tar.gz)
# Usage: codeg-update-web <tag>   (e.g. codeg-update-web release-v0.60.1-linux.1)
set -euo pipefail

TAG="${1:-}"
REPO="${CODEG_CUSTOM_REPO:-XHR666/codeg}"
STATIC_DIR="${CODEG_STATIC_DIR:-/usr/local/share/codeg/web}"

if [ -z "$TAG" ]; then
  echo "Usage: codeg-update-web <release-tag>" >&2
  exit 2
fi

TMP_DIR="$(mktemp -d /tmp/codeg-web-upd-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

download_asset() {
  local name="$1"
  local dest="${TMP_DIR}/${name}"
  local url="https://github.com/${REPO}/releases/download/${TAG}/${name}"
  if [ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]; then
    local tok="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
    local asset_id
    asset_id="$(curl -fsSL -H "Authorization: Bearer ${tok}" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/${REPO}/releases/tags/${TAG}" \
      | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const a = (d.assets||[]).find(x => x.name === process.argv[1]); if (a) console.log(a.id);' "$name")"
    if [ -n "$asset_id" ]; then
      curl -fL --retry 3 --connect-timeout 20 \
        -H "Authorization: Bearer ${tok}" \
        -H "Accept: application/octet-stream" \
        "https://api.github.com/repos/${REPO}/releases/assets/${asset_id}" \
        -o "$dest"
      return 0
    fi
  elif command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    local asset_id
    asset_id="$(gh api "repos/${REPO}/releases/tags/${TAG}" --jq ".assets[] | select(.name == \"${name}\") | .id" 2>/dev/null || true)"
    if [ -n "$asset_id" ]; then
      local tok
      tok="$(gh auth token 2>/dev/null || true)"
      if [ -n "$tok" ]; then
        curl -fL --retry 3 --connect-timeout 20 \
          -H "Authorization: Bearer ${tok}" \
          -H "Accept: application/octet-stream" \
          "https://api.github.com/repos/${REPO}/releases/assets/${asset_id}" \
          -o "$dest"
        return 0
      fi
    fi
  fi
  curl -fL --retry 3 --connect-timeout 20 "$url" -o "$dest"
}

echo "Downloading ${TAG} web bundle from ${REPO}..."
download_asset "codeg-web-static.tar.gz"
download_asset "codeg-web-static.tar.gz.sha256"

cd "$TMP_DIR"
sha256sum -c codeg-web-static.tar.gz.sha256

tar xzf codeg-web-static.tar.gz
if [ ! -f "$TMP_DIR/web/index.html" ]; then
  echo "ERROR: extracted web bundle missing index.html" >&2
  exit 1
fi

PARENT="$(dirname "$STATIC_DIR")"
mkdir -p "$PARENT"
rm -rf "${STATIC_DIR}.new" "${STATIC_DIR}.prev"
cp -a "$TMP_DIR/web" "${STATIC_DIR}.new"

if [ -d "$STATIC_DIR" ]; then
  mv "$STATIC_DIR" "${STATIC_DIR}.prev"
fi
mv "${STATIC_DIR}.new" "$STATIC_DIR"
rm -rf "${STATIC_DIR}.prev"

if [ -n "${CODEG_POST_CHECK_SCRIPT:-}" ] && [ -f "${CODEG_POST_CHECK_SCRIPT}" ]; then
  python3 "${CODEG_POST_CHECK_SCRIPT}" "$STATIC_DIR"
fi

echo "Updated ${STATIC_DIR} from ${TAG}. Refresh your browser to load the new UI."
