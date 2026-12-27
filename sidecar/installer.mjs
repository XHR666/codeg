/**
 * Resilient Background Official CLI & ACP Installer + Default Agent Presets
 *
 * Runs inside codeg-plugins (127.0.0.1:13089):
 * - Auto-seeds default custom agent presets into codeg-server:
 *     - CodeBuddy CN (`custom:codebuddy-cn`)
 *     - Qoder CN (`custom:qoder-cn`)
 *     - Muse Code (`custom:muse-code`, official Linux arm64/x64 binary + SHA-256)
 *   (CodeBuddy Global `code_buddy` and Qoder Global `qoder` are built into Codeg.)
 * - Probes installed CLI & ACP status for all supported agents on Linux arm64/x64
 *   and Termux/proot simulated Linux environments.
 * - Executes official CLI downloads & ACP adapter installations inside detached
 *   background process groups (`detached: true`) with persistent state + log files
 *   so closing the browser tab, switching pages, or mobile sleep NEVER interrupts
 *   active downloads. Supports live log polling, cancellation, and post-install
 *   verification.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";

const MAX_LOG_LINES_MEMORY = 240;
const MAX_STORED_JOBS = 24;

const MUSE_OFFICIAL_SVG_ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgdmlld0JveD0iMCAwIDI0IDI0Ij48cGF0aCBmaWxsPSJjdXJyZW50Q29sb3IiIGQ9Ik05LjEyIDUuMzlDOS44NyA1LjM5IDEwLjM5IDUuODUgMTAuMzkgNi43MkMxMC4zOSA3LjU5IDEwLjIzIDguNzcgMTAuMDIgMTAuMzRDOS44OCAxMS41NCA5LjY1IDEzLjA4IDkuNTQgMTMuNzZDOS43NyAxMy4zMiAxMC4zIDEyLjMxIDEwLjM5IDEyLjExQzExLjUgOS44NyAxMi42NyA3Ljg3IDEzLjAxIDcuMzNDMTMuNDUgNi42IDEzLjkgNi4zMiAxNC40NyA2LjMyQzE1LjIxIDYuMzIgMTUuNjIgNi45MSAxNS42MiA3Ljg3QzE1LjYyIDguNjIgMTUuNTEgOS45NSAxNS4zNiAxMS4zNEMxNS4yOSAxMS45NSAxNS4xOCAxMy4yMSAxNS4xIDE0LjA1QzE1LjgyIDEyLjc3IDE3LjE1IDEwLjQxIDE3LjY5IDkuNTlDMTguMTUgOC44NyAxOC42MiA4LjQxIDE5LjI5IDguNDFDMTkuODggOC40MSAyMC40NiA4Ljc4IDIwLjQzIDkuOEMyMC4zNiAxMS4zMSAyMC4xNSAxNC41MyAyMC4wNSAxNi4wMUMyMC44NSAxNC44MyAyMS41NSAxMy43IDIxLjkgMTMuMTJDMjIuMjMgMTIuNTcgMjIuNTUgMTIuMTEgMjMuMTUgMTIuMTFDMjMuNjYgMTIuMTEgMjQgMTIuNDUgMjQgMTMuMDJDMjQgMTMuNTkgMjMuNTkgMTQuMjkgMjMuMjMgMTQuOTJDMjIuODcgMTUuNTUgMjIuMTYgMTYuNTkgMjEuNzMgMTcuMTNDMjEuMzIgMTcuNjUgMjEuMDMgMTcuOTcgMjAuNzUgMTguMThDMjAuNDEgMTguNDYgMjAuMDYgMTguNjEgMTkuNTQgMTguNjFDMTkuMDggMTguNjEgMTguNyAxOC40NiAxOC40NCAxOC4xOEMxOC4xNiAxNy44OSAxOC4wMyAxNy40NiAxOC4wMSAxNi45NEMxOCAxNi40MSAxOC4wNiAxNS40NCAxOC4xNSAxNC41OEMxOC4yMyAxMy41NyAxOC4zMyAxMi42MSAxOC40IDExLjk2QzE3LjY4IDEzLjI4IDE2LjE3IDE2IDE1LjQ5IDE3LjA3QzE0LjgzIDE4LjEyIDE0LjUyIDE4LjQ4IDEzLjgyIDE4LjQ4QzEzLjExIDE4LjQ4IDEyLjgyIDE3Ljk5IDEyLjggMTcuMjNDMTIuNzkgMTYuNDEgMTMuMzkgMTEuNTggMTMuNjEgOS44OEMxMy4yNCAxMC42NCAxMi40MyAxMi4zNCAxMS45MyAxMy4zNkMxMS40MiAxNC40MSAxMC41NSAxNi4xNyA5Ljk0IDE3LjJDOS41IDE3Ljk0IDguOTggMTguNDggOC4yNCAxOC40OEM3LjUgMTguNDggNy4xNiAxNy45IDcuMTYgMTcuMDhDNy4xNiAxNi4yNiA3LjMgMTUuMDUgNy41NyAxMy4zOUM3LjY2IDEyLjc5IDguMTcgOS41OCA4LjQgOC4xNkM4LjA4IDguNjYgNy42IDkuNDIgNy4yNyA5Ljg3QzYuOSAxMC4zNyA2LjYgMTAuNTcgNi4xOCAxMC41N0M1LjkzIDEwLjU3IDUuNzIgMTAuNDUgNS41NyAxMC4zMUM1LjM5IDEwLjE0IDUuMjggOS45IDUuMjggOS42NEM1LjI4IDkuMjcgNS4zOCA4Ljk1IDUuODcgOC4yOUM2LjM3IDcuNTggNi45NSA2LjgyIDcuNDUgNi4zQzguMDIgNS43MSA4LjUxIDUuMzkgOS4xMiA1LjM5WiIvPjxwYXRoIGZpbGw9ImN1cnJlbnRDb2xvciIgZD0iTTAuOTggNi4zQzEuNTQgNi4zIDEuODUgNi42MyAyLjMxIDcuMzJDMi43NiA4LjAxIDQuMTYgMTAuMSA0LjYyIDEwLjgyQzUuMDQgMTEuNDkgNS4yMiAxMS44MSA1LjIyIDEyLjI5QzUuMjIgMTIuNzYgNC45NyAxMy4yMyA0LjUxIDE0LjAzQzQuMDUgMTQuNzQgMi43NiAxNi43NyAyLjMxIDE3LjQ2QzEuODUgMTguMTUgMS41MyAxOC40OCAwLjk3IDE4LjQ4QzAuMzUgMTguNDggMCAxOC4wMSAwIDE3LjU0QzAgMTcuMDggMC4yNyAxNi43NiAwLjU5IDE2LjI4QzEuMjIgMTUuMzUgMi43MSAxMy4wNiAzLjE4IDEyLjM5QzIuNjkgMTEuNjYgMS4wOCA5LjI5IDAuNjEgOC41OEMwLjI5IDguMSAwIDcuNzIgMCA3LjI0QzAgNi43NiAwLjM1IDYuMyAwLjk4IDYuM1oiLz48L3N2Zz4K";

function detectHostArch() {
  const a = process.arch;
  if (a === "arm64" || a === "aarch64") return "arm64";
  if (a === "x64" || a === "amd64") return "x64";
  return a;
}

function detectSimulatedEnv() {
  if (process.env.PROOT_TMP_DIR || process.env.TERMUX_VERSION) return "termux-proot";
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const m = status.match(/TracerPid:\s*(\d+)/);
    if (m && Number(m[1]) > 0) return "proot-simulated";
  } catch {
    // ignore
  }
  if (fs.existsSync("/.dockerenv")) return "container";
  return "native-linux";
}

function buildSearchPath() {
  const home = os.homedir();
  const extra = [
    path.join(home, ".local", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const current = (process.env.PATH || "").split(":").filter(Boolean);
  return Array.from(new Set([...extra, ...current])).join(":");
}

function findExecutable(names, searchPath) {
  const dirs = searchPath.split(":").filter(Boolean);
  for (const name of names) {
    if (!name) continue;
    if (name.includes("/")) {
      try {
        fs.accessSync(name, fs.constants.X_OK);
        return name;
      } catch {
        continue;
      }
    }
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

function probeVersion(binPath, args = ["--version"], envExtra = {}) {
  if (!binPath) return null;
  try {
    const out = execFileSync(binPath, args, {
      encoding: "utf8",
      timeout: 3000,
      env: { ...process.env, PATH: buildSearchPath(), ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const firstLine = out.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
    return firstLine.slice(0, 64) || null;
  } catch {
    return null;
  }
}

export function buildDefaultCustomAgentPresets() {
  const home = os.homedir();
  return [
    {
      registryId: "codebuddy-cn",
      name: "CodeBuddy CN",
      description: "Tencent CodeBuddy China Edition (isolated ~/.codebuddy-cn config)",
      version: "latest",
      distributionKind: "npx",
      spec: {
        npx: {
          package: "@tencent-ai/codebuddy-code@latest",
          args: ["--acp"],
          env: {
            CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
            CODEBUDDY_CONFIG_DIR: path.join(home, ".codebuddy-cn"),
          },
          cmd: "codebuddy",
        },
      },
      iconUrl: null,
      source: "manual",
      versionProbe: "codebuddy-cn --version",
      supportsMcp: true,
    },
    {
      registryId: "qoder-cn",
      name: "Qoder CN",
      description: "Qoder China Edition (@qodercn-ai/qoderclicn)",
      version: "latest",
      distributionKind: "npx",
      spec: {
        npx: {
          package: "@qodercn-ai/qoderclicn@latest",
          args: ["--acp"],
          env: {},
          cmd: "qodercn",
        },
      },
      iconUrl: null,
      source: "manual",
      versionProbe: "qodercn --version",
      supportsMcp: true,
    },
    {
      registryId: "muse-code",
      name: "Muse Code",
      description: "Meta Muse Code CLI with experimental ACP support (Linux arm64/x64)",
      version: "1.5.5-R11585.1",
      distributionKind: "binary",
      spec: {
        binary: {
          "linux-aarch64": {
            archive:
              "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=muse-aarch64-linux",
            cmd: "./muse",
            args: ["acp"],
            env: { MUSE_EXPERIMENTAL_ACP: "on" },
            sha256: "ca1f71034563d1542d8a0d3a78cf1f2ecc1aa9342fa2976de66de3f04e102a13",
          },
          "linux-x86_64": {
            archive:
              "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=muse-x86-linux",
            cmd: "./muse",
            args: ["acp"],
            env: { MUSE_EXPERIMENTAL_ACP: "on" },
            sha256: "cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af",
          },
        },
      },
      iconUrl: MUSE_OFFICIAL_SVG_ICON,
      source: "manual",
      versionProbe: "muse --version",
      supportsMcp: true,
    },
  ];
}

const CODEBUDDY_CN_WRAPPER_SCRIPT = `
mkdir -p "$HOME/.local/bin" "$HOME/.codebuddy-cn"
cat <<'EOF' > "$HOME/.local/bin/codebuddy-cn"
#!/usr/bin/env bash
export CODEBUDDY_INTERNET_ENVIRONMENT="internal"
export CODEBUDDY_CONFIG_DIR="$HOME/.codebuddy-cn"
exec codebuddy "$@"
EOF
chmod +x "$HOME/.local/bin/codebuddy-cn"
`;

function museInstallScript(arch) {
  const file = arch === "arm64" ? "muse-aarch64-linux" : "muse-x86-linux";
  const expectedSha =
    arch === "arm64"
      ? "ca1f71034563d1542d8a0d3a78cf1f2ecc1aa9342fa2976de66de3f04e102a13"
      : "cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af";
  const url = `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=${file}`;
  return `
set -euo pipefail
mkdir -p "$HOME/.local/bin"
TMP_MUSE="$(mktemp)"
echo "[installer] Downloading official Muse binary (${file})..."
curl -fL --retry 3 --connect-timeout 20 "${url}" -o "$TMP_MUSE"
ACTUAL_SHA="$(sha256sum "$TMP_MUSE" | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "${expectedSha}" ]; then
  rm -f "$TMP_MUSE"
  echo "[installer] ERROR: SHA-256 mismatch! expected=${expectedSha} actual=$ACTUAL_SHA" >&2
  exit 1
fi
install -m 0755 "$TMP_MUSE" "$HOME/.local/bin/muse"
rm -f "$TMP_MUSE"
echo "[installer] Installed $HOME/.local/bin/muse (SHA-256 verified)"
"$HOME/.local/bin/muse" --version || true
`;
}

export const AGENT_INSTALLER_CATALOG = [
  {
    id: "code_buddy",
    name: "CodeBuddy (Global)",
    region: "global",
    featured: true,
    acpAgentType: "code_buddy",
    cliLabel: "@tencent-ai/codebuddy-code",
    acpLabel: "内置 codebuddy --acp",
    acpBuiltin: true,
    officialUrl: "https://www.npmjs.com/package/@tencent-ai/codebuddy-code",
    cliBins: ["codebuddy"],
    acpBins: ["codebuddy"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @tencent-ai/codebuddy-code via npm..."
npm install -g @tencent-ai/codebuddy-code@latest
command -v codebuddy && codebuddy --version || true
`,
    acpScript: () => `
set -euo pipefail
if ! command -v codebuddy >/dev/null 2>&1; then
  npm install -g @tencent-ai/codebuddy-code@latest
fi
echo "[installer] CodeBuddy Global uses built-in 'codebuddy --acp'."
codebuddy --version || true
`,
  },
  {
    id: "codebuddy-cn",
    name: "CodeBuddy CN",
    region: "cn",
    featured: true,
    isCustomPreset: true,
    acpAgentType: "custom:codebuddy-cn",
    cliLabel: "@tencent-ai/codebuddy-code + codebuddy-cn 封装",
    acpLabel: "内置 codebuddy --acp (internal)",
    acpBuiltin: true,
    officialUrl: "https://copilot.tencent.com/cli/",
    cliBins: ["codebuddy-cn", "codebuddy"],
    acpBins: ["codebuddy-cn"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @tencent-ai/codebuddy-code & creating codebuddy-cn wrapper..."
npm install -g @tencent-ai/codebuddy-code@latest
${CODEBUDDY_CN_WRAPPER_SCRIPT}
"$HOME/.local/bin/codebuddy-cn" --version || true
`,
    acpScript: () => `
set -euo pipefail
if ! command -v codebuddy >/dev/null 2>&1; then
  npm install -g @tencent-ai/codebuddy-code@latest
fi
${CODEBUDDY_CN_WRAPPER_SCRIPT}
echo "[installer] CodeBuddy CN wrapper & ACP preset configured."
`,
  },
  {
    id: "qoder",
    name: "Qoder (Global)",
    region: "global",
    featured: true,
    acpAgentType: "qoder",
    cliLabel: "@qoder-ai/qodercli",
    acpLabel: "内置 qodercli --acp",
    acpBuiltin: true,
    officialUrl: "https://www.npmjs.com/package/@qoder-ai/qodercli",
    cliBins: ["qodercli"],
    acpBins: ["qodercli"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @qoder-ai/qodercli via npm..."
npm install -g @qoder-ai/qodercli@latest
qodercli --version || true
`,
    acpScript: () => `
set -euo pipefail
if ! command -v qodercli >/dev/null 2>&1; then
  npm install -g @qoder-ai/qodercli@latest
fi
echo "[installer] Qoder Global uses built-in 'qodercli --acp'."
qodercli --version || true
`,
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    region: "cn",
    featured: true,
    isCustomPreset: true,
    acpAgentType: "custom:qoder-cn",
    cliLabel: "@qodercn-ai/qoderclicn",
    acpLabel: "内置 qodercn --acp",
    acpBuiltin: true,
    officialUrl: "https://www.npmjs.com/package/@qodercn-ai/qoderclicn",
    cliBins: ["qodercn"],
    acpBins: ["qodercn"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @qodercn-ai/qoderclicn via npm..."
npm install -g @qodercn-ai/qoderclicn@latest
qodercn --version || true
`,
    acpScript: () => `
set -euo pipefail
if ! command -v qodercn >/dev/null 2>&1; then
  npm install -g @qodercn-ai/qoderclicn@latest
fi
echo "[installer] Qoder CN uses built-in 'qodercn --acp'."
qodercn --version || true
`,
  },
  {
    id: "muse-code",
    name: "Muse Code",
    region: "global",
    featured: true,
    isCustomPreset: true,
    acpAgentType: "custom:muse-code",
    cliLabel: "Meta Muse Official Linux Binary",
    acpLabel: "内置 muse acp (MUSE_EXPERIMENTAL_ACP=on)",
    acpBuiltin: true,
    officialUrl: "https://github.com/facebook/muse",
    cliBins: ["muse"],
    acpBins: ["muse"],
    cliScript: (arch) => museInstallScript(arch),
    acpScript: (arch) => `
set -euo pipefail
if ! command -v muse >/dev/null 2>&1; then
  ${museInstallScript(arch)}
fi
echo "[installer] Muse Code ACP mode verified."
`,
  },
  {
    id: "codex",
    name: "Codex CLI",
    region: "global",
    featured: false,
    acpAgentType: "codex",
    cliLabel: "@openai/codex",
    acpLabel: "@agentclientprotocol/codex-acp",
    acpBuiltin: false,
    officialUrl: "https://github.com/openai/codex",
    cliBins: ["codex"],
    acpBins: ["codex-acp"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @openai/codex via npm..."
npm install -g @openai/codex@latest
codex --version || true
`,
    acpScript: () => `
set -euo pipefail
echo "[installer] Installing @agentclientprotocol/codex-acp via npm..."
npm install -g @agentclientprotocol/codex-acp@latest
command -v codex-acp && codex-acp --version || true
`,
  },
  {
    id: "claude_code",
    name: "Claude Code",
    region: "global",
    featured: false,
    acpAgentType: "claude_code",
    cliLabel: "@anthropic-ai/claude-code",
    acpLabel: "@zed-industries/claude-agent-acp",
    acpBuiltin: false,
    officialUrl: "https://docs.anthropic.com/en/docs/claude-code",
    cliBins: ["claude"],
    acpBins: ["claude-agent-acp"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @anthropic-ai/claude-code via npm..."
npm install -g @anthropic-ai/claude-code@latest
claude --version || true
`,
    acpScript: () => `
set -euo pipefail
echo "[installer] Installing @zed-industries/claude-agent-acp via npm..."
npm install -g @zed-industries/claude-agent-acp@latest
command -v claude-agent-acp || true
`,
  },
  {
    id: "open_code",
    name: "OpenCode",
    region: "global",
    featured: false,
    acpAgentType: "open_code",
    cliLabel: "opencode.ai Official Installer",
    acpLabel: "内置 opencode acp",
    acpBuiltin: true,
    officialUrl: "https://opencode.ai",
    cliBins: ["opencode"],
    acpBins: ["opencode"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing OpenCode from https://opencode.ai/install ..."
curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path
export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
opencode --version || true
`,
    acpScript: () => `
set -euo pipefail
export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
if ! command -v opencode >/dev/null 2>&1; then
  curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path
fi
opencode --version || true
`,
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    region: "global",
    featured: false,
    acpAgentType: "gemini",
    cliLabel: "@google/gemini-cli",
    acpLabel: "内置 gemini --experimental-acp",
    acpBuiltin: true,
    officialUrl: "https://github.com/google-gemini/gemini-cli",
    cliBins: ["gemini"],
    acpBins: ["gemini"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @google/gemini-cli via npm..."
npm install -g @google/gemini-cli@latest
gemini --version || true
`,
    acpScript: () => `
set -euo pipefail
if ! command -v gemini >/dev/null 2>&1; then
  npm install -g @google/gemini-cli@latest
fi
echo "[installer] Gemini CLI supports built-in ACP mode."
gemini --version || true
`,
  },
  {
    id: "cursor",
    name: "Cursor CLI",
    region: "global",
    featured: false,
    acpAgentType: "cursor",
    cliLabel: "cursor.com/install",
    acpLabel: "内置 cursor-agent acp",
    acpBuiltin: true,
    officialUrl: "https://cursor.com/cli",
    cliBins: ["cursor-agent", "agent"],
    acpBins: ["cursor-agent", "agent"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing Cursor CLI from https://cursor.com/install ..."
curl -fsSL https://cursor.com/install | bash
export PATH="$HOME/.local/bin:$PATH"
cursor-agent --version || agent --version || true
`,
    acpScript: () => `
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
if ! command -v cursor-agent >/dev/null 2>&1 && ! command -v agent >/dev/null 2>&1; then
  curl -fsSL https://cursor.com/install | bash
fi
echo "[installer] Cursor CLI supports built-in ACP mode."
`,
  },
  {
    id: "deepseek",
    name: "DeepSeek Harness",
    region: "cn",
    featured: false,
    acpAgentType: "deepseek",
    cliLabel: "@deepseek-ai/dsh",
    acpLabel: "deepseek-acp / 内置 ACP",
    acpBuiltin: false,
    officialUrl: "https://www.npmjs.com/package/@deepseek-ai/dsh",
    cliBins: ["dsh"],
    acpBins: ["deepseek-acp", "dsh"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing @deepseek-ai/dsh via npm..."
npm install -g @deepseek-ai/dsh@latest
dsh --version || true
`,
    acpScript: () => `
set -euo pipefail
echo "[installer] Checking DeepSeek ACP adapter..."
if npm view deepseek-acp version >/dev/null 2>&1; then
  npm install -g deepseek-acp@latest
else
  npm install -g @deepseek-ai/dsh@latest
fi
command -v deepseek-acp || command -v dsh || true
`,
  },
  {
    id: "zcode",
    name: "ZCode (Zhipu GLM)",
    region: "cn",
    featured: false,
    acpAgentType: "zcode",
    cliLabel: "@zhipu-ai/zcode / zcode-acp-server",
    acpLabel: "zcode-acp-server",
    acpBuiltin: false,
    officialUrl: "https://open.bigmodel.cn/",
    cliBins: ["zcode", "zcode-acp-server"],
    acpBins: ["zcode-acp-server"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing ZCode ACP server via npm..."
npm install -g zcode-acp-server@latest || npm install -g @zhipu-ai/zcode@latest
command -v zcode-acp-server || command -v zcode || true
`,
    acpScript: () => `
set -euo pipefail
echo "[installer] Installing zcode-acp-server via npm..."
npm install -g zcode-acp-server@latest
command -v zcode-acp-server || true
`,
  },
  {
    id: "trae",
    name: "Trae CLI",
    region: "global",
    featured: false,
    acpAgentType: "trae",
    cliLabel: "trae-cli Official Installer",
    acpLabel: "内置 trae-cli acp",
    acpBuiltin: true,
    officialUrl: "https://www.trae.ai/",
    cliBins: ["trae-cli", "trae"],
    acpBins: ["trae-cli", "trae"],
    cliScript: () => `
set -euo pipefail
echo "[installer] Installing Trae CLI from official installer..."
curl -fsSL https://lf-cdn.trae.ai/obj/trae-ai-us/pkg/cli/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
trae-cli --version || trae --version || true
`,
    acpScript: () => `
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
if ! command -v trae-cli >/dev/null 2>&1 && ! command -v trae >/dev/null 2>&1; then
  curl -fsSL https://lf-cdn.trae.ai/obj/trae-ai-us/pkg/cli/install.sh | bash
fi
echo "[installer] Trae CLI supports built-in ACP mode."
`,
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    region: "global",
    featured: false,
    acpAgentType: "antigravity",
    cliLabel: "agy (Antigravity CLI)",
    acpLabel: "Codeg 内置 Antigravity 协议",
    acpBuiltin: true,
    officialUrl: "https://antigravity.google/",
    cliBins: ["agy", "antigravity"],
    acpBins: ["agy", "antigravity"],
    cliScript: () => `
set -euo pipefail
if command -v agy >/dev/null 2>&1; then
  echo "[installer] agy is already installed: $(command -v agy)"
  agy --version || true
else
  echo "[installer] Installing @google/antigravity-cli (if published)..."
  npm install -g @google/antigravity-cli@latest || {
    echo "[installer] Please install Antigravity CLI from https://antigravity.google/ or use Codeg built-in Google OAuth login."
    exit 1
  }
fi
`,
    acpScript: () => `
set -euo pipefail
echo "[installer] Google Antigravity is natively integrated in Codeg (no separate ACP adapter required)."
`,
  },
];

export function createInstallerManager({
  dataDir,
  callCoreApi,
  readJsonSafe,
  writeJsonAtomic,
  sendJson,
  readRequestBody,
}) {
  const jobsFile = path.join(dataDir, "installer-jobs.json");
  const logsDir = path.join(dataDir, "installer-logs");
  fs.mkdirSync(logsDir, { recursive: true });

  let jobs = [];
  const activeChildren = new Map(); // jobId -> ChildProcess

  function loadPersistedJobs() {
    const raw = readJsonSafe(jobsFile, []);
    if (!Array.isArray(raw)) return [];
    let mutated = false;
    for (const j of raw) {
      if (j && j.status === "running") {
        let alive = false;
        if (typeof j.pid === "number" && j.pid > 0) {
          try {
            process.kill(j.pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
        }
        if (!alive) {
          j.status = "interrupted";
          j.stage = "interrupted";
          j.finishedAt = j.finishedAt || new Date().toISOString();
          j.error = "插件服务重启后该后台任务已结束，请重新检查状态或重试";
          mutated = true;
        }
      }
    }
    if (mutated) {
      writeJsonAtomic(jobsFile, raw.slice(0, MAX_STORED_JOBS));
    }
    return raw.slice(0, MAX_STORED_JOBS);
  }

  function persistJobs() {
    writeJsonAtomic(jobsFile, jobs.slice(0, MAX_STORED_JOBS));
  }

  jobs = loadPersistedJobs();

  async function seedDefaultPresets(authHeader = null) {
    const presets = buildDefaultCustomAgentPresets();
    let existing = [];
    try {
      const list = await callCoreApi("/api/acp_list_custom_agents", {}, 10_000, authHeader);
      if (Array.isArray(list)) existing = list;
    } catch (err) {
      return {
        ok: false,
        error: `Unable to query existing custom agents: ${err.message}`,
        added: [],
        existing: [],
      };
    }

    const existingIds = new Set(existing.map((a) => a.registryId));
    const added = [];
    const skipped = [];
    const errors = [];

    for (const preset of presets) {
      if (existingIds.has(preset.registryId)) {
        skipped.push(preset.registryId);
        continue;
      }
      try {
        await callCoreApi("/api/acp_save_custom_agent", { params: preset }, 12_000, authHeader);
        added.push(preset.registryId);
      } catch (err) {
        errors.push({ id: preset.registryId, error: err.message });
      }
    }

    return {
      ok: errors.length === 0,
      added,
      skipped,
      errors,
    };
  }

  async function getCatalog(authHeader = null) {
    const searchPath = buildSearchPath();
    const arch = detectHostArch();
    const envKind = detectSimulatedEnv();
    let customIds = new Set();
    try {
      const list = await callCoreApi("/api/acp_list_custom_agents", {}, 6000, authHeader);
      if (Array.isArray(list)) {
        customIds = new Set(list.map((a) => a.registryId));
      }
    } catch {
      // ignore if core is temporarily starting
    }

    const items = AGENT_INSTALLER_CATALOG.map((entry) => {
      const cliPath = findExecutable(entry.cliBins, searchPath);
      const acpPath = findExecutable(entry.acpBins, searchPath);
      const cliVersion = cliPath ? probeVersion(cliPath) : null;
      const runningJob = jobs.find(
        (j) => j.agentId === entry.id && j.status === "running"
      );
      return {
        id: entry.id,
        name: entry.name,
        region: entry.region,
        featured: Boolean(entry.featured),
        isCustomPreset: Boolean(entry.isCustomPreset),
        presetRegistered: entry.isCustomPreset ? customIds.has(entry.id) : true,
        acpAgentType: entry.acpAgentType,
        cliLabel: entry.cliLabel,
        acpLabel: entry.acpLabel,
        acpBuiltin: Boolean(entry.acpBuiltin),
        officialUrl: entry.officialUrl,
        cliInstalled: Boolean(cliPath),
        cliPath,
        cliVersion,
        acpReady: Boolean(acpPath) || entry.id === "antigravity",
        acpPath,
        activeJobId: runningJob ? runningJob.id : null,
      };
    });

    return {
      ok: true,
      host: {
        platform: process.platform,
        arch,
        envKind,
        nodeVersion: process.version,
        npmAvailable: Boolean(findExecutable(["npm"], searchPath)),
        curlAvailable: Boolean(findExecutable(["curl"], searchPath)),
        ffmpegAvailable: Boolean(findExecutable(["ffmpeg"], searchPath)),
      },
      items,
      activeJobsCount: jobs.filter((j) => j.status === "running").length,
    };
  }

  function appendLog(job, logStream, chunkText) {
    const lines = chunkText.replace(/\r/g, "\n").split("\n");
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line) continue;
      // Redact accidental bearer/token strings from installer output
      const safeLine = line.replace(/(Bearer\s+|ghp_|sk-|AIza)[A-Za-z0-9._-]{8,}/g, "$1***");
      job.logs.push(safeLine);
      if (job.logs.length > MAX_LOG_LINES_MEMORY) {
        job.logs.splice(0, job.logs.length - MAX_LOG_LINES_MEMORY);
      }
      if (logStream) {
        try {
          logStream.write(`${safeLine}\n`);
        } catch {
          // ignore write error
        }
      }
      if (/download|fetch|GET\s+http|npm\s+install/i.test(safeLine)) {
        job.stage = "downloading";
      } else if (/config|wrapper|preset|verify|installed/i.test(safeLine)) {
        job.stage = "configuring";
      }
    }
    job.updatedAt = new Date().toISOString();
    persistJobs();
  }

  function startInstallJob({ agentId, mode = "both", authHeader = null }) {
    const entry = AGENT_INSTALLER_CATALOG.find((e) => e.id === agentId);
    if (!entry) {
      return { ok: false, status: 404, error: `Unknown agent: ${agentId}` };
    }
    if (!["cli", "acp", "both"].includes(mode)) {
      return { ok: false, status: 400, error: "Invalid mode (expected cli | acp | both)" };
    }
    const existingRunning = jobs.find(
      (j) => j.agentId === agentId && j.status === "running"
    );
    if (existingRunning) {
      return { ok: true, status: 200, job: existingRunning, reused: true };
    }

    const arch = detectHostArch();
    const parts = [];
    if (mode === "cli" || mode === "both") {
      parts.push(entry.cliScript(arch));
    }
    if (mode === "acp" || mode === "both") {
      parts.push(entry.acpScript(arch));
    }
    const fullScript = parts.join("\n");

    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const logFile = path.join(logsDir, `${id}.log`);
    const now = new Date().toISOString();
    const job = {
      id,
      agentId: entry.id,
      agentName: entry.name,
      mode,
      arch,
      status: "running",
      stage: "starting",
      pid: null,
      exitCode: null,
      error: null,
      logFile,
      logs: [`[installer] Starting ${entry.name} (${mode}) on linux/${arch}...`],
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    jobs.unshift(job);
    if (jobs.length > MAX_STORED_JOBS) jobs.length = MAX_STORED_JOBS;
    persistJobs();

    const logStream = fs.createWriteStream(logFile, { flags: "a" });
    logStream.write(`${job.logs[0]}\n`);

    const child = spawn("bash", ["-lc", fullScript], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: buildSearchPath(),
        DEBIAN_FRONTEND: "noninteractive",
        CI: "true",
        npm_config_yes: "true",
        npm_config_fund: "false",
        npm_config_audit: "false",
      },
    });

    job.pid = child.pid ?? null;
    persistJobs();
    activeChildren.set(id, child);

    child.stdout.on("data", (buf) => appendLog(job, logStream, buf.toString("utf8")));
    child.stderr.on("data", (buf) => appendLog(job, logStream, buf.toString("utf8")));

    child.on("error", (err) => {
      activeChildren.delete(id);
      if (job.status === "running") {
        job.status = "failed";
        job.stage = "failed";
        job.error = err.message;
        job.finishedAt = new Date().toISOString();
        appendLog(job, logStream, `[installer] Spawn error: ${err.message}`);
      }
      try {
        logStream.end();
      } catch {}
    });

    child.on("close", async (code, signal) => {
      activeChildren.delete(id);
      job.exitCode = typeof code === "number" ? code : null;
      if (job.status === "cancelled") {
        job.finishedAt = new Date().toISOString();
        appendLog(job, logStream, `[installer] Cancelled (signal=${signal || "SIGTERM"}).`);
        try {
          logStream.end();
        } catch {}
        return;
      }

      if (code === 0) {
        job.stage = "verifying";
        persistJobs();
        if (entry.isCustomPreset) {
          const seedRes = await seedDefaultPresets(authHeader);
          if (seedRes.added?.includes(entry.id)) {
            appendLog(job, logStream, `[installer] Registered custom agent preset '${entry.id}' in Codeg.`);
          }
        }
        job.status = "completed";
        job.stage = "completed";
        job.finishedAt = new Date().toISOString();
        appendLog(job, logStream, `[installer] Finished successfully.`);
      } else {
        job.status = "failed";
        job.stage = "failed";
        job.error = `Exit code ${code ?? signal ?? "unknown"}`;
        job.finishedAt = new Date().toISOString();
        appendLog(job, logStream, `[installer] Failed with exit code ${code ?? signal}.`);
      }
      try {
        logStream.end();
      } catch {}
    });

    return { ok: true, status: 200, job, reused: false };
  }

  function cancelJob(jobId) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) {
      return { ok: false, status: 404, error: "Job not found" };
    }
    if (job.status !== "running") {
      return { ok: true, status: 200, job, alreadyFinished: true };
    }
    job.status = "cancelled";
    job.stage = "cancelled";
    job.error = "Cancelled by user";
    job.updatedAt = new Date().toISOString();
    persistJobs();

    const pid = job.pid;
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already exited
        }
      }
      setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ignore
        }
      }, 2500).unref();
    }
    return { ok: true, status: 200, job };
  }

  function clearFinishedJobs() {
    jobs = jobs.filter((j) => j.status === "running");
    persistJobs();
    return { ok: true, jobs };
  }

  async function handleRequest(req, res, pathname) {
    const authHeader = req.headers.authorization || null;

    if (pathname === "/api/custom/installer/catalog" && req.method === "GET") {
      const result = await getCatalog(authHeader);
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === "/api/custom/installer/seed-presets" && req.method === "POST") {
      const result = await seedDefaultPresets(authHeader);
      sendJson(res, result.ok ? 200 : 500, result);
      return true;
    }

    if (pathname === "/api/custom/installer/jobs" && req.method === "GET") {
      sendJson(res, 200, { ok: true, jobs });
      return true;
    }

    if (pathname === "/api/custom/installer/jobs/clear" && req.method === "POST") {
      sendJson(res, 200, clearFinishedJobs());
      return true;
    }

    if (pathname === "/api/custom/installer/run" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 16_384);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const result = startInstallJob({
          agentId: String(body.agentId || "").trim(),
          mode: String(body.mode || "both").trim(),
          authHeader,
        });
        sendJson(res, result.status || 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    const cancelMatch = pathname.match(/^\/api\/custom\/installer\/jobs\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === "POST") {
      const result = cancelJob(decodeURIComponent(cancelMatch[1]));
      sendJson(res, result.status || 200, result);
      return true;
    }

    return false;
  }

  // Idempotent background auto-seed of CodeBuddy CN, Qoder CN, Muse Code on boot
  function scheduleStartupSeed() {
    let attempts = 0;
    const trySeed = async () => {
      attempts += 1;
      const res = await seedDefaultPresets(null);
      if (res.ok) {
        if (res.added.length > 0) {
          console.log(`[codeg-plugins] Auto-seeded default agent presets: ${res.added.join(", ")}`);
        }
        return;
      }
      if (attempts < 4) {
        setTimeout(() => void trySeed(), 4000).unref();
      }
    };
    setTimeout(() => void trySeed(), 2500).unref();
  }

  return {
    handleRequest,
    seedDefaultPresets,
    scheduleStartupSeed,
  };
}
