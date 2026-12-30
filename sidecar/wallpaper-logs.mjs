/**
 * Strictly Bounded Wallpaper Diagnostic & Error Log Store.
 *
 * Guarantees bounded RAM & disk footprint:
 * - Hard ring cap on entry count (default 200 entries)
 * - Hard byte cap on persisted JSON file (default 256 KiB)
 * - Per-field string length truncation
 * - Deduplication / coalescing within a sliding time window (default 5s)
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_DISK_BYTES = 256 * 1024;
const DEFAULT_DEDUPE_WINDOW_MS = 5000;

function clip(val, maxLen) {
  if (val == null) return "";
  const str = typeof val === "string" ? val : String(val);
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 1)}…`;
}

function normalizeLevel(val) {
  const s = String(val || "error").toLowerCase();
  if (s === "warn" || s === "warning") return "warn";
  if (s === "info") return "info";
  return "error";
}

function normalizeSource(val) {
  const s = String(val || "backdrop").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return s.slice(0, 32) || "backdrop";
}

export function createWallpaperLogStore({
  dataDir,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxDiskBytes = DEFAULT_MAX_DISK_BYTES,
  dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
} = {}) {
  const filePath = dataDir ? path.join(dataDir, "wallpaper-errors.json") : null;
  const hardMaxEntries = Math.max(1, Math.min(1000, Number(maxEntries) || DEFAULT_MAX_ENTRIES));
  const hardMaxBytes = Math.max(512, Math.min(1024 * 1024, Number(maxDiskBytes) || DEFAULT_MAX_DISK_BYTES));
  const dedupeMs = Math.max(0, Number(dedupeWindowMs) || 0);

  let entries = [];
  let diskBytes = 0;

  function trimToBudgets() {
    while (entries.length > hardMaxEntries) {
      entries.shift();
    }
    let serialized = JSON.stringify({ v: 1, entries });
    let byteLen = Buffer.byteLength(serialized, "utf8");
    while (byteLen > hardMaxBytes && entries.length > 1) {
      entries.shift();
      serialized = JSON.stringify({ v: 1, entries });
      byteLen = Buffer.byteLength(serialized, "utf8");
    }
    if (byteLen > hardMaxBytes && entries.length === 1) {
      entries[0] = {
        ...entries[0],
        detail: clip(entries[0].detail, 120),
        message: clip(entries[0].message, 160),
      };
      serialized = JSON.stringify({ v: 1, entries });
      byteLen = Buffer.byteLength(serialized, "utf8");
    }
    return { serialized, byteLen };
  }

  function persist() {
    const { serialized, byteLen } = trimToBudgets();
    diskBytes = entries.length === 0 ? 0 : byteLen;
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      if (entries.length === 0) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        diskBytes = 0;
        return;
      }
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, serialized, "utf8");
      fs.renameSync(tmp, filePath);
      diskBytes = byteLen;
    } catch {
      // keep bounded in-memory state even if disk is read-only
    }
  }

  // Hydrate existing bounded log on startup
  if (filePath && fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.entries)) {
        entries = parsed.entries.slice(-hardMaxEntries);
        const { byteLen } = trimToBudgets();
        diskBytes = entries.length === 0 ? 0 : byteLen;
      }
    } catch {
      entries = [];
      diskBytes = 0;
    }
  }

  function append(input = {}) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const level = normalizeLevel(input.level);
    const source = normalizeSource(input.source);
    const code = clip(input.code || "RUNTIME_ERROR", 64);
    const message = clip(input.message || "Unknown wallpaper error", 900);
    const detail = clip(input.detail || "", 1400);
    const wallpaperPath = clip(input.wallpaperPath || "", 420);
    const wallpaperTitle = clip(input.wallpaperTitle || "", 180);
    const wallpaperKind = clip(input.wallpaperKind || "", 24);
    const userAgent = clip(input.userAgent || "", 180);
    const viewport = clip(input.viewport || "", 48);

    // Coalesce rapid identical bursts so a render loop error never floods the ring
    if (dedupeMs > 0 && entries.length > 0) {
      const last = entries[entries.length - 1];
      const lastMs = Date.parse(last.lastSeenAt || last.createdAt || "") || 0;
      if (
        last.source === source &&
        last.code === code &&
        last.message === message &&
        last.wallpaperPath === wallpaperPath &&
        nowMs - lastMs <= dedupeMs
      ) {
        last.count = (last.count || 1) + 1;
        last.lastSeenAt = nowIso;
        if (detail && !last.detail) last.detail = detail;
        persist();
        return last;
      }
    }

    const item = {
      id: `wpe_${crypto.randomBytes(4).toString("hex")}`,
      level,
      source,
      code,
      message,
      detail: detail || undefined,
      wallpaperPath: wallpaperPath || undefined,
      wallpaperTitle: wallpaperTitle || undefined,
      wallpaperKind: wallpaperKind || undefined,
      userAgent: userAgent || undefined,
      viewport: viewport || undefined,
      count: 1,
      createdAt: nowIso,
      lastSeenAt: nowIso,
    };
    entries.push(item);
    persist();
    return item;
  }

  function snapshot() {
    return {
      ok: true,
      count: entries.length,
      maxEntries: hardMaxEntries,
      diskBytes,
      maxDiskBytes: hardMaxBytes,
      entries: [...entries],
    };
  }

  function clear() {
    entries = [];
    persist();
    return snapshot();
  }

  function exportText() {
    const lines = [
      "=== Codeg Wallpaper Diagnostic Log ===",
      `Generated: ${new Date().toISOString()}`,
      `Entries: ${entries.length} / ${hardMaxEntries} (Disk: ${diskBytes} / ${hardMaxBytes} bytes)`,
      "",
    ];
    if (entries.length === 0) {
      lines.push("(No wallpaper errors recorded)");
    } else {
      for (const e of entries) {
        lines.push(
          `[${e.lastSeenAt || e.createdAt}] [${String(e.level).toUpperCase()}] [${e.source}/${e.code}] (x${e.count || 1})`
        );
        if (e.wallpaperTitle || e.wallpaperKind) {
          lines.push(`  Wallpaper: ${e.wallpaperTitle || "(untitled)"} (${e.wallpaperKind || "unknown"})`);
        }
        if (e.wallpaperPath) lines.push(`  Path: ${e.wallpaperPath}`);
        if (e.viewport || e.userAgent) {
          lines.push(`  Client: ${e.viewport || ""} ${e.userAgent || ""}`.trimEnd());
        }
        lines.push(`  Message: ${e.message}`);
        if (e.detail) lines.push(`  Detail: ${e.detail}`);
        lines.push("");
      }
    }
    return lines.join("\n");
  }

  async function handleRequest(req, res, pathname, urlObj, { sendJson, readRequestBody }) {
    if (pathname === "/api/custom/wallpaper-logs" && req.method === "GET") {
      sendJson(res, 200, snapshot());
      return true;
    }

    if (pathname === "/api/custom/wallpaper-logs" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 32 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const entry = append({
          ...body,
          userAgent: body.userAgent || req.headers["user-agent"] || "",
        });
        sendJson(res, 200, { ok: true, entry, count: entries.length, diskBytes });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/wallpaper-logs" && req.method === "DELETE") {
      sendJson(res, 200, clear());
      return true;
    }

    if (
      pathname === "/api/custom/wallpaper-logs/export" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      const format = (urlObj?.searchParams?.get("format") || "txt").toLowerCase();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      if (format === "json") {
        const payload = Buffer.from(JSON.stringify(snapshot(), null, 2), "utf8");
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
          "Content-Disposition": `attachment; filename="codeg-wallpaper-errors-${stamp}.json"`,
          "Cache-Control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : payload);
        return true;
      }
      const payload = Buffer.from(exportText(), "utf8");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": payload.length,
        "Content-Disposition": `attachment; filename="codeg-wallpaper-errors-${stamp}.txt"`,
        "Cache-Control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : payload);
      return true;
    }

    return false;
  }

  return { append, snapshot, clear, exportText, handleRequest };
}
