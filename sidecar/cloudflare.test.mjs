import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCloudflareManager } from "./cloudflare.mjs";

test("cloudflare manager pins cloudflared 2026.12.2 with ML-DSA-44 + X25519MLKEM768 metadata", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-cf-test-"));
  try {
    const mgr = createCloudflareManager({
      dataDir: dir,
      publicPort: 3088,
      readJsonSafe: (_p, fallback) => fallback,
      writeJsonAtomic: () => {},
      sendJson: () => {},
      readRequestBody: async () => Buffer.alloc(0),
    });
    const status = mgr.getPublicStatus();
    assert.equal(status.component.pinnedVersion, "2026.12.2");
    assert.equal(status.pqSecurity.keyExchange, "X25519MLKEM768");
    assert.equal(status.pqSecurity.certAuth, "ML-DSA-44");
    assert.equal(status.pqSecurity.tlsMinVersion, "TLSv1.3");
    assert.equal(status.pqSecurity.strictTunnelFailClosed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cloudflare manager embeds verified 2026.12.2 SHA-256 digests for x64 and arm64", () => {
  const src = fs.readFileSync(new URL("./cloudflare.mjs", import.meta.url), "utf8");
  assert.match(src, /758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2/);
  assert.match(src, /4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947/);
});
