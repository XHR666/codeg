/**
 * ADB Wireless Debugging (QR Code + WLAN Pairing/Connect) & Extensible Connections Manager.
 *
 * Security invariants:
 * - Zero shell interpolation: strictly uses execFile() with validated arguments.
 * - Non-interactive SSH tests strictly enforce BatchMode=yes, -T, -n, ConnectTimeout,
 *   ServerAlive*, and hard timeout with stdin ignored.
 * - At most one active QR pairing session at a time with automatic 120s expiry cleanup.
 */

import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

const MAX_SAVED_ENDPOINTS = 50;
const QR_SESSION_TTL_MS = 120_000;
const QR_POLL_INTERVAL_MS = 1500;

export function validateAdbHost(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 253 || s.startsWith("-")) return null;
  // IPv4, IPv6, or safe DNS/mDNS hostname
  if (net.isIP(s)) return s;
  if (/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(s)) return s;
  return null;
}

export function validateAdbPort(raw) {
  const n = typeof raw === "number" ? raw : /^\d{1,5}$/.test(String(raw ?? "").trim()) ? Number(String(raw).trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

export function validatePairingCode(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const s = String(raw).trim();
  if (!/^\d{4,12}$/.test(s)) return null;
  return s;
}

export function validateSerial(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 128 || s.startsWith("-")) return null;
  if (!/^[a-zA-Z0-9.:_\-[\]]+$/.test(s)) return null;
  return s;
}

export function buildAdbQrPayload(serviceName, password) {
  const safeName = String(serviceName || "").replace(/[;:\\]/g, "");
  const safePass = String(password || "").replace(/[;:\\]/g, "");
  return `WIFI:T:ADB;S:${safeName};P:${safePass};;`;
}

export function parseAdbMdnsServicesOutput(raw) {
  const out = [];
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith("list of")) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 3) continue;
    const name = cols[0];
    const serviceType = cols[1].replace(/\.+$/, "");
    const address = cols[2];
    const lastColon = address.lastIndexOf(":");
    if (lastColon <= 0) continue;
    const host = address.slice(0, lastColon).replace(/^\[|\]$/g, "");
    const port = validateAdbPort(address.slice(lastColon + 1));
    if (!host || !port) continue;
    out.push({ name, serviceType, host, port, address: `${host}:${port}` });
  }
  return out;
}

export function parseAdbDevicesOutput(raw) {
  const out = [];
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith("*") ||
      trimmed.toLowerCase().startsWith("list of devices")
    ) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta = {};
    for (const token of parts.slice(2)) {
      const eq = token.indexOf(":");
      if (eq > 0) meta[token.slice(0, eq)] = token.slice(eq + 1);
    }
    out.push({
      serial,
      state,
      model: meta.model || "",
      product: meta.product || "",
      device: meta.device || "",
      transportId: meta.transport_id || "",
      wireless: serial.includes(":") || serial.startsWith("adb-"),
    });
  }
  return out;
}

export function parseSshConfigText(text) {
  const hosts = [];
  let current = null;
  const flush = () => {
    if (current && current.alias) {
      hosts.push({
        alias: current.alias,
        hostName: current.hostName || current.alias,
        user: current.user || "",
        port: current.port || 22,
      });
    }
    current = null;
  };
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    if (!line) continue;
    const match = line.match(/^(\S+)\s+(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim();
    if (key === "host") {
      flush();
      const firstPattern = val.split(/\s+/)[0] || "";
      if (firstPattern && !/[*?!]/.test(firstPattern)) {
        current = { alias: firstPattern, hostName: "", user: "", port: 22 };
      }
      continue;
    }
    if (!current) continue;
    if (key === "hostname") current.hostName = val;
    else if (key === "user") current.user = val;
    else if (key === "port") {
      const p = validateAdbPort(val);
      if (p) current.port = p;
    }
  }
  flush();
  return hosts;
}

function listLocalLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const [iface, addrs] of Object.entries(nets)) {
    for (const a of addrs || []) {
      if (a.family === "IPv4" && !a.internal && a.address) {
        ips.push({ iface, address: a.address });
      }
    }
  }
  return ips;
}

function resolveAdbBinary() {
  const candidates = [
    process.env.CODEG_ADB_BIN,
    process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, "platform-tools", "adb") : null,
    "/usr/bin/adb",
    "/usr/lib/android-sdk/platform-tools/adb",
    "/usr/local/bin/adb",
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // try next
    }
  }
  return "adb";
}

function runExecFile(bin, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, LANG: "C.UTF-8" },
      },
      (err, stdout, stderr) => {
        const out = String(stdout || "").trim();
        const errText = String(stderr || "").trim();
        resolve({
          ok: !err,
          code: err ? err.code ?? 1 : 0,
          stdout: out,
          stderr: errText,
          combined: [out, errText].filter(Boolean).join("\n").trim(),
        });
      }
    );
  });
}

function probeTcp(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock = new net.Socket();
    let done = false;
    const finish = (reachable, error) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ reachable, latencyMs: Date.now() - start, error: error || null });
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true, null));
    sock.once("timeout", () => finish(false, `TCP timeout after ${timeoutMs}ms`));
    sock.once("error", (err) => finish(false, err.message));
    sock.connect(port, host);
  });
}

async function probeHttp(rawUrl, timeoutMs = 3500) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { reachable: false, latencyMs: 0, status: null, error: "Only http:// and https:// URLs are supported" };
    }
  } catch {
    return { reachable: false, latencyMs: 0, status: null, error: "Invalid URL" };
  }
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(parsed.href, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    return {
      reachable: true,
      latencyMs: Date.now() - start,
      status: res.status,
      error: null,
    };
  } catch (err) {
    return {
      reachable: false,
      latencyMs: Date.now() - start,
      status: null,
      error: String((err && err.message) || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createAdbConnectionsManager({
  dataDir,
  readJsonSafe,
  writeJsonAtomic,
  sendJson,
  readRequestBody,
} = {}) {
  const endpointsFile = dataDir ? path.join(dataDir, "custom-connections.json") : null;
  let activeQr = null;
  let qrTimer = null;

  function stopQrSession(nextStatus = "cancelled") {
    if (qrTimer) {
      clearInterval(qrTimer);
      qrTimer = null;
    }
    if (activeQr && (activeQr.status === "waiting" || activeQr.status === "pairing" || activeQr.status === "connecting")) {
      activeQr.status = nextStatus;
      activeQr.updatedAt = new Date().toISOString();
    }
  }

  function pushQrEvent(sess, msg) {
    sess.events.push(`[${new Date().toLocaleTimeString("en-GB", { hour12: false })}] ${msg}`);
    if (sess.events.length > 20) sess.events.shift();
    sess.updatedAt = new Date().toISOString();
  }

  function publicQrView(sess) {
    if (!sess) return null;
    return {
      id: sess.id,
      serviceName: sess.serviceName,
      qrPayload: sess.qrPayload,
      status: sess.status,
      message: sess.message,
      pairedHost: sess.pairedHost,
      pairedPort: sess.pairedPort,
      connectedTarget: sess.connectedTarget,
      expiresAt: sess.expiresAt,
      createdAt: sess.createdAt,
      updatedAt: sess.updatedAt,
      events: [...sess.events],
    };
  }

  async function pollActiveQr() {
    const sess = activeQr;
    if (!sess || sess.busy) return;
    if (Date.now() >= sess.expiresAtMs) {
      sess.message = "二维码会话已过期（120 秒），请重新生成或改用配对码连接。";
      pushQrEvent(sess, "QR session expired after 120s");
      stopQrSession("expired");
      return;
    }
    sess.busy = true;
    try {
      const adbBin = resolveAdbBinary();
      const mdns = await runExecFile(adbBin, ["mdns", "services"], 4000);
      const services = parseAdbMdnsServicesOutput(mdns.stdout);

      if (sess.status === "waiting") {
        const hit = services.find(
          (s) => s.serviceType === "_adb-tls-pairing._tcp" && s.name === sess.serviceName
        );
        if (hit) {
          sess.status = "pairing";
          sess.pairedHost = hit.host;
          sess.pairedPort = hit.port;
          sess.message = `已发现设备 ${hit.address}，正在自动执行配对…`;
          pushQrEvent(sess, `Found pairing service ${hit.address}, running adb pair...`);
          const pairRes = await runExecFile(adbBin, ["pair", hit.address, sess.password], 12_000);
          if (pairRes.ok && /successfully paired/i.test(pairRes.combined)) {
            sess.status = "connecting";
            sess.message = `配对成功 (${hit.host})，正在等待无线调试连接端口…`;
            pushQrEvent(sess, `Paired with ${hit.address}; watching _adb-tls-connect._tcp...`);
          } else {
            sess.status = "error";
            sess.message = pairRes.combined || "自动配对失败";
            pushQrEvent(sess, `Pairing failed: ${sess.message}`);
            stopQrSession("error");
            return;
          }
        }
      }

      if (sess.status === "connecting" && sess.pairedHost) {
        const connSvc = services.find(
          (s) => s.serviceType === "_adb-tls-connect._tcp" && s.host === sess.pairedHost
        );
        if (connSvc) {
          const connRes = await runExecFile(adbBin, ["connect", connSvc.address], 10_000);
          if (connRes.ok && /connected to|already connected/i.test(connRes.combined)) {
            sess.status = "connected";
            sess.connectedTarget = connSvc.address;
            sess.message = `配对并连接成功：${connSvc.address}`;
            pushQrEvent(sess, `Connected to ${connSvc.address}`);
            stopQrSession("connected");
            return;
          }
        }
        // Also check if adb already auto-attached the device via TLS
        const devRes = await runExecFile(adbBin, ["devices", "-l"], 4000);
        const devs = parseAdbDevicesOutput(devRes.stdout);
        const attached = devs.find(
          (d) =>
            d.state === "device" &&
            (d.serial.startsWith(`${sess.pairedHost}:`) || d.serial.includes("_adb-tls-connect"))
        );
        if (attached) {
          sess.status = "connected";
          sess.connectedTarget = attached.serial;
          sess.message = `配对并自动连接成功：${attached.serial}`;
          pushQrEvent(sess, `Device attached: ${attached.serial}`);
          stopQrSession("connected");
        }
      }
    } finally {
      sess.busy = false;
    }
  }

  function loadSavedEndpoints() {
    if (!endpointsFile || !readJsonSafe) return [];
    const data = readJsonSafe(endpointsFile, { endpoints: [] });
    return Array.isArray(data?.endpoints) ? data.endpoints.slice(0, MAX_SAVED_ENDPOINTS) : [];
  }

  function saveEndpoints(list) {
    if (!endpointsFile || !writeJsonAtomic) return;
    writeJsonAtomic(endpointsFile, { endpoints: list.slice(0, MAX_SAVED_ENDPOINTS) });
  }

  function readSshHosts() {
    const sshCfg = path.join(os.homedir(), ".ssh", "config");
    try {
      if (!fs.existsSync(sshCfg)) return [];
      return parseSshConfigText(fs.readFileSync(sshCfg, "utf8")).slice(0, 60);
    } catch {
      return [];
    }
  }

  async function handleRequest(req, res, pathname, urlObj) {
    // ── ADB Status ──
    if (pathname === "/api/custom/adb/status" && req.method === "GET") {
      const adbBin = resolveAdbBinary();
      const [verRes, mdnsCheck, devRes, mdnsServicesRes] = await Promise.all([
        runExecFile(adbBin, ["version"], 4000),
        runExecFile(adbBin, ["mdns", "check"], 4000),
        runExecFile(adbBin, ["devices", "-l"], 5000),
        runExecFile(adbBin, ["mdns", "services"], 4000),
      ]);
      const verLine = verRes.stdout.split(/\r?\n/).slice(0, 2).join(" · ");
      sendJson(res, 200, {
        ok: true,
        adbAvailable: verRes.ok,
        adbPath: adbBin,
        adbVersion: verLine || null,
        mdnsSupported: mdnsCheck.ok && /mdns daemon version/i.test(mdnsCheck.combined),
        mdnsDetail: mdnsCheck.combined || null,
        lanIps: listLocalLanIps(),
        devices: parseAdbDevicesOutput(devRes.stdout),
        mdnsServices: parseAdbMdnsServicesOutput(mdnsServicesRes.stdout),
        activeQr: publicQrView(activeQr),
      });
      return true;
    }

    // ── ADB QR Pairing Start / Status / Cancel ──
    if (pathname === "/api/custom/adb/qr/start" && req.method === "POST") {
      stopQrSession("cancelled");
      const adbBin = resolveAdbBinary();
      await runExecFile(adbBin, ["start-server"], 6000);
      const id = `qr_${crypto.randomBytes(4).toString("hex")}`;
      const serviceName = `studio-codeg-${crypto.randomBytes(4).toString("hex")}`;
      const password = crypto.randomBytes(9).toString("base64url").slice(0, 12);
      const qrPayload = buildAdbQrPayload(serviceName, password);
      const now = Date.now();
      activeQr = {
        id,
        serviceName,
        password,
        qrPayload,
        status: "waiting",
        message: "请用安卓设备的「无线调试 → 使用二维码配对设备」扫描此二维码…",
        pairedHost: null,
        pairedPort: null,
        connectedTarget: null,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + QR_SESSION_TTL_MS).toISOString(),
        expiresAtMs: now + QR_SESSION_TTL_MS,
        busy: false,
        events: [`[${new Date(now).toLocaleTimeString("en-GB", { hour12: false })}] Listening via adb mDNS for ${serviceName}`],
      };
      qrTimer = setInterval(() => void pollActiveQr(), QR_POLL_INTERVAL_MS);
      qrTimer.unref?.();
      sendJson(res, 200, { ok: true, session: publicQrView(activeQr) });
      return true;
    }

    if (pathname === "/api/custom/adb/qr/status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, session: publicQrView(activeQr) });
      return true;
    }

    if (pathname === "/api/custom/adb/qr/cancel" && req.method === "POST") {
      stopQrSession("cancelled");
      sendJson(res, 200, { ok: true, session: publicQrView(activeQr) });
      return true;
    }

    // ── ADB Pair (WLAN Pairing Code + Pairing Port) ──
    if (pathname === "/api/custom/adb/pair" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 8192);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const host = validateAdbHost(body.host);
        const port = validateAdbPort(body.port);
        const code = validatePairingCode(body.code);
        if (!host) return sendJson(res, 400, { ok: false, error: "IP 地址或主机名格式无效" }), true;
        if (!port) return sendJson(res, 400, { ok: false, error: "配对端口无效（需为 1–65535）" }), true;
        if (!code) return sendJson(res, 400, { ok: false, error: "配对码无效（通常为 6 位纯数字）" }), true;

        const adbBin = resolveAdbBinary();
        const target = `${host}:${port}`;
        const r = await runExecFile(adbBin, ["pair", target, code], 15_000);
        const success = r.ok && /successfully paired/i.test(r.combined);
        sendJson(res, success ? 200 : 400, {
          ok: success,
          target,
          output: r.combined || (success ? "Successfully paired" : "Pairing failed"),
          error: success ? null : r.combined || "配对失败，请确认「使用配对码配对设备」弹窗未关闭且配对端口正确",
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    // ── ADB Connect (Wireless Debugging Connect Port — DIFFERENT from Pairing Port!) ──
    if (pathname === "/api/custom/adb/connect" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 8192);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const host = validateAdbHost(body.host);
        const port = validateAdbPort(body.port);
        if (!host) return sendJson(res, 400, { ok: false, error: "IP 地址或主机名格式无效" }), true;
        if (!port) return sendJson(res, 400, { ok: false, error: "连接端口无效（需为 1–65535）" }), true;

        const adbBin = resolveAdbBinary();
        const target = `${host}:${port}`;
        const r = await runExecFile(adbBin, ["connect", target], 12_000);
        const success = r.ok && /connected to|already connected/i.test(r.combined) && !/failed|refused|unable/i.test(r.combined);
        sendJson(res, success ? 200 : 400, {
          ok: success,
          target,
          output: r.combined,
          error: success ? null : r.combined || "连接失败，请确认填写的是无线调试主页面的「连接端口」（不是配对弹窗的配对端口）",
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/adb/disconnect" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 4096);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const adbBin = resolveAdbBinary();
        const args = ["disconnect"];
        if (body.target) {
          const serial = validateSerial(body.target);
          if (!serial) return sendJson(res, 400, { ok: false, error: "无效设备标识" }), true;
          args.push(serial);
        }
        const r = await runExecFile(adbBin, args, 8000);
        sendJson(res, 200, { ok: r.ok, output: r.combined });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/adb/tcpip" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 4096);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const serial = validateSerial(body.serial);
        const port = validateAdbPort(body.port ?? 5555);
        if (!serial || !port) {
          sendJson(res, 400, { ok: false, error: "无效的设备标识或端口" });
          return true;
        }
        const adbBin = resolveAdbBinary();
        const r = await runExecFile(adbBin, ["-s", serial, "tcpip", String(port)], 10_000);
        sendJson(res, r.ok ? 200 : 400, { ok: r.ok, output: r.combined, port });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/adb/device-info" && req.method === "GET") {
      const serial = validateSerial(urlObj?.searchParams?.get("serial") || "");
      if (!serial) {
        sendJson(res, 400, { ok: false, error: "Invalid device serial" });
        return true;
      }
      const adbBin = resolveAdbBinary();
      const [androidVer, model, wmSize] = await Promise.all([
        runExecFile(adbBin, ["-s", serial, "shell", "getprop", "ro.build.version.release"], 4000),
        runExecFile(adbBin, ["-s", serial, "shell", "getprop", "ro.product.model"], 4000),
        runExecFile(adbBin, ["-s", serial, "shell", "wm", "size"], 4000),
      ]);
      sendJson(res, 200, {
        ok: true,
        serial,
        androidVersion: androidVer.stdout || null,
        model: model.stdout || null,
        screenSize: wmSize.stdout.replace(/^Physical size:\s*/i, "") || null,
      });
      return true;
    }

    if (pathname === "/api/custom/adb/restart" && req.method === "POST") {
      const adbBin = resolveAdbBinary();
      await runExecFile(adbBin, ["kill-server"], 5000);
      const r = await runExecFile(adbBin, ["start-server"], 8000);
      sendJson(res, r.ok ? 200 : 500, { ok: r.ok, output: r.combined });
      return true;
    }

    // ── Extensible Connections: SSH & LAN / Custom Endpoints ──
    if (pathname === "/api/custom/connections/overview" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        lanIps: listLocalLanIps(),
        sshHosts: readSshHosts(),
        endpoints: loadSavedEndpoints(),
      });
      return true;
    }

    if (pathname === "/api/custom/connections/ssh-test" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 4096);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const host = validateAdbHost(body.host);
        if (!host) return sendJson(res, 400, { ok: false, error: "SSH 主机名或 IP 无效" }), true;
        const port = body.port ? validateAdbPort(body.port) : 22;
        if (!port) return sendJson(res, 400, { ok: false, error: "SSH 端口无效" }), true;
        const user = typeof body.user === "string" ? body.user.trim() : "";
        if (user && !/^[a-zA-Z0-9._-]{1,64}$/.test(user)) {
          sendJson(res, 400, { ok: false, error: "SSH 用户名格式无效" });
          return true;
        }
        const target = user ? `${user}@${host}` : host;
        const start = Date.now();
        // Strictly non-interactive SSH probe: -T, -n, BatchMode=yes, ConnectTimeout, ServerAlive*, hard 8s timeout
        const r = await runExecFile(
          "ssh",
          [
            "-T",
            "-n",
            "-p",
            String(port),
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            "ConnectTimeout=5",
            "-o",
            "ServerAliveInterval=5",
            "-o",
            "ServerAliveCountMax=1",
            target,
            "echo CODEG_SSH_OK",
          ],
          8000
        );
        const ok = r.ok && r.stdout.includes("CODEG_SSH_OK");
        sendJson(res, 200, {
          ok,
          latencyMs: Date.now() - start,
          output: r.combined || (ok ? "SSH handshake succeeded" : "SSH test failed"),
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/connections/probe" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 4096);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        if (body.type === "http") {
          const result = await probeHttp(String(body.url || ""));
          sendJson(res, 200, { ok: true, ...result });
          return true;
        }
        const host = validateAdbHost(body.host);
        const port = validateAdbPort(body.port);
        if (!host || !port) {
          sendJson(res, 400, { ok: false, error: "主机地址或端口无效" });
          return true;
        }
        const result = await probeTcp(host, port, 3000);
        sendJson(res, 200, { ok: true, host, port, ...result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/connections/endpoints" && req.method === "POST") {
      try {
        const raw = await readRequestBody(req, 8192);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const name = String(body.name || "").trim().slice(0, 64);
        const type = body.type === "http" ? "http" : "tcp";
        if (!name) return sendJson(res, 400, { ok: false, error: "名称不能为空" }), true;
        let entry;
        if (type === "http") {
          let u;
          try {
            u = new URL(String(body.url || "").trim());
            if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
          } catch {
            sendJson(res, 400, { ok: false, error: "URL 格式无效（仅支持 http:// 或 https://）" });
            return true;
          }
          entry = { id: `ep_${crypto.randomBytes(4).toString("hex")}`, name, type, url: u.href };
        } else {
          const host = validateAdbHost(body.host);
          const port = validateAdbPort(body.port);
          if (!host || !port) return sendJson(res, 400, { ok: false, error: "主机地址或端口无效" }), true;
          entry = { id: `ep_${crypto.randomBytes(4).toString("hex")}`, name, type, host, port };
        }
        const list = [entry, ...loadSavedEndpoints()].slice(0, MAX_SAVED_ENDPOINTS);
        saveEndpoints(list);
        sendJson(res, 200, { ok: true, endpoint: entry, endpoints: list });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (pathname === "/api/custom/connections/endpoints" && req.method === "DELETE") {
      const id = String(urlObj?.searchParams?.get("id") || "").trim();
      const next = loadSavedEndpoints().filter((e) => e.id !== id);
      saveEndpoints(next);
      sendJson(res, 200, { ok: true, endpoints: next });
      return true;
    }

    return false;
  }

  return {
    handleRequest,
    dispose() {
      stopQrSession("cancelled");
    },
  };
}
