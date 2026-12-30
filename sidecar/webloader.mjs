/**
 * Built-in MIT WebGL Scene Wallpaper Renderer Static Server (/webloader/**)
 *
 * Strictly read-only static file delivery (GET/HEAD only) with:
 * - Extension MIME allowlist (never serves LICENSE/markdown/server scripts)
 * - Virtual root mappings matching the renderer's relative ESM imports
 *   ('' / 'index.html' -> 'demo.html', 'bundle.js' -> 'core/we-scene-bundle.js',
 *   'diag-flags.json' -> 'web/diag-flags.json', and root core/<basename> fallback)
 * - Strict path traversal & symlink realpath containment guard
 */

import fs from "node:fs";
import path from "node:path";

const ALLOWED_MIME = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".glsl": "text/plain; charset=utf-8",
  ".frag": "text/plain; charset=utf-8",
  ".vert": "text/plain; charset=utf-8",
  ".h": "text/plain; charset=utf-8",
  ".pkg": "application/octet-stream",
  ".bin": "application/octet-stream",
});

const VIRTUAL_MAP = Object.freeze({
  "bundle.js": "core/we-scene-bundle.js",
  "diag-flags.json": "web/diag-flags.json",
});

function deny(res, status, reason) {
  const error =
    status === 403
      ? "forbidden"
      : status === 405
        ? "method-not-allowed"
        : "not-found";
  const body = JSON.stringify(reason ? { ok: false, error, reason } : { ok: false, error });
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (status === 405) {
    headers.Allow = "GET, HEAD";
  }
  res.writeHead(status, headers);
  res.end(body);
  return true;
}

export function createWebloaderHandler({ rootDir }) {
  let cachedRealRoot = null;
  const resolveRealRoot = () => {
    if (cachedRealRoot !== null) return cachedRealRoot;
    try {
      const rp = fs.realpathSync(rootDir);
      cachedRealRoot = fs.statSync(rp).isDirectory() ? rp : "";
    } catch {
      cachedRealRoot = "";
    }
    return cachedRealRoot;
  };

  function isAvailable() {
    const rr = resolveRealRoot();
    if (!rr) return false;
    try {
      return fs.statSync(path.join(rr, "demo.html")).isFile();
    } catch {
      return false;
    }
  }

  function candidatesFor(rel) {
    const out = [];
    if (rel === "" || rel === "index.html") {
      out.push("demo.html");
    }
    if (Object.prototype.hasOwnProperty.call(VIRTUAL_MAP, rel)) {
      out.push(VIRTUAL_MAP[rel]);
    }
    if (rel) {
      out.push(rel);
      const base = path.basename(rel);
      if (base && !rel.startsWith("core/")) {
        out.push(`core/${base}`);
      }
    }
    return out;
  }

  function handleRequest(req, res, pathnameOverride) {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return deny(res, 405);
    }
    let pathname = pathnameOverride;
    if (typeof pathname !== "string") {
      try {
        pathname = new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        return deny(res, 404);
      }
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return deny(res, 400, "bad-encoding");
    }

    let relRaw = null;
    if (decoded === "/webloader") {
      relRaw = "";
    } else if (decoded.startsWith("/webloader/")) {
      relRaw = decoded.slice("/webloader/".length);
    } else if (decoded.startsWith("/shaders/")) {
      // Allow renderer's root-relative /shaders/<file> fetches to resolve safely inside renderer/shaders/
      relRaw = `shaders/${decoded.slice("/shaders/".length)}`;
    } else {
      return false;
    }

    if (relRaw.includes("\\") || relRaw.includes("\0")) {
      return deny(res, 403, "bad-path");
    }
    const segs = relRaw.split("/").filter((s) => s !== "" && s !== ".");
    if (segs.some((s) => s === "..")) {
      return deny(res, 403, "path-traversal");
    }

    const realRoot = resolveRealRoot();
    if (!realRoot) {
      return deny(res, 404, "renderer-root-missing");
    }

    const rel = segs.join("/");
    for (const cand of candidatesFor(rel)) {
      const ext = path.extname(cand).toLowerCase();
      const mime = ALLOWED_MIME[ext];
      if (!mime) continue;
      const abs = path.resolve(realRoot, cand);
      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      let rf;
      try {
        rf = fs.realpathSync(abs);
      } catch {
        continue;
      }
      if (rf !== realRoot && !rf.startsWith(realRoot + path.sep)) {
        return deny(res, 403, "realpath-escape");
      }
      const data = fs.readFileSync(rf);
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": data.length,
        "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : data);
      return true;
    }
    return deny(res, 404);
  }

  return {
    isAvailable,
    handleRequest,
  };
}
