#!/usr/bin/env node
/**
 * Codeg Plugins Microservice (codeg-plugins)
 *
 * Option ⑥ Architecture:
 *   Browser (:3088) -> codeg-gateway (Go 1.24 Edge Security Gateway)
 *                        ├── WS /ws/events + Core HTTP -> codeg-server (Rust, 127.0.0.1:13088)
 *                        └── Plugin/Custom HTTP        -> codeg-plugins (Node 24, 127.0.0.1:13089)
 *                              ├── /api/custom/installer/* -> Detached Official CLI & ACP Installer + Default Presets
 *                              ├── /api/mpkg-wallpaper/*   -> Optional External Wallpaper Plugin (opt-in via env)
 *                              ├── /sidecar/overlay.css + /sidecar/health -> 0s hot-reload overlay
 *                              ├── POST /api/usage_limits_{snapshot,refresh} -> Cursor keyring/plan,
 *                              │     BigModel PAYG, CodeBuddy (Global/CN), manual plan overrides
 *                              ├── GET  /api/custom/cursor-plan -> Cursor plan & autoBucketModels
 *                              ├── GET/POST /api/custom/usage-overrides -> Manual plan label overrides
 *                              └── /api/custom/groups* -> Multi-Agent Group Chat Studio
 *
 * Zero-Drop Reload:
 *   Restarting codeg-plugins (`codeg-web reload-plugins`) takes ~0.2s and NEVER drops
 *   active /ws/events WebSockets held by codeg-gateway <-> codeg-server.
 *
 * Security & Isolation:
 *   - Listens ONLY on 127.0.0.1:13089 (never exposed directly to LAN).
 *   - Uses isolated plugin state under CODEG_DATA_DIR/wallpaper-plugin-home.
 *   - Never logs API keys, Cursor tokens, Bearer tokens, or cookies.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInstallerManager } from "./installer.mjs";
import { createCloudflareManager } from "./cloudflare.mjs";
import { createWebloaderHandler } from "./webloader.mjs";
import { createWallpaperLogStore } from "./wallpaper-logs.mjs";
import { createAdbConnectionsManager } from "./adb-connections.mjs";
import {
  bindSourceConversationMembers,
  buildMemberTurnPrompt,
} from "./group-collab.mjs";
import {
  probeOpenCodeAuth,
  queryLocalMonthlyTokenSpend,
  getStorageSummary,
  pruneStorageTarget,
} from "./storage-and-auth.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PLUGINS_HOST = process.env.CODEG_PLUGINS_HOST || "127.0.0.1";
const PLUGINS_PORT = Number(process.env.CODEG_PLUGINS_PORT || 13089);
const PUBLIC_PORT = Number(process.env.CODEG_PUBLIC_PORT || process.env.CODEG_PORT || 3088);
const UPSTREAM_HOST = process.env.CODEG_UPSTREAM_HOST || "127.0.0.1";
const UPSTREAM_PORT = Number(process.env.CODEG_UPSTREAM_PORT || 13088);
const CODEG_DATA_DIR = process.env.CODEG_DATA_DIR || path.join(os.homedir(), ".local", "share", "codeg");
const MPW_PLUGIN_DIR =
  process.env.CODEG_WALLPAPER_PLUGIN_DIR ||
  process.env.CODEG_MPW_PLUGIN_DIR ||
  path.join(CODEG_DATA_DIR, "plugins", "wallpaper-engine");
const MPW_ISOLATED_HOME = path.join(CODEG_DATA_DIR, "wallpaper-plugin-home");
const MPW_ISOLATED_DATA = path.join(MPW_ISOLATED_HOME, ".wallpaper-plugin");
const OVERLAY_CSS_PATH = path.join(__dirname, "overlay.css");
const BUILTIN_RENDERER_DIR =
  process.env.CODEG_WALLPAPER_RENDERER_DIR ||
  path.join(__dirname, "wallpaper-renderer");
const OVERRIDES_FILE = path.join(CODEG_DATA_DIR, "usage-plan-overrides.json");
const GROUPS_FILE = path.join(CODEG_DATA_DIR, "multi-agent-groups.json");

// ---------------------------------------------------------------------------
// 0. Helpers: Atomic JSON store, LAN origin discovery, Master token lookup
// ---------------------------------------------------------------------------
function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function sendJson(res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
  });
  res.end(buf);
}

function readRequestBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function listLanOrigins(port) {
  const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  try {
    const ifaces = os.networkInterfaces();
    for (const addrs of Object.values(ifaces)) {
      if (!Array.isArray(addrs)) continue;
      for (const a of addrs) {
        if (a && a.family === "IPv4" && !a.internal && a.address) {
          origins.push(`http://${a.address}:${port}`);
        }
      }
    }
  } catch {
    // ignore
  }
  return Array.from(new Set(origins));
}

let cachedMasterToken = "";
let cachedMasterTokenAt = 0;

function getMasterToken() {
  if (cachedMasterToken && Date.now() - cachedMasterTokenAt < 30_000) {
    return cachedMasterToken;
  }
  if (process.env.CODEG_TOKEN && process.env.CODEG_TOKEN.trim()) {
    cachedMasterToken = process.env.CODEG_TOKEN.trim();
    cachedMasterTokenAt = Date.now();
    return cachedMasterToken;
  }
  try {
    const dbPath = path.join(CODEG_DATA_DIR, "codeg.db");
    if (fs.existsSync(dbPath)) {
      const out = execFileSync(
        "sqlite3",
        [dbPath, "SELECT value FROM app_metadata WHERE key='web_service_token';"],
        { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (out) {
        cachedMasterToken = out;
        cachedMasterTokenAt = Date.now();
        return out;
      }
    }
  } catch {
    // ignore
  }
  return cachedMasterToken;
}

function callCoreApi(apiPath, bodyObj = {}, timeoutMs = 15_000, authHeader = null) {
  return new Promise((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(bodyObj ?? {}), "utf8");
    const token = authHeader || (getMasterToken() ? `Bearer ${getMasterToken()}` : "");
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": String(raw.length),
      Host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
    };
    if (token) headers.Authorization = token;

    const req = http.request(
      {
        hostname: UPSTREAM_HOST,
        port: UPSTREAM_PORT,
        path: apiPath,
        method: "POST",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = text;
          }
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const msg =
              (parsed && typeof parsed === "object" && (parsed.message || parsed.error)) ||
              (typeof parsed === "string" && parsed.slice(0, 240)) ||
              `HTTP ${res.statusCode}`;
            reject(new Error(`${apiPath} failed (${res.statusCode}): ${msg}`));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`${apiPath} timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end(raw);
  });
}

// ---------------------------------------------------------------------------
// 1. Optional isolated external wallpaper plugin data directory
// ---------------------------------------------------------------------------
function ensureIsolatedMpwHome() {
  ensureDir(MPW_ISOLATED_DATA);
  const targetCustomDir = path.join(MPW_ISOLATED_DATA, "custom-dir.json");
  if (!fs.existsSync(targetCustomDir)) {
    const candidates = [
      process.env.CODEG_WALLPAPER_DIR ? process.env.CODEG_WALLPAPER_DIR.split(":")[0] : "",
      path.join(CODEG_DATA_DIR, "wallpapers"),
      path.join(os.homedir(), "Wallpapers"),
    ].filter(Boolean);
    for (const dir of candidates) {
      if (fs.existsSync(dir)) {
        try {
          fs.writeFileSync(targetCustomDir, JSON.stringify({ dir }), "utf8");
        } catch {
          // ignore
        }
        break;
      }
    }
  }
}

// Configure isolated env ONLY when optional external wallpaper plugin is present
ensureIsolatedMpwHome();
process.env.DSH_HOME = MPW_ISOLATED_HOME;
process.env.DSH_WE_DIAG_DIR = MPW_ISOLATED_DATA;
const extraOrigins = listLanOrigins(PUBLIC_PORT);
process.env.MPW_CORS_ORIGINS = [process.env.MPW_CORS_ORIGINS || "", ...extraOrigins]
  .filter(Boolean)
  .join(",");

// ---------------------------------------------------------------------------
// 2. Optional external WebGL wallpaper plugin mount (opt-in via env)
// ---------------------------------------------------------------------------
const exactRoutes = new Map();
const prefixRoutes = [];
const routeDisposers = [];
let mpwLoaded = false;
let mpwLoadError = null;

function registerRoute(route) {
  if (!route || typeof route.path !== "string" || typeof route.handler !== "function") {
    return () => {};
  }
  const kind = route.kind === "prefix" ? "prefix" : "exact";
  if (kind === "exact") {
    exactRoutes.set(route.path, route.handler);
    return () => {
      if (exactRoutes.get(route.path) === route.handler) exactRoutes.delete(route.path);
    };
  }
  const entry = { path: route.path, handler: route.handler };
  prefixRoutes.push(entry);
  prefixRoutes.sort((a, b) => b.path.length - a.path.length);
  return () => {
    const idx = prefixRoutes.indexOf(entry);
    if (idx >= 0) prefixRoutes.splice(idx, 1);
  };
}

function matchPluginRoute(pathname) {
  const exact = exactRoutes.get(pathname);
  if (exact) return exact;
  for (const r of prefixRoutes) {
    if (
      pathname === r.path ||
      pathname.startsWith(r.path.endsWith("/") ? r.path : `${r.path}/`)
    ) {
      return r.handler;
    }
  }
  return null;
}

async function mountMpkgWallpaperPlugin() {
  const indexPath = path.join(MPW_PLUGIN_DIR, "lib", "index.js");
  if (!fs.existsSync(indexPath)) {
    mpwLoadError = null;
    return;
  }
  try {
    const mod = await import(pathToFileURL(indexPath).href);
    const applyFn = mod.apply || (mod.default && mod.default.apply);
    if (typeof applyFn !== "function") {
      throw new Error("External wallpaper plugin exports no apply(ctx) function");
    }
    const ctx = {
      webServer: {
        register(route) {
          return registerRoute(route);
        },
      },
      effect(fn) {
        try {
          const d = fn();
          if (typeof d === "function") routeDisposers.push(d);
        } catch {
          // ignore effect error
        }
      },
    };
    applyFn(ctx);
    mpwLoaded = true;
    console.log(
      `[codeg-plugins] Mounted optional external wallpaper plugin (${exactRoutes.size} exact + ${prefixRoutes.length} prefix routes)`
    );
  } catch (err) {
    mpwLoadError = String((err && err.message) || err);
    console.error(`[codeg-plugins] Failed to mount optional external wallpaper plugin:`, err);
  }
}

// ---------------------------------------------------------------------------
// 3. Usage Limits Enrichments
//    (a) Cursor Secret-Store + Plan & Live Usage API
//    (b) BigModel / ZCode Pay-as-you-go API Connectivity
//    (c) CodeBuddy (Global & CN) Login Detection + Honest Console Cards
//    (d) Manual Plan Label Overrides (e.g. Antigravity -> Pro)
// ---------------------------------------------------------------------------

// --- (a) Cursor Secret-Store + DashboardService ---
const CURSOR_CACHE_TTL_MS = 3 * 60 * 1000;
const CURSOR_FAIL_TTL_MS = 30 * 1000;
let cursorCache = null;
let cursorLastGood = null;

function discoverDbusAddresses() {
  const out = [];
  if (process.env.DBUS_SESSION_BUS_ADDRESS) {
    out.push(process.env.DBUS_SESSION_BUS_ADDRESS);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const runBus = `/run/user/${uid}/bus`;
  if (fs.existsSync(runBus)) {
    out.push(`unix:path=${runBus}`);
  }
  try {
    const tmpEntries = fs
      .readdirSync("/tmp")
      .filter((name) => name.startsWith("dbus-"))
      .map((name) => {
        const full = path.join("/tmp", name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {}
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const e of tmpEntries.slice(0, 6)) {
      out.push(`unix:path=${e.full}`);
    }
  } catch {
    // ignore
  }
  return Array.from(new Set(out));
}

function readCursorEmail() {
  const candidates = [
    path.join(os.homedir(), ".cursor", "cli-config.json"),
    path.join(os.homedir(), ".config", "cursor", "cli-config.json"),
  ];
  for (const p of candidates) {
    const doc = readJsonSafe(p, null);
    const email = doc?.authInfo?.email || doc?.user?.email || doc?.email;
    if (typeof email === "string" && email.includes("@")) return email.trim();
  }
  return null;
}

function execSecretToolAsync(args, bus) {
  return new Promise((resolve) => {
    execFile(
      "secret-tool",
      args,
      {
        encoding: "utf8",
        timeout: 2200,
        env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus },
      },
      (err, stdout) => {
        if (err) return resolve(null);
        const raw = String(stdout || "").trim();
        resolve(raw || null);
      }
    );
  });
}

async function readCursorAccessTokenAsync() {
  // 1. Check file-based credential store first if present (fast, no subprocess)
  const fileCandidates = [
    path.join(os.homedir(), ".config", "cursor", "auth.json"),
    path.join(os.homedir(), ".cursor", "auth.json"),
  ];
  for (const p of fileCandidates) {
    const doc = readJsonSafe(p, null);
    const tok = doc?.accessToken || doc?.access_token;
    if (typeof tok === "string" && tok.trim().length > 20) {
      return { token: tok.trim(), source: "file" };
    }
  }

  // 2. Read Linux Secret Service keyring via async secret-tool (never blocks event loop)
  const buses = discoverDbusAddresses();
  const lookupPairs = [
    ["lookup", "service", "cursor-credentials", "account", "cursor-user"],
    ["lookup", "service", "cursor-access-token", "account", "cursor-user"],
  ];
  for (const bus of buses) {
    for (const args of lookupPairs) {
      const raw = await execSecretToolAsync(args, bus);
      if (!raw) continue;
      try {
        if (raw.startsWith("{")) {
          const parsed = JSON.parse(raw);
          const tok = parsed?.accessToken || parsed?.access_token;
          if (typeof tok === "string" && tok.trim().length > 20) {
            return { token: tok.trim(), source: "secret-tool" };
          }
        } else if (raw.length > 20) {
          return { token: raw, source: "secret-tool" };
        }
      } catch {
        // try next bus/pair
      }
    }
  }
  return null;
}

function parseTimestampToIso(val) {
  if (!val) return null;
  if (typeof val === "number") {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d{10,16}$/.test(trimmed)) {
      const n = Number(trimmed);
      const ms = trimmed.length >= 13 ? n : n * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

async function probeCursorUsage(force = false) {
  const now = Date.now();
  if (cursorCache) {
    const ttl = cursorCache.ok ? CURSOR_CACHE_TTL_MS : CURSOR_FAIL_TTL_MS;
    if (!force && now - cursorCache.checkedMs < ttl) {
      return cursorCache;
    }
  }

  const email = readCursorEmail();
  const cred = await readCursorAccessTokenAsync();
  if (!cred) {
    cursorCache = {
      checkedMs: now,
      checkedAt: new Date(now).toISOString(),
      ok: false,
      loggedIn: false,
      email,
      error: "Cursor secret-store credentials not found",
    };
    return cursorCache;
  }

  const headers = {
    Authorization: `Bearer ${cred.token}`,
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    Accept: "application/json",
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const [usageResp, planResp] = await Promise.all([
      fetch("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", {
        method: "POST",
        headers,
        body: "{}",
        signal: controller.signal,
      }),
      fetch("https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo", {
        method: "POST",
        headers,
        body: "{}",
        signal: controller.signal,
      }),
    ]);

    const usageData = usageResp.ok ? await usageResp.json().catch(() => ({})) : null;
    const planData = planResp.ok ? await planResp.json().catch(() => ({})) : null;

    if (!usageData && !planData) {
      cursorCache = {
        checkedMs: now,
        checkedAt: new Date(now).toISOString(),
        ok: false,
        loggedIn: true,
        email,
        status: usageResp.status || planResp.status,
        error: `Cursor API returned HTTP ${usageResp.status}/${planResp.status}`,
      };
      return cursorCache;
    }

    const planInfo = planData?.planInfo || {};
    const planUsage = usageData?.planUsage || {};
    const planName =
      planInfo.planName ||
      usageData?.planName ||
      (planInfo.price === "$0/mo" ? "Free" : null) ||
      "Free";
    const price = planInfo.price || null;
    const rawPeriod = String(planInfo.includedUsagePeriod || usageData?.includedUsagePeriod || "");
    const period = rawPeriod.toLowerCase().includes("week") ? "weekly" : "monthly";
    const resetsAt =
      parseTimestampToIso(planInfo.includedUsageResetsAt) ||
      parseTimestampToIso(usageData?.billingCycleEnd) ||
      null;

    // Cursor returns totalPercentUsed (0-100), autoPercentUsed, apiPercentUsed
    const totalPercentUsed =
      typeof planUsage.totalPercentUsed === "number"
        ? planUsage.totalPercentUsed
        : typeof planUsage.autoPercentUsed === "number"
          ? planUsage.autoPercentUsed
          : 0;
    const autoPercentUsed =
      typeof planUsage.autoPercentUsed === "number" ? planUsage.autoPercentUsed : null;
    const apiPercentUsed =
      typeof planUsage.apiPercentUsed === "number" ? planUsage.apiPercentUsed : null;

    const autoBucketModels = Array.isArray(usageData?.autoBucketModels)
      ? usageData.autoBucketModels.filter((m) => typeof m === "string" && m.length > 0)
      : [];

    cursorCache = {
      checkedMs: now,
      checkedAt: new Date(now).toISOString(),
      ok: true,
      loggedIn: true,
      email,
      planName,
      price,
      period,
      resetsAt,
      totalPercentUsed: Math.max(0, Math.min(100, Number(totalPercentUsed) || 0)),
      autoPercentUsed,
      apiPercentUsed,
      autoBucketModels,
      credSource: cred.source,
    };
  } catch (err) {
    cursorCache = {
      checkedMs: now,
      checkedAt: new Date(now).toISOString(),
      ok: false,
      loggedIn: true,
      email,
      error: String((err && err.message) || err),
    };
  } finally {
    clearTimeout(timer);
  }
  return cursorCache;
}

// --- (b) BigModel / ZCode Pay-as-you-go API Connectivity ---
const BIGMODEL_CACHE_TTL_MS = 5 * 60 * 1000;
let bigmodelCache = null;

function readBigModelPaygKey() {
  try {
    const cfgPath = path.join(os.homedir(), ".zcode", "v2", "provider_config.json");
    if (!fs.existsSync(cfgPath)) return null;
    const doc = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const rules = doc?.config?.providerConfigRules?.providerRules;
    if (!Array.isArray(rules)) return null;
    for (const rule of rules) {
      if (rule?.providerId === "bigmodel-api" || rule?.templateId === "bigmodel-api") {
        const key = rule?.config?.access?.apiKey;
        if (typeof key === "string" && key.trim().length > 8) {
          return {
            apiKey: key.trim(),
            group: rule?.config?.group || "standard-personal",
          };
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function probeBigModelPayg(force = false) {
  const now = Date.now();
  if (!force && bigmodelCache && now - bigmodelCache.checkedMs < BIGMODEL_CACHE_TTL_MS) {
    return bigmodelCache;
  }
  const cred = readBigModelPaygKey();
  if (!cred) {
    bigmodelCache = { checkedMs: now, checkedAt: new Date(now).toISOString(), ok: false, configured: false };
    return bigmodelCache;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch("https://open.bigmodel.cn/api/paas/v4/models", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cred.apiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (resp.ok) {
      const body = await resp.json().catch(() => ({}));
      const models = Array.isArray(body?.data) ? body.data : [];
      bigmodelCache = {
        checkedMs: now,
        checkedAt: new Date(now).toISOString(),
        ok: true,
        configured: true,
        modelsCount: models.length,
        group: cred.group,
      };
    } else {
      bigmodelCache = {
        checkedMs: now,
        checkedAt: new Date(now).toISOString(),
        ok: false,
        configured: true,
        status: resp.status,
      };
    }
  } catch {
    bigmodelCache = {
      checkedMs: now,
      checkedAt: new Date(now).toISOString(),
      ok: false,
      configured: true,
      networkError: true,
    };
  } finally {
    clearTimeout(timer);
  }
  return bigmodelCache;
}

// --- (c) CodeBuddy Global & CN Login Detection ---
function detectCodeBuddyVariant(dirName) {
  const base = path.join(os.homedir(), dirName);
  const storageDir = path.join(base, "local_storage");
  let loggedIn = false;
  let accountLabel = null;
  try {
    if (fs.existsSync(storageDir)) {
      const entries = fs.readdirSync(storageDir);
      if (entries.length > 0) loggedIn = true;
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const doc = readJsonSafe(path.join(storageDir, name), null);
        if (!doc || typeof doc !== "object") continue;
        const candidate =
          doc?.email || doc?.user?.email || doc?.userInfo?.email || doc?.userInfo?.nickName || doc?.username;
        if (typeof candidate === "string" && candidate.trim()) {
          accountLabel = candidate.trim();
          loggedIn = true;
          break;
        }
      }
    }
    if (!loggedIn && fs.existsSync(base)) {
      const entries = fs.readdirSync(base);
      if (entries.some((n) => n.includes("auth") || n.includes("token") || n.includes("config"))) {
        loggedIn = true;
      }
    }
  } catch {
    // ignore
  }
  return { exists: fs.existsSync(base), loggedIn, accountLabel };
}

// --- (d) Manual Plan Label Overrides ---
function loadPlanOverrides() {
  const raw = readJsonSafe(OVERRIDES_FILE, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function savePlanOverride(key, planLabel) {
  const cur = loadPlanOverrides();
  const cleanKey = String(key || "").trim();
  const cleanVal = typeof planLabel === "string" ? planLabel.trim().slice(0, 48) : "";
  if (!cleanKey) return cur;
  if (!cleanVal) {
    delete cur[cleanKey];
  } else {
    cur[cleanKey] = cleanVal;
  }
  writeJsonAtomic(OVERRIDES_FILE, cur);
  return cur;
}

async function enrichUsageLimitsResponse(payload, isRefresh, refreshIds = null) {
  if (!payload || !Array.isArray(payload.reports)) return payload;

  const hasFilter = Array.isArray(refreshIds) && refreshIds.length > 0;
  const shouldRefreshSource = (matcher) =>
    isRefresh && (!hasFilter || refreshIds.some((id) => matcher(String(id || ""))));

  const needsBigModel = payload.reports.some(
    (r) =>
      r?.source === "zhipu" &&
      r?.state?.kind === "unavailable" &&
      r?.state?.problem?.kind === "no_subscription"
  );
  const hasCursorReport = payload.reports.some((r) => r?.source === "cursor");
  const refreshCursor = shouldRefreshSource((id) => id.toLowerCase().includes("cursor"));
  const refreshBigModel = shouldRefreshSource((id) => {
    const low = id.toLowerCase();
    return low.includes("zhipu") || low.includes("bigmodel") || low.includes("zcode");
  });

  const [bigModelProbe, cursorProbeRaw] = await Promise.all([
    needsBigModel ? probeBigModelPayg(refreshBigModel) : Promise.resolve(null),
    hasCursorReport ? probeCursorUsage(refreshCursor) : Promise.resolve(null),
  ]);

  if (cursorProbeRaw && cursorProbeRaw.ok) {
    cursorLastGood = cursorProbeRaw;
  }
  const cursorProbe =
    cursorProbeRaw && cursorProbeRaw.ok
      ? cursorProbeRaw
      : !refreshCursor && cursorLastGood && Date.now() - cursorLastGood.checkedMs < 15 * 60_000
        ? cursorLastGood
        : cursorProbeRaw;

  // 1. Apply Cursor live usage & plan
  if (cursorProbe && cursorProbe.ok) {
    for (const r of payload.reports) {
      if (r?.source !== "cursor") continue;
      const windows = [
        {
          id: cursorProbe.period === "weekly" ? "weekly" : "monthly",
          kind: cursorProbe.period === "weekly" ? "weekly" : "monthly",
          label: cursorProbe.period === "weekly" ? "Weekly Included" : "Billing Cycle",
          scope_label: cursorProbe.planName ? `${cursorProbe.planName} Plan` : null,
          used_percent: cursorProbe.totalPercentUsed,
          resets_at: cursorProbe.resetsAt,
          duration_mins: cursorProbe.period === "weekly" ? 10080 : 43200,
          model_scope: cursorProbe.autoBucketModels || [],
        },
      ];
      if (
        typeof cursorProbe.apiPercentUsed === "number" &&
        cursorProbe.apiPercentUsed > 0
      ) {
        windows.push({
          id: "cursor:api-usage",
          kind: "other",
          label: "API Pool",
          scope_label: "API Models",
          used_percent: Math.max(0, Math.min(100, cursorProbe.apiPercentUsed)),
          resets_at: cursorProbe.resetsAt,
          duration_mins: null,
          model_scope: [],
        });
      }
      r.provider_name = r.provider_name || "Cursor";
      r.plan_label = cursorProbe.planName;
      if (cursorProbe.email && !r.account_label) {
        r.account_label = cursorProbe.email;
      }
      r.checked_at = cursorProbe.checkedAt;
      r.succeeded_at = cursorProbe.checkedAt;
      r.live_at = cursorProbe.checkedAt;
      r.state = {
        kind: "available",
        windows,
        balances: [],
        reset_credits: null,
      };
    }
  }

  // 2. Apply BigModel / ZCode PAYG status
  if (bigModelProbe && bigModelProbe.ok) {
    for (const r of payload.reports) {
      if (
        r?.source === "zhipu" &&
        r?.state?.kind === "unavailable" &&
        r?.state?.problem?.kind === "no_subscription"
      ) {
        r.provider_name = "BigModel / ZCode";
        r.plan_label = "按量 API 已连接";
        r.checked_at = bigModelProbe.checkedAt;
        r.succeeded_at = bigModelProbe.checkedAt;
        r.live_at = bigModelProbe.checkedAt;
        r.state = {
          kind: "unavailable",
          problem: {
            kind: "no_subscription",
            message: `bigmodel_payg_connected:${bigModelProbe.modelsCount}`,
          },
          last: null,
        };
      }
    }
  }

  // 3. Inject honest CodeBuddy (国际版) & CodeBuddy CN cards
  const nowIso = new Date().toISOString();
  const cbGlobal = detectCodeBuddyVariant(".codebuddy");
  const cbCn = detectCodeBuddyVariant(".codebuddy-cn");
  const existingIds = new Set(payload.reports.map((r) => r?.id));

  const injectCodeBuddyCard = (id, variant, label, info) => {
    if (existingIds.has(id)) return;
    if (!info.exists && !info.loggedIn) return;
    payload.reports.push({
      id,
      source: "extension",
      provider_name: label,
      account_label: info.accountLabel,
      plan_label: info.loggedIn ? "已登录 · 官网查积分" : "未登录",
      agents: ["code_buddy"],
      state: {
        kind: "unavailable",
        problem: {
          kind: "no_subscription",
          message: `codebuddy_console_link:${variant}:${info.loggedIn ? "signed_in" : "signed_out"}`,
        },
        last: null,
      },
      checked_at: nowIso,
      succeeded_at: info.loggedIn ? nowIso : null,
      live_at: null,
      refresh: "manual",
      retry_at: null,
      next_read_at: null,
      fetching: false,
      rejections: [],
      extension: {
        instance: "codeg.codebuddy",
        source: variant,
      },
    });
  };
  injectCodeBuddyCard("codebuddy:global", "global", "CodeBuddy (国际版)", cbGlobal);
  injectCodeBuddyCard("codebuddy:cn", "cn", "CodeBuddy CN", cbCn);

  // 4. Apply manual plan overrides ONLY when official plan_label is empty/null
  const overrides = loadPlanOverrides();
  for (const r of payload.reports) {
    if (!r) continue;
    if (!r.plan_label) {
      const ov = overrides[r.id] || overrides[r.source];
      if (typeof ov === "string" && ov.trim()) {
        r.plan_label = ov.trim();
      }
    }
  }

  return payload;
}

// ---------------------------------------------------------------------------
// 4. Multi-Agent Group Chat Studio (/api/custom/groups*)
// ---------------------------------------------------------------------------
const DEFAULT_COLLAB_PROMPT = [
  "你正在参与一个多智能体协同群组（Multi-Agent Group Chat）。",
  "规则：",
  "1. 每次发言前先阅读房间里的历史上下文（含原会话导入上下文和其他智能体的发言）。",
  "2. 明确区分自己的角色分工，不要重复其他智能体已经给出的相同结论；可以直接补充、质疑、验证或承接前一位成员的工作。",
  "3. 若用户用 @ 单独点名了你，重点回应点名任务；若为全体广播或 @所有人，请从你的专长视角简洁给出可执行建议。",
  "4. 回复直接给出核心内容，不要在正文开头重复自己的名字标签。",
].join("\n");

const MEMBER_COLORS = [
  "#3b82f6",
  "#10b981",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#6366f1",
];

function loadGroupsStore() {
  const doc = readJsonSafe(GROUPS_FILE, { version: 1, groups: [] });
  if (!doc || !Array.isArray(doc.groups)) return { version: 1, groups: [] };
  return doc;
}

function saveGroupsStore(store) {
  writeJsonAtomic(GROUPS_FILE, store);
}

function extractTurnText(turn) {
  if (!turn || !Array.isArray(turn.blocks)) return "";
  const parts = [];
  for (const b of turn.blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      parts.push(b.text.trim());
    } else if (b.type === "turn_error" && typeof b.message === "string" && b.message.trim()) {
      parts.push(`[错误] ${b.message.trim()}`);
    }
  }
  return parts.join("\n").trim();
}

function formatSeedTurns(turns, maxTurns = 12) {
  if (!Array.isArray(turns) || turns.length === 0) return { summary: "", previewMessages: [] };
  const slice = turns.slice(-maxTurns);
  const lines = [];
  const previewMessages = [];
  for (const t of slice) {
    const role = t?.role === "user" ? "用户" : t?.role === "assistant" ? "原智能体" : "系统";
    const txt = extractTurnText(t);
    if (!txt) continue;
    const clipped = txt.length > 900 ? `${txt.slice(0, 900)}…` : txt;
    lines.push(`[${role}]: ${clipped}`);
    previewMessages.push({
      id: `seed_${crypto.randomBytes(4).toString("hex")}`,
      role: t?.role === "user" ? "user" : "assistant",
      senderId: t?.role === "user" ? "user" : "seed_origin",
      senderName: t?.role === "user" ? "我（原会话）" : "原会话智能体",
      agentType: null,
      color: t?.role === "user" ? "#64748b" : "#94a3b8",
      text: clipped,
      mentions: [],
      status: "done",
      isSeed: true,
      createdAt: t?.timestamp || new Date().toISOString(),
    });
  }
  return {
    summary: lines.join("\n\n"),
    previewMessages: previewMessages.slice(-6),
  };
}

function normalizeMembers(rawMembers) {
  if (!Array.isArray(rawMembers)) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawMembers.length; i++) {
    const m = rawMembers[i];
    if (!m || typeof m.agentType !== "string" || !m.agentType.trim()) continue;
    const agentType = m.agentType.trim();
    if (seen.has(agentType)) continue;
    seen.add(agentType);
    out.push({
      agentType,
      displayName: (typeof m.displayName === "string" && m.displayName.trim()) || agentType,
      rolePrompt: typeof m.rolePrompt === "string" ? m.rolePrompt.trim() : "",
      color: (typeof m.color === "string" && m.color.trim()) || MEMBER_COLORS[out.length % MEMBER_COLORS.length],
      conversationId: typeof m.conversationId === "number" ? m.conversationId : null,
      lastSeenMsgIndex: typeof m.lastSeenMsgIndex === "number" ? m.lastSeenMsgIndex : 0,
    });
  }
  return out;
}

function parseMentionsFromText(text, explicitMentions, members) {
  const textStr = String(text || "");
  const lowered = textStr.toLowerCase();
  const allMatch =
    lowered.includes("@所有人") ||
    /(?:^|\s)@(?:all|everyone)(?:\s|$|[,，。:!！?？])/i.test(textStr) ||
    (Array.isArray(explicitMentions) &&
      explicitMentions.some((x) => x === "all" || x === "所有人"));

  if (allMatch) {
    return {
      isBroadcast: true,
      mentions: ["所有人"],
      targets: members.map((m) => m.agentType),
    };
  }

  const matchedSet = new Set();
  const displayMentions = [];

  if (Array.isArray(explicitMentions)) {
    for (const raw of explicitMentions) {
      const m = members.find(
        (x) =>
          x.agentType.toLowerCase() === String(raw).toLowerCase() ||
          x.displayName.toLowerCase() === String(raw).toLowerCase()
      );
      if (m && !matchedSet.has(m.agentType)) {
        matchedSet.add(m.agentType);
        displayMentions.push(m.displayName);
      }
    }
  }

  for (const m of members) {
    const candidates = [m.displayName, m.agentType, m.agentType.replace(/_/g, "-")];
    for (const c of candidates) {
      if (!c) continue;
      const needle = `@${c.toLowerCase()}`;
      if (lowered.includes(needle)) {
        if (!matchedSet.has(m.agentType)) {
          matchedSet.add(m.agentType);
          displayMentions.push(m.displayName);
        }
        break;
      }
    }
  }

  if (matchedSet.size === 0) {
    return {
      isBroadcast: true,
      mentions: [],
      targets: members.map((m) => m.agentType),
    };
  }

  return {
    isBroadcast: false,
    mentions: displayMentions,
    targets: Array.from(matchedSet),
  };
}

async function resolveFolderIdForDir(workingDir, authHeader) {
  try {
    const history = await callCoreApi("/api/load_folder_history", {}, 8000, authHeader);
    if (Array.isArray(history)) {
      if (workingDir) {
        const exact = history.find((f) => f && f.path === workingDir);
        if (exact && typeof exact.id === "number") return exact.id;
      }
      if (history.length > 0 && typeof history[0].id === "number" && !workingDir) {
        return history[0].id;
      }
    }
  } catch {
    // ignore
  }
  if (workingDir && fs.existsSync(workingDir)) {
    try {
      const opened = await callCoreApi("/api/open_folder", { path: workingDir }, 8000, authHeader);
      if (typeof opened === "number") return opened;
      if (opened && typeof opened.id === "number") return opened.id;
    } catch {
      // ignore
    }
  }
  return null;
}

// Real-time SSE subscribers & active cancellable jobs for Multi-Agent Group Chat
const groupSseClients = new Map(); // groupId -> Set<http.ServerResponse>
const activeGroupJobs = new Map(); // `${groupId}:${agentType}` -> { cancelled, connectionId, placeholderMsgId }

function broadcastGroupSnapshot(group) {
  if (!group?.id) return;
  const set = groupSseClients.get(group.id);
  if (!set || set.size === 0) return;
  const payload = `event: group\ndata: ${JSON.stringify({ ok: true, group })}\n\n`;
  for (const client of Array.from(set)) {
    try {
      client.write(payload);
    } catch {
      set.delete(client);
    }
  }
}

function extractTurnToolSummary(turn) {
  if (!turn || !Array.isArray(turn.blocks)) return "";
  const names = [];
  for (const b of turn.blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "tool_use" || b.type === "tool_call" || b.tool_name || b.name) {
      const n = String(b.tool_name || b.name || b.title || "").trim();
      if (n && !names.includes(n)) names.push(n);
    }
  }
  if (names.length === 0) return "";
  return `工具调用 (${names.length}): ${names.slice(-4).join(", ")}`;
}

function updateGroupMessage(groupId, msgId, patch) {
  const store = loadGroupsStore();
  const g = store.groups.find((x) => x.id === groupId);
  if (!g) return;
  const msg = g.messages.find((m) => m.id === msgId);
  if (!msg) return;
  Object.assign(msg, patch);
  g.updatedAt = new Date().toISOString();
  saveGroupsStore(store);
  broadcastGroupSnapshot(g);
}

function updateGroupMemberState(groupId, agentType, patch) {
  const store = loadGroupsStore();
  const g = store.groups.find((x) => x.id === groupId);
  if (!g) return;
  const mem = g.members.find((m) => m.agentType === agentType);
  if (!mem) return;
  Object.assign(mem, patch);
  saveGroupsStore(store);
  broadcastGroupSnapshot(g);
}

async function dispatchMemberReply({
  groupId,
  member,
  placeholderMsgId,
  promptText,
  workingDir,
  folderId,
  groupTitle,
  authHeader,
}) {
  const jobKey = `${groupId}:${member.agentType}`;
  const jobState = { cancelled: false, connectionId: null, placeholderMsgId };
  activeGroupJobs.set(jobKey, jobState);
  let connectionId = null;
  let finalReplyText = "";
  try {
    let convId = member.conversationId;
    let resolvedFolderId = folderId;
    if (!resolvedFolderId) {
      resolvedFolderId = await resolveFolderIdForDir(workingDir, authHeader);
    }
    if (!resolvedFolderId) {
      throw new Error("未找到可用的工作区目录（folderId），请先选择一个有效工作区。");
    }

    if (!convId) {
      convId = await callCoreApi(
        "/api/create_conversation",
        {
          folderId: resolvedFolderId,
          agentType: member.agentType,
          title: `[群组] ${groupTitle} · ${member.displayName}`,
        },
        15_000,
        authHeader
      );
      if (typeof convId === "number") {
        updateGroupMemberState(groupId, member.agentType, { conversationId: convId });
      }
    }

    // Snapshot previous turn count before prompting
    let prevTurnCount = 0;
    try {
      const before = await callCoreApi(
        "/api/get_folder_conversation",
        { conversationId: convId, tailTurns: 10 },
        8000,
        authHeader
      );
      prevTurnCount =
        typeof before?.turns_total === "number"
          ? before.turns_total
          : Array.isArray(before?.turns)
            ? before.turns.length
            : 0;
    } catch {
      prevTurnCount = 0;
    }

    connectionId = await callCoreApi(
      "/api/acp_connect",
      {
        agentType: member.agentType,
        workingDir: workingDir || null,
        sessionId: null,
        preferredModeId: null,
        preferredConfigValues: null,
        conversationId: convId,
      },
      30_000,
      authHeader
    );
    jobState.connectionId = connectionId;
    if (jobState.cancelled) {
      return "";
    }

    await callCoreApi(
      "/api/acp_prompt",
      {
        connectionId,
        blocks: [{ type: "text", text: promptText }],
        folderId: resolvedFolderId,
        conversationId: convId,
        clientMessageId: `grp_${groupId}_${placeholderMsgId}`,
      },
      25_000,
      authHeader
    );

    // Stream live updates to SSE clients at 600ms cadence until assistant turn settles
    const deadline = Date.now() + 180_000;
    let lastLiveText = "";
    let lastToolSummary = "";
    let stableTicks = 0;
    let settled = false;

    while (Date.now() < deadline) {
      if (jobState.cancelled) {
        settled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 600));
      if (jobState.cancelled) {
        settled = true;
        break;
      }
      let detail = null;
      try {
        detail = await callCoreApi(
          "/api/get_folder_conversation",
          { conversationId: convId, tailTurns: 6 },
          10_000,
          authHeader
        );
      } catch {
        continue;
      }

      const turns = Array.isArray(detail?.turns) ? detail.turns : [];
      const total = typeof detail?.turns_total === "number" ? detail.turns_total : turns.length;
      const inFlight = Boolean(detail?.in_flight_user_turn_id);

      // Find the newest assistant or system error turn after prevTurnCount
      const offset = typeof detail?.turns_offset === "number" ? detail.turns_offset : Math.max(0, total - turns.length);
      let newestAssistant = null;
      let newestError = null;
      for (let i = turns.length - 1; i >= 0; i--) {
        const absIdx = offset + i;
        if (absIdx < prevTurnCount) break;
        const t = turns[i];
        if (t?.role === "assistant" && !newestAssistant) {
          newestAssistant = t;
        } else if (t?.role === "system" && Array.isArray(t.blocks)) {
          const errBlk = t.blocks.find((b) => b?.type === "turn_error");
          if (errBlk && !newestError) newestError = errBlk.message || "Agent turn failed";
        }
      }

      if (newestError && !inFlight) {
        updateGroupMessage(groupId, placeholderMsgId, {
          status: "error",
          text: newestError,
          updatedAt: new Date().toISOString(),
        });
        settled = true;
        break;
      }

      if (newestAssistant) {
        const text = extractTurnText(newestAssistant);
        const toolSummary = extractTurnToolSummary(newestAssistant);
        if ((text && text !== lastLiveText) || (toolSummary && toolSummary !== lastToolSummary)) {
          if (text) lastLiveText = text;
          if (toolSummary) lastToolSummary = toolSummary;
          stableTicks = 0;
          updateGroupMessage(groupId, placeholderMsgId, {
            text: lastLiveText,
            toolSummary: lastToolSummary || undefined,
            status: inFlight ? "thinking" : "done",
            updatedAt: new Date().toISOString(),
          });
        } else if (text) {
          stableTicks += 1;
        }

        if (!inFlight && (text || newestAssistant.completed_at)) {
          finalReplyText = text || "（该智能体已完成操作，未返回额外文本）";
          updateGroupMessage(groupId, placeholderMsgId, {
            text: finalReplyText,
            toolSummary: lastToolSummary || undefined,
            status: "done",
            updatedAt: new Date().toISOString(),
          });
          settled = true;
          break;
        }
        // Fallback if backend leaves in_flight null/stale after identical completed text
        if (newestAssistant.completed_at && text && stableTicks >= 3) {
          finalReplyText = text;
          updateGroupMessage(groupId, placeholderMsgId, {
            text,
            toolSummary: lastToolSummary || undefined,
            status: "done",
            updatedAt: new Date().toISOString(),
          });
          settled = true;
          break;
        }
      } else if (!inFlight && total > prevTurnCount) {
        stableTicks += 1;
        if (stableTicks >= 6) break;
      }
    }

    if (!settled && !jobState.cancelled) {
      finalReplyText = lastLiveText || "";
      updateGroupMessage(groupId, placeholderMsgId, {
        text: lastLiveText || "响应超时（180s），请检查该智能体的 CLI 登录状态或重试。",
        toolSummary: lastToolSummary || undefined,
        status: lastLiveText ? "done" : "error",
        updatedAt: new Date().toISOString(),
      });
    }
    return finalReplyText || lastLiveText;
  } catch (err) {
    if (!jobState.cancelled) {
      updateGroupMessage(groupId, placeholderMsgId, {
        status: "error",
        text: String((err && err.message) || err),
        updatedAt: new Date().toISOString(),
      });
    }
    return "";
  } finally {
    if (activeGroupJobs.get(jobKey) === jobState) {
      activeGroupJobs.delete(jobKey);
    }
    if (connectionId) {
      callCoreApi("/api/acp_disconnect", { connectionId, onlyIfIdle: true }, 5000, authHeader).catch(() => {});
    }
  }
}

async function handleGroupsAPI(req, res, pathname) {
  const authHeader = req.headers.authorization || null;

  // GET /api/custom/groups
  if (pathname === "/api/custom/groups" && req.method === "GET") {
    const store = loadGroupsStore();
    const sorted = [...store.groups].sort((a, b) =>
      String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
    );
    sendJson(res, 200, { ok: true, groups: sorted });
    return;
  }

  // POST /api/custom/groups (create group, optionally seeded from existing Harness conversation)
  if (pathname === "/api/custom/groups" && req.method === "POST") {
    try {
      const raw = await readRequestBody(req);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      const members = normalizeMembers(body.members || []);
      if (members.length === 0) {
        sendJson(res, 400, { ok: false, error: "请至少选择 1 个智能体加入群组" });
        return;
      }

      let seedSummary = "";
      let seedMessages = [];
      let workingDir = typeof body.workingDir === "string" ? body.workingDir.trim() : "";
      let folderId = typeof body.folderId === "number" ? body.folderId : null;
      let sourceMeta = null;

      if (body.sourceConversation && typeof body.sourceConversation === "object") {
        const sc = body.sourceConversation;
        sourceMeta = {
          folderConversationId: typeof sc.folderConversationId === "number" ? sc.folderConversationId : null,
          conversationId: typeof sc.conversationId === "string" ? sc.conversationId : null,
          agentType: typeof sc.agentType === "string" ? sc.agentType : null,
          title: typeof sc.title === "string" ? sc.title : null,
        };
        try {
          let detail = null;
          if (typeof sc.folderConversationId === "number") {
            detail = await callCoreApi(
              "/api/get_folder_conversation",
              { conversationId: sc.folderConversationId, tailTurns: 12 },
              10_000,
              authHeader
            );
          } else if (sc.agentType && sc.conversationId) {
            detail = await callCoreApi(
              "/api/get_conversation",
              { agentType: sc.agentType, conversationId: String(sc.conversationId) },
              10_000,
              authHeader
            );
          }
          if (detail) {
            const seeded = formatSeedTurns(detail.turns || [], 12);
            seedSummary = seeded.summary;
            seedMessages = seeded.previewMessages;
            if (!workingDir && detail?.summary?.folder_path) {
              workingDir = detail.summary.folder_path;
            }
            if (!folderId && typeof detail?.summary?.folder_id === "number") {
              folderId = detail.summary.folder_id;
            }
          }
        } catch (err) {
          seedSummary = `（原会话上下文读取受限：${String((err && err.message) || err)}）`;
        }
      }

      if (!folderId && workingDir) {
        folderId = await resolveFolderIdForDir(workingDir, authHeader);
      }

      const injectPromptOnCreate = body.injectPrompt === true;
      const reuseSourceSession = body.reuseSourceSession !== false;
      const boundMembers = bindSourceConversationMembers(
        members,
        sourceMeta,
        reuseSourceSession
      );
      const nowIso = new Date().toISOString();
      const group = {
        id: `grp_${crypto.randomBytes(6).toString("hex")}`,
        title:
          (typeof body.title === "string" && body.title.trim()) ||
          (sourceMeta?.title ? `协作群：${sourceMeta.title}` : `多智能体群组 ${new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`),
        workingDir,
        folderId,
        collabPrompt:
          typeof body.collabPrompt === "string" && body.collabPrompt.trim()
            ? body.collabPrompt.trim()
            : DEFAULT_COLLAB_PROMPT,
        promptInjected: injectPromptOnCreate,
        reuseSourceSession,
        sourceConversation: sourceMeta,
        seedContext: seedSummary,
        members: boundMembers,
        messages: seedMessages,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const store = loadGroupsStore();
      store.groups.unshift(group);
      saveGroupsStore(store);
      sendJson(res, 200, { ok: true, group });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
    }
    return;
  }

  // Match /api/custom/groups/:id and /api/custom/groups/:id/send
  const rest = pathname.slice("/api/custom/groups/".length);
  const parts = rest.split("/").filter(Boolean);
  const groupId = parts[0];
  const action = parts[1] || "";

  if (!groupId) {
    sendJson(res, 404, { ok: false, error: "group id required" });
    return;
  }

  if (!action && req.method === "GET") {
    const store = loadGroupsStore();
    const group = store.groups.find((g) => g.id === groupId);
    if (!group) {
      sendJson(res, 404, { ok: false, error: "group not found" });
      return;
    }
    sendJson(res, 200, { ok: true, group });
    return;
  }

  if (!action && req.method === "PATCH") {
    try {
      const raw = await readRequestBody(req);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      const store = loadGroupsStore();
      const group = store.groups.find((g) => g.id === groupId);
      if (!group) {
        sendJson(res, 404, { ok: false, error: "group not found" });
        return;
      }
      if (typeof body.title === "string" && body.title.trim()) group.title = body.title.trim();
      if (typeof body.collabPrompt === "string") group.collabPrompt = body.collabPrompt.trim();
      if (typeof body.workingDir === "string") group.workingDir = body.workingDir.trim();
      if (Array.isArray(body.members)) {
        const prevMap = new Map(group.members.map((m) => [m.agentType, m]));
        group.members = normalizeMembers(body.members).map((m) => {
          const prev = prevMap.get(m.agentType);
          return prev
            ? { ...m, conversationId: prev.conversationId, lastSeenMsgIndex: prev.lastSeenMsgIndex }
            : m;
        });
      }
      group.updatedAt = new Date().toISOString();
      saveGroupsStore(store);
      sendJson(res, 200, { ok: true, group });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
    }
    return;
  }

  if (!action && req.method === "DELETE") {
    const store = loadGroupsStore();
    const before = store.groups.length;
    store.groups = store.groups.filter((g) => g.id !== groupId);
    if (store.groups.length === before) {
      sendJson(res, 404, { ok: false, error: "group not found" });
      return;
    }
    saveGroupsStore(store);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (action === "events" && req.method === "GET") {
    const store = loadGroupsStore();
    const group = store.groups.find((g) => g.id === groupId);
    if (!group) {
      sendJson(res, 404, { ok: false, error: "group not found" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: group\ndata: ${JSON.stringify({ ok: true, group })}\n\n`);
    let set = groupSseClients.get(groupId);
    if (!set) {
      set = new Set();
      groupSseClients.set(groupId, set);
    }
    set.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
        set.delete(res);
      }
    }, 15_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      set.delete(res);
      if (set.size === 0) groupSseClients.delete(groupId);
    });
    return;
  }

  if (action === "members" && parts[2] && parts[3] === "cancel" && req.method === "POST") {
    const agentType = decodeURIComponent(parts[2]);
    const jobKey = `${groupId}:${agentType}`;
    const job = activeGroupJobs.get(jobKey);
    if (job) {
      job.cancelled = true;
      if (job.connectionId) {
        callCoreApi("/api/acp_cancel", { connectionId: job.connectionId }, 5000, authHeader).catch(() => {});
      }
      updateGroupMessage(groupId, job.placeholderMsgId, {
        status: "cancelled",
        text: "（已由用户手动停止该成员本轮输出）",
        updatedAt: new Date().toISOString(),
      });
    } else {
      // Mark any stale thinking message for this member as cancelled
      const store = loadGroupsStore();
      const g = store.groups.find((x) => x.id === groupId);
      if (g) {
        const stale = [...g.messages].reverse().find((m) => m.agentType === agentType && m.status === "thinking");
        if (stale) {
          updateGroupMessage(groupId, stale.id, {
            status: "cancelled",
            text: stale.text || "（已停止）",
            updatedAt: new Date().toISOString(),
          });
        }
      }
    }
    const latest = loadGroupsStore().groups.find((x) => x.id === groupId) || null;
    sendJson(res, 200, { ok: true, group: latest });
    return;
  }

  if (action === "inject-prompt" && req.method === "POST") {
    try {
      const raw = await readRequestBody(req);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      const store = loadGroupsStore();
      const group = store.groups.find((g) => g.id === groupId);
      if (!group) {
        sendJson(res, 404, { ok: false, error: "group not found" });
        return;
      }
      if (typeof body.collabPrompt === "string" && body.collabPrompt.trim()) {
        group.collabPrompt = body.collabPrompt.trim();
      }
      group.promptInjected = true;
      for (const m of group.members || []) {
        m.promptInjectedApplied = false;
      }
      group.messages.push({
        id: `sys_${crypto.randomBytes(4).toString("hex")}`,
        role: "system",
        senderId: "system",
        senderName: "系统",
        agentType: null,
        color: "#64748b",
        text: "已确认向全体成员注入协作提示词，后续发送消息将携带该协作协议。",
        mentions: [],
        status: "done",
        isSeed: true,
        createdAt: new Date().toISOString(),
      });
      group.updatedAt = new Date().toISOString();
      saveGroupsStore(store);
      sendJson(res, 200, { ok: true, group });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
    }
    return;
  }

  if (action === "send" && req.method === "POST") {
    try {
      const raw = await readRequestBody(req);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        sendJson(res, 400, { ok: false, error: "消息内容不能为空" });
        return;
      }

      const store = loadGroupsStore();
      const group = store.groups.find((g) => g.id === groupId);
      if (!group) {
        sendJson(res, 404, { ok: false, error: "group not found" });
        return;
      }
      if (!Array.isArray(group.members) || group.members.length === 0) {
        sendJson(res, 400, { ok: false, error: "群组中暂无智能体成员" });
        return;
      }

      const routing = parseMentionsFromText(text, body.mentions, group.members);
      const nowIso = new Date().toISOString();
      const userMsg = {
        id: `msg_${crypto.randomBytes(5).toString("hex")}`,
        role: "user",
        senderId: "user",
        senderName: "我",
        agentType: null,
        color: "#0ea5e9",
        text,
        mentions: routing.mentions,
        targetAgentTypes: routing.targets,
        isBroadcast: routing.isBroadcast,
        status: "done",
        createdAt: nowIso,
      };
      group.messages.push(userMsg);

      const recentTranscript = group.messages
        .filter((m) => !m.isSeed && m.status !== "thinking")
        .slice(-14)
        .map((m) => {
          const tag = m.role === "user" ? "我" : `${m.senderName} (${m.agentType || "Agent"})`;
          return `[${tag}]: ${m.text}`;
        })
        .join("\n\n");

      const rosterLine = group.members
        .map((m) => `- ${m.displayName} (${m.agentType})${m.rolePrompt ? `：${m.rolePrompt}` : ""}`)
        .join("\n");

      const dispatchJobs = [];
      for (const targetType of routing.targets) {
        const member = group.members.find((m) => m.agentType === targetType);
        if (!member) continue;
        const placeholderId = `msg_${crypto.randomBytes(5).toString("hex")}`;
        group.messages.push({
          id: placeholderId,
          role: "assistant",
          senderId: member.agentType,
          senderName: member.displayName,
          agentType: member.agentType,
          color: member.color,
          text: "",
          mentions: [],
          replyTo: userMsg.id,
          status: "thinking",
          createdAt: new Date().toISOString(),
        });

        const built = buildMemberTurnPrompt({
          group,
          member,
          routing,
          recentTranscript,
          rosterLine,
          defaultCollabPrompt: DEFAULT_COLLAB_PROMPT,
        });
        if (built.markPromptInjectedApplied) {
          member.promptInjectedApplied = true;
        }
        if (built.markSeedContextApplied) {
          member.seedContextApplied = true;
        }

        dispatchJobs.push({
          groupId: group.id,
          member: { ...member },
          placeholderMsgId: placeholderId,
          promptText: built.promptText,
          workingDir: group.workingDir,
          folderId: group.folderId,
          groupTitle: group.title,
          authHeader,
        });
      }

      group.updatedAt = new Date().toISOString();
      saveGroupsStore(store);
      broadcastGroupSnapshot(group);

      const relayMode = body.relayMode === "sequential_relay" ? "sequential_relay" : "parallel";

      // Return immediately with placeholders; run ACP dispatches concurrently or sequentially (relay)
      sendJson(res, 200, { ok: true, group, routing, relayMode });

      if (!body.dryRun) {
        if (relayMode === "sequential_relay" && dispatchJobs.length > 1) {
          void (async () => {
            const relayHistory = [];
            for (const job of dispatchJobs) {
              if (relayHistory.length > 0) {
                const handoffBlock = relayHistory
                  .map((h) => `[本轮前序成员 ${h.name} 已完成的输出]:\n${h.text}`)
                  .join("\n\n");
                job.promptText = `${job.promptText}\n\n=== 顺序接力上下文（请基于前序成员输出继续评审/补充/执行） ===\n${handoffBlock}`;
              }
              const replyText = await dispatchMemberReply(job);
              if (replyText) {
                relayHistory.push({ name: job.member.displayName, text: replyText });
              }
            }
          })();
        } else {
          for (const job of dispatchJobs) {
            void dispatchMemberReply(job);
          }
        }
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "unknown groups route" });
}

// ---------------------------------------------------------------------------
// 5. Static Sidecar Assets & Usage Limits Proxy
// ---------------------------------------------------------------------------
function serveStaticFile(res, filePath, contentType) {
  try {
    const buf = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": buf.length,
      "Cache-Control": "no-cache, no-store, must-revalidate",
    });
    res.end(buf);
  } catch (err) {
    sendJson(res, 404, { ok: false, error: String((err && err.message) || err) });
  }
}

async function proxyUsageLimits(req, res, pathname) {
  try {
    const body = await readRequestBody(req);
    let refreshIds = null;
    if (pathname === "/api/usage_limits_refresh" && body.length > 0) {
      try {
        const parsedReq = JSON.parse(body.toString("utf8"));
        if (Array.isArray(parsedReq?.ids)) {
          refreshIds = parsedReq.ids;
        }
      } catch {
        refreshIds = null;
      }
    }
    const headers = { ...req.headers };
    delete headers["accept-encoding"];
    headers.host = `${UPSTREAM_HOST}:${UPSTREAM_PORT}`;
    headers["content-length"] = String(body.length);

    const upstreamReq = http.request(
      {
        hostname: UPSTREAM_HOST,
        port: UPSTREAM_PORT,
        path: req.url,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        const chunks = [];
        upstreamRes.on("data", (c) => chunks.push(c));
        upstreamRes.on("end", async () => {
          const raw = Buffer.concat(chunks);
          const outHeaders = { ...upstreamRes.headers };
          delete outHeaders["content-encoding"];
          delete outHeaders["transfer-encoding"];
          const ct = String(outHeaders["content-type"] || "");
          if (upstreamRes.statusCode === 200 && ct.includes("application/json")) {
            try {
              const parsed = JSON.parse(raw.toString("utf8"));
              const enriched = await enrichUsageLimitsResponse(
                parsed,
                pathname === "/api/usage_limits_refresh",
                refreshIds
              );
              const outBuf = Buffer.from(JSON.stringify(enriched), "utf8");
              outHeaders["content-length"] = String(outBuf.length);
              res.writeHead(200, outHeaders);
              res.end(outBuf);
              return;
            } catch {
              // fall through to raw pass-through
            }
          }
          outHeaders["content-length"] = String(raw.length);
          res.writeHead(upstreamRes.statusCode || 502, outHeaders);
          res.end(raw);
        });
      }
    );
    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: "Upstream unavailable", detail: err.message });
      }
    });
    upstreamReq.end(body);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: String((err && err.message) || err) });
    }
  }
}

// ---------------------------------------------------------------------------
// 6. HTTP Server Bootstrap (127.0.0.1:13089 ONLY)
// ---------------------------------------------------------------------------
async function main() {
  await mountMpkgWallpaperPlugin();

  const installer = createInstallerManager({
    dataDir: CODEG_DATA_DIR,
    callCoreApi,
    readJsonSafe,
    writeJsonAtomic,
    sendJson,
    readRequestBody,
  });
  installer.scheduleStartupSeed();

  const cloudflare = createCloudflareManager({
    dataDir: CODEG_DATA_DIR,
    publicPort: PUBLIC_PORT,
    readJsonSafe,
    writeJsonAtomic,
    sendJson,
    readRequestBody,
  });
  cloudflare.restoreOnStartup();

  const webloader = createWebloaderHandler({ rootDir: BUILTIN_RENDERER_DIR });
  const wallpaperLogs = createWallpaperLogStore({ dataDir: CODEG_DATA_DIR });
  const adbConnections = createAdbConnectionsManager({
    dataDir: CODEG_DATA_DIR,
    readJsonSafe,
    writeJsonAtomic,
    sendJson,
    readRequestBody,
  });

  const server = http.createServer((req, res) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      urlObj = { pathname: (req.url || "/").split("?")[0], searchParams: new URLSearchParams() };
    }
    const pathname = urlObj.pathname;

    // 1. Health & Static Sidecar Assets
    if (pathname === "/sidecar/health") {
      sendJson(res, 200, {
        ok: true,
        mode: "codeg-plugins",
        listen: `${PLUGINS_HOST}:${PLUGINS_PORT}`,
        upstream: `${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
        builtinSceneRenderer: webloader.isAvailable(),
        mpwLoaded,
        mpwLoadError,
        mpwRoutes: { exact: exactRoutes.size, prefix: prefixRoutes.length },
        mpwDataDir: MPW_ISOLATED_DATA,
      });
      return;
    }

    if (pathname === "/sidecar/overlay.css") {
      serveStaticFile(res, OVERLAY_CSS_PATH, "text/css; charset=utf-8");
      return;
    }

    // Built-in MIT WebGL Scene Wallpaper Renderer (/webloader/** & /shaders/**)
    if (
      webloader.isAvailable() &&
      (pathname === "/webloader" ||
        pathname.startsWith("/webloader/") ||
        pathname.startsWith("/shaders/"))
    ) {
      webloader.handleRequest(req, res, pathname);
      return;
    }

    if (pathname === "/api/mpkg-wallpaper/client.js") {
      const clientJsPath = path.join(MPW_PLUGIN_DIR, "lib", "client.js");
      serveStaticFile(res, clientJsPath, "application/javascript; charset=utf-8");
      return;
    }

    // 2. Custom Plugin APIs
    if (pathname === "/api/custom/cursor-plan" && req.method === "GET") {
      const force = urlObj.searchParams.get("refresh") === "1";
      probeCursorUsage(force)
        .then((data) => {
          sendJson(res, 200, {
            ok: Boolean(data?.ok),
            loggedIn: Boolean(data?.loggedIn),
            planName: data?.planName || null,
            price: data?.price || null,
            period: data?.period || null,
            totalPercentUsed: typeof data?.totalPercentUsed === "number" ? data.totalPercentUsed : null,
            resetsAt: data?.resetsAt || null,
            autoBucketModels: Array.isArray(data?.autoBucketModels) ? data.autoBucketModels : [],
            email: data?.email || null,
            checkedAt: data?.checkedAt || null,
            error: data?.ok ? null : data?.error || null,
          });
        })
        .catch((err) => {
          sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
        });
      return;
    }

    if (pathname === "/api/custom/usage-overrides") {
      if (req.method === "GET") {
        sendJson(res, 200, { ok: true, overrides: loadPlanOverrides() });
        return;
      }
      if (req.method === "POST") {
        readRequestBody(req, 16_384)
          .then((raw) => {
            const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
            const overrides = savePlanOverride(body.key, body.planLabel);
            sendJson(res, 200, { ok: true, overrides });
          })
          .catch((err) => {
            sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
          });
        return;
      }
    }

    if (pathname === "/api/custom/opencode-auth" && req.method === "GET") {
      const force = urlObj.searchParams.get("refresh") === "1";
      probeOpenCodeAuth(force)
        .then((data) => sendJson(res, 200, data))
        .catch((err) => sendJson(res, 500, { ok: false, error: String((err && err.message) || err) }));
      return;
    }

    if (pathname === "/api/custom/local-token-spend" && req.method === "GET") {
      const force = urlObj.searchParams.get("refresh") === "1";
      queryLocalMonthlyTokenSpend(CODEG_DATA_DIR, force)
        .then((data) => sendJson(res, 200, data))
        .catch((err) => sendJson(res, 500, { ok: false, error: String((err && err.message) || err) }));
      return;
    }

    if (pathname === "/api/custom/storage/summary" && req.method === "GET") {
      try {
        sendJson(res, 200, getStorageSummary(CODEG_DATA_DIR));
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
      }
      return;
    }

    if (pathname === "/api/custom/storage/prune" && req.method === "POST") {
      readRequestBody(req, 8192)
        .then((raw) => {
          const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
          const result = pruneStorageTarget(CODEG_DATA_DIR, body);
          sendJson(res, result.ok ? 200 : result.status || 400, result);
        })
        .catch((err) => sendJson(res, 400, { ok: false, error: String((err && err.message) || err) }));
      return;
    }

    if (pathname === "/api/custom/groups" || pathname.startsWith("/api/custom/groups/")) {
      void handleGroupsAPI(req, res, pathname);
      return;
    }

    if (
      pathname === "/api/custom/wallpaper-logs" ||
      pathname.startsWith("/api/custom/wallpaper-logs/")
    ) {
      void wallpaperLogs
        .handleRequest(req, res, pathname, urlObj, { sendJson, readRequestBody })
        .then((handled) => {
          if (!handled && !res.headersSent) {
            sendJson(res, 404, { ok: false, error: "Unknown wallpaper-logs endpoint" });
          }
        });
      return;
    }

    if (
      pathname.startsWith("/api/custom/adb/") ||
      pathname.startsWith("/api/custom/connections/")
    ) {
      void adbConnections.handleRequest(req, res, pathname, urlObj).then((handled) => {
        if (!handled && !res.headersSent) {
          sendJson(res, 404, { ok: false, error: "Unknown connections endpoint" });
        }
      });
      return;
    }

    if (pathname.startsWith("/api/custom/installer/")) {
      void installer.handleRequest(req, res, pathname).then((handled) => {
        if (!handled && !res.headersSent) {
          sendJson(res, 404, { ok: false, error: "Unknown installer endpoint" });
        }
      });
      return;
    }

    if (pathname.startsWith("/api/custom/cloudflare/")) {
      void cloudflare.handleRequest(req, res, pathname).then((handled) => {
        if (!handled && !res.headersSent) {
          sendJson(res, 404, { ok: false, error: "Unknown cloudflare endpoint" });
        }
      });
      return;
    }

    // 3. Optional external wallpaper plugin routes (/api/mpkg-wallpaper/*, /webloader/*, /weassist/*)
    const pluginHandler = matchPluginRoute(pathname);
    if (pluginHandler) {
      // Shield /transcode from transient browser-refresh or <video> Range disconnects so
      // ffmpeg finishes writing the persistent disk cache instead of killing mid-encode
      // and forcing a full re-transcode on every page reload.
      let reqArg = req;
      let resArg = res;
      if (
        pathname === "/api/mpkg-wallpaper/transcode" ||
        pathname.startsWith("/api/mpkg-wallpaper/transcode/")
      ) {
        reqArg = new Proxy(req, {
          get(target, prop, receiver) {
            if (prop === "aborted" || prop === "destroyed") return false;
            if (prop === "on" || prop === "once" || prop === "addListener") {
              return (evt, fn) => {
                if (evt === "aborted" || evt === "close") return reqArg;
                return target[prop](evt, fn);
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        resArg = new Proxy(res, {
          get(target, prop, receiver) {
            if (prop === "destroyed") return false;
            if (prop === "on" || prop === "once" || prop === "addListener") {
              return (evt, fn) => {
                if (evt === "close") return resArg;
                return target[prop](evt, fn);
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      }
      Promise.resolve(pluginHandler(reqArg, resArg)).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      });
      return;
    }

    // 4. Usage Limits Enrichment
    if (
      req.method === "POST" &&
      (pathname === "/api/usage_limits_snapshot" || pathname === "/api/usage_limits_refresh")
    ) {
      void proxyUsageLimits(req, res, pathname);
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found on codeg-plugins" });
  });

  server.listen(PLUGINS_PORT, PLUGINS_HOST, () => {
    console.log(
      `[codeg-plugins] Listening on http://${PLUGINS_HOST}:${PLUGINS_PORT} (core upstream=${UPSTREAM_HOST}:${UPSTREAM_PORT}, publicPort=${PUBLIC_PORT})`
    );
  });

  const shutdown = (sig) => {
    console.log(`[codeg-plugins] Received ${sig}, shutting down...`);
    void cloudflare.stopTunnel();
    adbConnections.dispose();
    while (routeDisposers.length) {
      try { routeDisposers.pop()(); } catch {}
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[codeg-plugins] Fatal startup error:", err);
  process.exit(1);
});
