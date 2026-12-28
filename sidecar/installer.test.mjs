import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_INSTALLER_CATALOG,
  createInstallerManager,
} from "./installer.mjs";

const ALL_BUILTIN_AGENT_TYPES = [
  "claude_code",
  "codex",
  "open_code",
  "gemini",
  "open_claw",
  "cline",
  "hermes",
  "code_buddy",
  "kimi_code",
  "pi",
  "grok",
  "cursor",
  "deepseek",
  "qoder",
  "antigravity",
  "kiro",
  "zcode",
  "trae",
  "command_code",
  "minimax_code",
];

const CUSTOM_PRESETS = ["codebuddy-cn", "qoder-cn", "muse-code"];

test("catalog includes all 20 built-in agents plus 3 custom presets", () => {
  const ids = new Set(AGENT_INSTALLER_CATALOG.map((e) => e.id));
  const missing = [...ALL_BUILTIN_AGENT_TYPES, ...CUSTOM_PRESETS].filter(
    (id) => !ids.has(id)
  );
  assert.deepEqual(
    missing,
    [],
    `Missing agents in AGENT_INSTALLER_CATALOG: ${missing.join(", ")}`
  );
});

test("installer script preserves process.execPath directory (e.g. /opt/node/bin) without login shell PATH wipe", () => {
  const src = fs.readFileSync(new URL("./installer.mjs", import.meta.url), "utf8");
  assert.match(
    src,
    /path\.dirname\(process\.execPath\)/,
    "buildSearchPath must include path.dirname(process.execPath) so npm is always found"
  );
  assert.doesNotMatch(
    src,
    /spawn\("bash",\s*\["-lc"/,
    "installer must not use bash -lc (Debian /etc/profile wipes PATH and drops /opt/node/bin)"
  );
});

test("installer clearFinishedJobs removes cancelled, failed, completed, and interrupted jobs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-inst-test-"));
  try {
    const jobsFile = path.join(tmp, "installer-jobs.json");
    const seeded = [
      { id: "j_run", agentId: "codex", status: "running", logs: [] },
      { id: "j_can", agentId: "codebuddy-cn", status: "cancelled", logs: [] },
      { id: "j_fail", agentId: "qoder-cn", status: "failed", logs: [] },
      { id: "j_done", agentId: "muse-code", status: "completed", logs: [] },
      { id: "j_int", agentId: "cline", status: "interrupted", logs: [] },
    ];
    fs.writeFileSync(jobsFile, JSON.stringify(seeded), "utf8");

    const mgr = createInstallerManager({
      dataDir: tmp,
      callCoreApi: async () => [],
      readJsonSafe: (p, fb) =>
        fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fb,
      writeJsonAtomic: (p, d) => fs.writeFileSync(p, JSON.stringify(d), "utf8"),
      sendJson: () => {},
      readRequestBody: async () => Buffer.alloc(0),
    });

    const cleared = mgr.clearFinishedJobs();
    assert.equal(cleared.ok, true);
    assert.deepEqual(
      cleared.jobs.map((j) => j.id),
      [],
      "stale persisted running job with no pid is marked interrupted and cleared"
    );
    const persisted = JSON.parse(fs.readFileSync(jobsFile, "utf8"));
    assert.deepEqual(persisted, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("installer source avoids synchronous execFileSync inside getCatalog event loop", () => {
  const src = fs.readFileSync(new URL("./installer.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(
    src,
    /execFileSync\(/,
    "installer.mjs must not block the Node.js event loop with execFileSync during catalog probes"
  );
});
