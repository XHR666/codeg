import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebloaderHandler } from "./webloader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_ROOT = path.join(__dirname, "wallpaper-renderer");

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(code, headers) {
      this.status = code;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk !== undefined) {
        this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      }
    },
  };
}

test("built-in MIT wallpaper renderer is present and serves /webloader/ -> demo.html", () => {
  const wl = createWebloaderHandler({ rootDir: RENDERER_ROOT });
  assert.equal(wl.isAvailable(), true);

  const res = mockRes();
  const handled = wl.handleRequest({ method: "GET", url: "/webloader/?embed=1&noui=1" }, res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.match(res.headers["Content-Type"], /^text\/html/);
  assert.ok(res.body.length > 10_000);
});

test("webloader resolves virtual bundle.js and diag-flags.json mappings", () => {
  const wl = createWebloaderHandler({ rootDir: RENDERER_ROOT });

  const r1 = mockRes();
  wl.handleRequest({ method: "HEAD", url: "/webloader/bundle.js" }, r1);
  assert.equal(r1.status, 200);
  assert.match(r1.headers["Content-Type"], /javascript/);
  assert.equal(r1.body.length, 0);

  const r2 = mockRes();
  wl.handleRequest({ method: "GET", url: "/webloader/diag-flags.json" }, r2);
  assert.equal(r2.status, 200);
  assert.match(r2.headers["Content-Type"], /application\/json/);
});

test("webloader rejects traversal, non-GET methods, and non-allowlisted files", () => {
  const wl = createWebloaderHandler({ rootDir: RENDERER_ROOT });

  const rTrav = mockRes();
  wl.handleRequest({ method: "GET", url: "/webloader/..%2Fserver.mjs" }, rTrav);
  assert.equal(rTrav.status, 403);

  const rPost = mockRes();
  wl.handleRequest({ method: "POST", url: "/webloader/" }, rPost);
  assert.equal(rPost.status, 405);

  const rMd = mockRes();
  wl.handleRequest({ method: "GET", url: "/webloader/THIRD-PARTY.md" }, rMd);
  assert.equal(rMd.status, 404);
});
