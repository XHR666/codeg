import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createWallpaperLogStore } from "./wallpaper-logs.mjs";

test("wallpaper log store caps in-memory count, coalesces rapid duplicates, and bounds disk size", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-wplog-"));
  try {
    const store = createWallpaperLogStore({
      dataDir: tmpDir,
      maxEntries: 5,
      maxDiskBytes: 2048,
      dedupeWindowMs: 5000,
    });

    // Rapid duplicate coalescing
    store.append({
      level: "error",
      source: "webloader",
      code: "MAGIC_INVALID",
      message: "Bad container header",
      wallpaperPath: "/wallpapers/scene.mpkg",
    });
    store.append({
      level: "error",
      source: "webloader",
      code: "MAGIC_INVALID",
      message: "Bad container header",
      wallpaperPath: "/wallpapers/scene.mpkg",
    });
    let snap = store.snapshot();
    assert.equal(snap.count, 1);
    assert.equal(snap.entries[0].count, 2);

    // Distinct entries beyond maxEntries -> ring eviction (oldest dropped)
    for (let i = 0; i < 10; i++) {
      store.append({
        level: "error",
        source: "webloader",
        code: `ERR_${i}`,
        message: `Failure #${i} ${"x".repeat(300)}`,
        detail: "d".repeat(500),
        wallpaperPath: `/wallpapers/item_${i}.mpkg`,
      });
    }

    snap = store.snapshot();
    assert.ok(snap.count <= 5, `expected <=5 entries, got ${snap.count}`);
    assert.ok(
      snap.diskBytes <= 2048,
      `expected diskBytes <= 2048, got ${snap.diskBytes}`
    );
    // Most recent entry must be retained
    assert.equal(snap.entries[snap.entries.length - 1].code, "ERR_9");

    // Persistence survives reload and stays bounded
    const reloaded = createWallpaperLogStore({
      dataDir: tmpDir,
      maxEntries: 5,
      maxDiskBytes: 2048,
    });
    assert.equal(reloaded.snapshot().count, snap.count);

    // Export text contains code & count header
    const txt = reloaded.exportText();
    assert.match(txt, /Codeg Wallpaper Diagnostic Log/);
    assert.match(txt, /ERR_9/);

    // Clear resets both memory and disk
    reloaded.clear();
    const afterClear = reloaded.snapshot();
    assert.equal(afterClear.count, 0);
    assert.equal(afterClear.diskBytes, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
