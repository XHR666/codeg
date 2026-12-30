/**
 * Sidecar helpers for:
 * 1. OpenCode authenticated provider probe (async, cached, privacy-safe)
 * 2. Local monthly token spend aggregation from Codeg SQLite (read-only)
 * 3. Safe disk usage summary & whitelisted storage pruning (admin-only via gateway)
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";

const OPENCODE_AUTH_TTL_MS = 60_000;
const LOCAL_SPEND_TTL_MS = 30_000;

let openCodeAuthCache = null;
let localSpendCache = null;

const ENV_PROVIDER_MAP = [
  ["OPENAI_API_KEY", "openai"],
  ["ANTHROPIC_API_KEY", "anthropic"],
  ["DEEPSEEK_API_KEY", "deepseek"],
  ["GEMINI_API_KEY", "google"],
  ["GOOGLE_API_KEY", "google"],
  ["OPENROUTER_API_KEY", "openrouter"],
  ["ZHIPU_API_KEY", "zhipu"],
  ["BIGMODEL_API_KEY", "zhipu"],
  ["GROQ_API_KEY", "groq"],
  ["XAI_API_KEY", "xai"],
  ["MISTRAL_API_KEY", "mistral"],
  ["TOGETHER_API_KEY", "together"],
  ["DASHSCOPE_API_KEY", "dashscope"],
  ["MOONSHOT_API_KEY", "moonshot"],
  ["SILICONFLOW_API_KEY", "siliconflow"],
];

function execFileAsync(bin, args, timeoutMs = 3000) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: {
          ...process.env,
          PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:${os.homedir()}/.local/bin:${os.homedir()}/.opencode/bin:${process.env.PATH || ""}`,
        },
      },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, stdout: String(stdout || "") });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || "") });
      }
    );
  });
}

export function parseOpenCodeAuthOutput(stdout) {
  const providers = new Set();
  const lines = String(stdout || "").split(/\r?\n/);
  for (const raw of lines) {
    // Strip ANSI escape codes & box-drawing characters
    const line = raw
      .replace(/\x1b\[[0-9;]*m/g, "")
      .replace(/[│┌┐└┘─┬┴┼●•◆▪]/g, " ")
      .trim();
    if (!line) continue;
    if (/^(credentials|provider|no credentials|environment|total|\d+\s+credential)/i.test(line)) {
      continue;
    }
    // Format: "OpenCode   user@example.com   stored" or "OpenAI   api   env"
    const m = line.match(/^([A-Za-z][A-Za-z0-9._-]{1,32})\s+/);
    if (m) {
      const name = m[1].toLowerCase();
      if (!["none", "error", "warning", "usage", "help"].includes(name)) {
        providers.add(name);
      }
    }
  }
  return Array.from(providers);
}

export async function probeOpenCodeAuth(force = false) {
  const now = Date.now();
  if (!force && openCodeAuthCache && now - openCodeAuthCache.checkedMs < OPENCODE_AUTH_TTL_MS) {
    return openCodeAuthCache;
  }

  const providers = new Set();

  // 1. Environment API keys
  for (const [envKey, prov] of ENV_PROVIDER_MAP) {
    if (String(process.env[envKey] || "").trim().length >= 8) {
      providers.add(prov);
    }
  }

  // 2. Local OpenCode auth.json files (provider keys only; never read/emit secret values)
  const home = os.homedir();
  for (const cand of [
    path.join(home, ".local", "share", "opencode", "auth.json"),
    path.join(home, ".config", "opencode", "auth.json"),
  ]) {
    try {
      if (fs.existsSync(cand)) {
        const parsed = JSON.parse(fs.readFileSync(cand, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && (typeof v === "string" || typeof v === "object")) {
              providers.add(String(k).toLowerCase());
            }
          }
        }
      }
    } catch {
      // ignore malformed or unreadable file
    }
  }

  // 3. `opencode auth list` CLI output (async with 3s timeout)
  const cli = await execFileAsync("opencode", ["auth", "list"], 3000);
  if (cli.ok && cli.stdout) {
    for (const p of parseOpenCodeAuthOutput(cli.stdout)) {
      providers.add(p);
    }
  }

  const list = Array.from(providers).sort();
  openCodeAuthCache = {
    ok: true,
    authenticated: list.length > 0,
    providers: list,
    checkedAt: new Date(now).toISOString(),
    checkedMs: now,
  };
  return openCodeAuthCache;
}

export async function queryLocalMonthlyTokenSpend(dataDir, force = false) {
  const now = Date.now();
  if (!force && localSpendCache && now - localSpendCache.checkedMs < LOCAL_SPEND_TTL_MS) {
    return localSpendCache;
  }

  const monthPrefix = new Date(now).toISOString().slice(0, 7); // YYYY-MM
  const dbPath = path.join(dataDir, "codeg.db");
  const byAgent = {};

  if (fs.existsSync(dbPath)) {
    const sql = `
      SELECT
        c.agent_type,
        COUNT(*) AS turns,
        COUNT(DISTINCT t.conversation_id) AS conversations,
        COALESCE(SUM(t.input_tokens), 0) AS input_tokens,
        COALESCE(SUM(t.output_tokens), 0) AS output_tokens,
        COALESCE(SUM(t.total_tokens), 0) AS total_tokens
      FROM token_usage_turn t
      JOIN conversation c ON c.id = t.conversation_id
      WHERE t.occurred_at >= '${monthPrefix}-01'
      GROUP BY c.agent_type;
    `;
    const res = await execFileAsync("sqlite3", ["-readonly", "-json", dbPath, sql], 2500);
    if (res.ok && res.stdout.trim()) {
      try {
        const rows = JSON.parse(res.stdout.trim());
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r?.agent_type) continue;
            byAgent[String(r.agent_type)] = {
              turns: Number(r.turns) || 0,
              conversations: Number(r.conversations) || 0,
              inputTokens: Number(r.input_tokens) || 0,
              outputTokens: Number(r.output_tokens) || 0,
              totalTokens: Number(r.total_tokens) || 0,
            };
          }
        }
      } catch {
        // ignore JSON parse failure
      }
    }
  }

  localSpendCache = {
    ok: true,
    month: monthPrefix,
    byAgent,
    checkedAt: new Date(now).toISOString(),
    checkedMs: now,
  };
  return localSpendCache;
}

function measurePathBytes(targetPath, maxDepth = 6) {
  let bytes = 0;
  let files = 0;
  function walk(cur, depth) {
    if (depth > maxDepth) return;
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      bytes += st.size;
      files += 1;
      return;
    }
    if (st.isDirectory()) {
      let entries;
      try {
        entries = fs.readdirSync(cur);
      } catch {
        return;
      }
      for (const name of entries) {
        walk(path.join(cur, name), depth + 1);
      }
    }
  }
  walk(targetPath, 0);
  return { bytes, files };
}

export function getStorageSummary(dataDir) {
  const acpRoot = path.join(dataDir, "acp-binaries");
  const acpItems = [];
  let acpTotalBytes = 0;
  try {
    if (fs.existsSync(acpRoot) && fs.statSync(acpRoot).isDirectory()) {
      for (const entry of fs.readdirSync(acpRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(acpRoot, entry.name);
        const m = measurePathBytes(full, 8);
        acpTotalBytes += m.bytes;
        acpItems.push({
          name: entry.name,
          bytes: m.bytes,
          files: m.files,
        });
      }
      acpItems.sort((a, b) => b.bytes - a.bytes);
    }
  } catch {
    // ignore
  }

  const wpRoot = path.join(dataDir, "wallpapers");
  const wpBuckets = {
    transcoded: measurePathBytes(path.join(wpRoot, ".transcoded"), 3),
    thumbs: measurePathBytes(path.join(wpRoot, ".thumbs"), 3),
    scenes: measurePathBytes(path.join(wpRoot, ".scene-cache"), 4),
    uploads: (() => {
      let bytes = 0;
      let files = 0;
      try {
        if (fs.existsSync(wpRoot) && fs.statSync(wpRoot).isDirectory()) {
          for (const entry of fs.readdirSync(wpRoot, { withFileTypes: true })) {
            if (entry.name.startsWith(".")) continue;
            const m = measurePathBytes(path.join(wpRoot, entry.name), 3);
            bytes += m.bytes;
            files += m.files;
          }
        }
      } catch {
        // ignore
      }
      return { bytes, files };
    })(),
  };
  const wpTotalBytes =
    wpBuckets.transcoded.bytes +
    wpBuckets.thumbs.bytes +
    wpBuckets.scenes.bytes +
    wpBuckets.uploads.bytes;

  const logsDir = measurePathBytes(path.join(dataDir, "logs"), 2);
  let rootLogsBytes = 0;
  try {
    for (const name of fs.readdirSync(dataDir)) {
      if (name.endsWith(".log") || name.endsWith(".log.1")) {
        const st = fs.statSync(path.join(dataDir, name));
        if (st.isFile()) rootLogsBytes += st.size;
      }
    }
  } catch {
    // ignore
  }

  const cacheDir = measurePathBytes(path.join(dataDir, "cache"), 4);
  const dbBytes = (() => {
    let sum = 0;
    for (const f of ["codeg.db", "codeg.db-wal", "codeg.db-shm"]) {
      try {
        sum += fs.statSync(path.join(dataDir, f)).size;
      } catch {
        // ignore
      }
    }
    return sum;
  })();

  const totalBytes = acpTotalBytes + wpTotalBytes + logsDir.bytes + rootLogsBytes + cacheDir.bytes + dbBytes;

  return {
    ok: true,
    totalBytes,
    acpBinaries: { totalBytes: acpTotalBytes, items: acpItems },
    wallpapers: { totalBytes: wpTotalBytes, buckets: wpBuckets },
    logs: { totalBytes: logsDir.bytes + rootLogsBytes, files: logsDir.files },
    cache: cacheDir,
    database: { bytes: dbBytes },
  };
}

export function pruneStorageTarget(dataDir, { target, name } = {}) {
  const realDataDir = fs.realpathSync(dataDir);

  if (target === "old_logs") {
    let freedBytes = 0;
    let removed = 0;
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    const logsDir = path.join(realDataDir, "logs");
    if (fs.existsSync(logsDir)) {
      for (const entry of fs.readdirSync(logsDir)) {
        if (!entry.endsWith(".log")) continue;
        const full = path.join(logsDir, entry);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.unlinkSync(full);
            freedBytes += st.size;
            removed += 1;
          }
        } catch {
          // ignore
        }
      }
    }
    for (const entry of fs.readdirSync(realDataDir)) {
      if (!entry.endsWith(".log.1")) continue;
      const full = path.join(realDataDir, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.unlinkSync(full);
          freedBytes += st.size;
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
    return { ok: true, target, removed, freedBytes };
  }

  if (target === "wallpaper_cache") {
    let freedBytes = 0;
    let removed = 0;
    const wpRoot = path.join(realDataDir, "wallpapers");
    for (const bucket of [".transcoded", ".thumbs", ".scene-cache"]) {
      const dir = path.join(wpRoot, bucket);
      if (!fs.existsSync(dir)) continue;
      const before = measurePathBytes(dir, 4);
      for (const entry of fs.readdirSync(dir)) {
        try {
          fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
          removed += 1;
        } catch {
          // ignore
        }
      }
      freedBytes += before.bytes;
    }
    return { ok: true, target, removed, freedBytes };
  }

  if (target === "acp_binary") {
    const cleanName = String(name || "").trim();
    if (!cleanName || !/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === "." || cleanName === "..") {
      return { ok: false, status: 400, error: "Invalid acp_binary directory name" };
    }
    const acpRoot = path.join(realDataDir, "acp-binaries");
    if (!fs.existsSync(acpRoot)) {
      return { ok: false, status: 404, error: "acp-binaries directory not found" };
    }
    const realAcpRoot = fs.realpathSync(acpRoot);
    const targetDir = path.resolve(realAcpRoot, cleanName);
    if (!fs.existsSync(targetDir)) {
      return { ok: false, status: 404, error: `ACP binary directory not found: ${cleanName}` };
    }
    const realTarget = fs.realpathSync(targetDir);
    if (realTarget === realAcpRoot || !realTarget.startsWith(realAcpRoot + path.sep)) {
      return { ok: false, status: 403, error: "Path traversal rejected" };
    }
    const before = measurePathBytes(realTarget, 8);
    fs.rmSync(realTarget, { recursive: true, force: true });
    return { ok: true, target, name: cleanName, removed: 1, freedBytes: before.bytes };
  }

  return { ok: false, status: 400, error: `Unsupported storage prune target: ${String(target || "")}` };
}
