import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseOpenCodeAuthOutput,
  getStorageSummary,
  pruneStorageTarget,
} from "./storage-and-auth.mjs";

test("parseOpenCodeAuthOutput extracts provider names without exposing emails", () => {
  const sample = [
    "Credentials",
    "OpenCode   user@example.com   stored",
    "OpenAI     api                env",
    "DeepSeek   stored",
  ].join("\n");
  const list = parseOpenCodeAuthOutput(sample);
  assert.deepEqual(list.sort(), ["deepseek", "openai", "opencode"]);
  assert.ok(!list.some((x) => x.includes("@")));
});

test("storage summary and whitelisted prune work safely and block path traversal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-storage-test-"));
  try {
    fs.mkdirSync(path.join(dir, "acp-binaries", "demo-agent"), { recursive: true });
    fs.writeFileSync(path.join(dir, "acp-binaries", "demo-agent", "bin"), Buffer.alloc(4096, 1));
    fs.mkdirSync(path.join(dir, "wallpapers", ".thumbs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "wallpapers", ".thumbs", "t1.jpg"), Buffer.alloc(2048, 2));
    fs.writeFileSync(path.join(dir, "codeg-web.log.1"), Buffer.alloc(1024, 3));

    const summary = getStorageSummary(dir);
    assert.equal(summary.ok, true);
    assert.equal(summary.acpBinaries.items.length, 1);
    assert.equal(summary.acpBinaries.items[0].name, "demo-agent");
    assert.equal(summary.acpBinaries.totalBytes, 4096);
    assert.equal(summary.wallpapers.buckets.thumbs.bytes, 2048);

    // Traversal must be rejected
    const bad = pruneStorageTarget(dir, { target: "acp_binary", name: "../wallpapers" });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);

    // Valid prunes succeed and reclaim bytes
    const pLogs = pruneStorageTarget(dir, { target: "old_logs" });
    assert.equal(pLogs.ok, true);
    assert.equal(pLogs.removed, 1);

    const pWp = pruneStorageTarget(dir, { target: "wallpaper_cache" });
    assert.equal(pWp.ok, true);
    assert.equal(pWp.freedBytes, 2048);

    const pAcp = pruneStorageTarget(dir, { target: "acp_binary", name: "demo-agent" });
    assert.equal(pAcp.ok, true);
    assert.equal(pAcp.freedBytes, 4096);
    assert.equal(fs.existsSync(path.join(dir, "acp-binaries", "demo-agent")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
