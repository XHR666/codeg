# Third-Party Notices

This fork (`XHR666/codeg`) is based on upstream [`spacering-net/codeg`](https://github.com/spacering-net/codeg) and bundles the following third-party / MIT components for self-hosted Linux operation:

## 1. Built-in WebGL Scene Wallpaper Renderer (`sidecar/wallpaper-renderer/`)

- **Code License**: **MIT License** — see [`sidecar/wallpaper-renderer/LICENSE`](sidecar/wallpaper-renderer/LICENSE) and [`sidecar/wallpaper-renderer/PROVENANCE.md`](sidecar/wallpaper-renderer/PROVENANCE.md).
- **Upstream & Attribution**: Derived from the MIT-licensed `wallpaper-engine-web-loader` / `dsh-mpkg-wallpaper` renderer runtime. Full component attribution and third-party dependency list are preserved verbatim in [`sidecar/wallpaper-renderer/THIRD-PARTY.md`](sidecar/wallpaper-renderer/THIRD-PARTY.md) and [`sidecar/wallpaper-renderer/MODIFICATIONS.md`](sidecar/wallpaper-renderer/MODIFICATIONS.md).
- **Bundled Font Assets (`sidecar/wallpaper-renderer/assets/fonts/**`)**: Distributed under their respective independent asset licenses (`OFL-1.1`, `CC-BY-4.0`, `CC0-1.0`, `LicenseRef-BVFonts-Freeware-2006`); full license texts and notices are preserved in [`sidecar/wallpaper-renderer/assets/fonts/README.md`](sidecar/wallpaper-renderer/assets/fonts/README.md) and [`sidecar/wallpaper-renderer/assets/fonts/licenses/`](sidecar/wallpaper-renderer/assets/fonts/licenses/).
- **Isolation Boundary**: Served strictly as read-only static assets under `/webloader/**` and mounted inside a sandboxed `<iframe>` by the web UI; no unrelated third-party `liquid-glass` code is bundled.

## 2. Optional Managed `cloudflared` Binary (Downloaded at Runtime, Not Bundled)

- Official Cloudflare `cloudflared` (`Apache-2.0`) is **not** vendored in this repository. When explicitly requested by the user in Settings → Remote Access, `sidecar/cloudflare.mjs` downloads the official GitHub Release binary for Linux `arm64` / `x64` and verifies it against pinned SHA-256 checksums.
