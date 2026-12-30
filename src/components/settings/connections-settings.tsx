"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useLocale } from "next-intl"
import {
  Activity,
  AlertTriangle,
  Cable,
  Check,
  Copy,
  Info,
  Loader2,
  Network,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  RotateCw,
  Server,
  Smartphone,
  Terminal,
  Trash2,
  Unplug,
  Wifi,
  X,
} from "lucide-react"
import { QRCodeSVG } from "qrcode.react"
import { toast } from "sonner"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

interface LanIp {
  iface: string
  address: string
}

interface AdbDevice {
  serial: string
  state: string
  model: string
  product: string
  device: string
  transportId: string
  wireless: boolean
}

interface AdbMdnsService {
  name: string
  serviceType: string
  host: string
  port: number
  address: string
}

interface AdbQrSession {
  id: string
  serviceName: string
  qrPayload: string
  status: "waiting" | "pairing" | "connecting" | "connected" | "expired" | "cancelled" | "error"
  message: string
  pairedHost: string | null
  pairedPort: number | null
  connectedTarget: string | null
  expiresAt: string
  events: string[]
}

interface AdbStatus {
  adbAvailable: boolean
  adbPath: string
  adbVersion: string | null
  mdnsSupported: boolean
  mdnsDetail: string | null
  lanIps: LanIp[]
  devices: AdbDevice[]
  mdnsServices: AdbMdnsService[]
  activeQr: AdbQrSession | null
}

interface SshHostEntry {
  alias: string
  hostName: string
  user: string
  port: number
}

interface CustomEndpoint {
  id: string
  name: string
  type: "tcp" | "http"
  host?: string
  port?: number
  url?: string
}

type ConnTab = "adb" | "ssh" | "endpoints"
type AdbMode = "qr" | "manual"

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement("textarea")
    ta.value = text
    ta.style.position = "fixed"
    ta.style.opacity = "0"
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand("copy")
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function ConnectionsSettings() {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")

  const [tab, setTab] = useState<ConnTab>("adb")
  const [adbMode, setAdbMode] = useState<AdbMode>("manual")
  const [adbStatus, setAdbStatus] = useState<AdbStatus | null>(null)
  const [loadingAdb, setLoadingAdb] = useState(false)
  const [restartingAdb, setRestartingAdb] = useState(false)

  // QR pairing state
  const [qrSession, setQrSession] = useState<AdbQrSession | null>(null)
  const [startingQr, setStartingQr] = useState(false)

  // Manual WLAN pairing + connect state (two distinct ports!)
  const [hostPreset, setHostPreset] = useState<"local" | "lan">("local")
  const [hostInput, setHostInput] = useState("127.0.0.1")
  const [pairPort, setPairPort] = useState("")
  const [pairCode, setPairCode] = useState("")
  const [connectPort, setConnectPort] = useState("")
  const [pairing, setPairing] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [pairFeedback, setPairFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const [connectFeedback, setConnectFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const [deviceDetails, setDeviceDetails] = useState<
    Record<string, { androidVersion: string | null; model: string | null; screenSize: string | null }>
  >({})
  const [busySerial, setBusySerial] = useState<string | null>(null)

  // SSH & Custom Endpoints state
  const [lanIps, setLanIps] = useState<LanIp[]>([])
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([])
  const [endpoints, setEndpoints] = useState<CustomEndpoint[]>([])
  const [sshTestHost, setSshTestHost] = useState("")
  const [sshTestUser, setSshTestUser] = useState("")
  const [sshTestPort, setSshTestPort] = useState("22")
  const [testingSsh, setTestingSsh] = useState<string | null>(null)
  const [sshResults, setSshResults] = useState<Record<string, { ok: boolean; latencyMs?: number; output: string }>>({})

  const [epName, setEpName] = useState("")
  const [epType, setEpType] = useState<"http" | "tcp">("http")
  const [epUrl, setEpUrl] = useState("")
  const [epHost, setEpHost] = useState("127.0.0.1")
  const [epPort, setEpPort] = useState("")
  const [probingId, setProbingId] = useState<string | null>(null)
  const [probeResults, setProbeResults] = useState<
    Record<string, { reachable: boolean; latencyMs: number; status?: number | null; error?: string | null }>
  >({})
  const qrPollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const refreshAdbStatus = useCallback(async () => {
    setLoadingAdb(true)
    try {
      const res = await fetch("/api/custom/adb/status", { cache: "no-store" })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) {
        setAdbStatus(data)
        if (data.lanIps) setLanIps(data.lanIps)
        if (data.activeQr) setQrSession(data.activeQr)
      }
    } catch {
      // ignore offline
    } finally {
      setLoadingAdb(false)
    }
  }, [])

  const refreshOverview = useCallback(async () => {
    try {
      const res = await fetch("/api/custom/connections/overview", { cache: "no-store" })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) {
        setLanIps(data.lanIps || [])
        setSshHosts(data.sshHosts || [])
        setEndpoints(data.endpoints || [])
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    void refreshAdbStatus()
    void refreshOverview()
  }, [refreshAdbStatus, refreshOverview])

  // Poll active QR pairing session every 1.5s while waiting/pairing/connecting
  useEffect(() => {
    if (qrPollRef.current) {
      clearInterval(qrPollRef.current)
      qrPollRef.current = null
    }
    const active =
      qrSession &&
      (qrSession.status === "waiting" ||
        qrSession.status === "pairing" ||
        qrSession.status === "connecting")
    if (!active) return

    qrPollRef.current = setInterval(() => {
      void fetch("/api/custom/adb/qr/status", { cache: "no-store" })
        .then((r) => r.json())
        .then((data) => {
          if (data?.ok && data.session) {
            setQrSession(data.session)
            if (data.session.status === "connected") {
              toast.success(
                isZh
                  ? `扫码配对并连接成功：${data.session.connectedTarget || ""}`
                  : `Paired & connected: ${data.session.connectedTarget || ""}`
              )
              void refreshAdbStatus()
            }
          }
        })
        .catch(() => {})
    }, 1500)

    return () => {
      if (qrPollRef.current) {
        clearInterval(qrPollRef.current)
        qrPollRef.current = null
      }
    }
  }, [qrSession?.id, qrSession?.status, isZh, refreshAdbStatus])

  const handleStartQr = async () => {
    setStartingQr(true)
    try {
      const res = await fetch("/api/custom/adb/qr/start", { method: "POST" })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok || !data.session) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setQrSession(data.session)
      setAdbMode("qr")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingQr(false)
    }
  }

  const handleCancelQr = async () => {
    try {
      const res = await fetch("/api/custom/adb/qr/cancel", { method: "POST" })
      const data = await res.json().catch(() => null)
      if (data?.session) setQrSession(data.session)
      else setQrSession(null)
    } catch {
      setQrSession(null)
    }
  }

  const handleAdbPair = async () => {
    setPairing(true)
    setPairFeedback(null)
    try {
      const res = await fetch("/api/custom/adb/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: hostInput.trim(),
          port: pairPort.trim(),
          code: pairCode.trim(),
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        const msg = data?.error || data?.output || `HTTP ${res.status}`
        setPairFeedback({ ok: false, text: msg })
        toast.error(isZh ? "ADB 配对失败" : "ADB pairing failed", { description: msg })
        return
      }
      const msg = data.output || "Successfully paired"
      setPairFeedback({ ok: true, text: msg })
      setPairCode("")
      toast.success(
        isZh
          ? "配对成功！请继续在下方填入无线调试主页面的「连接端口」进行连接"
          : "Paired! Now enter the Connect Port from the main Wireless Debugging screen"
      )
      void refreshAdbStatus()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setPairFeedback({ ok: false, text: msg })
      toast.error(msg)
    } finally {
      setPairing(false)
    }
  }

  const handleAdbConnect = async (overrideHost?: string, overridePort?: number | string) => {
    const h = (overrideHost ?? hostInput).trim()
    const p = String(overridePort ?? connectPort).trim()
    setConnecting(true)
    setConnectFeedback(null)
    try {
      const res = await fetch("/api/custom/adb/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: h, port: p }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        const msg = data?.error || data?.output || `HTTP ${res.status}`
        setConnectFeedback({ ok: false, text: msg })
        toast.error(isZh ? "ADB 连接失败" : "ADB connect failed", { description: msg })
        return
      }
      const msg = data.output || `Connected to ${h}:${p}`
      setConnectFeedback({ ok: true, text: msg })
      toast.success(isZh ? `已连接设备：${h}:${p}` : `Connected: ${h}:${p}`)
      void refreshAdbStatus()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setConnectFeedback({ ok: false, text: msg })
      toast.error(msg)
    } finally {
      setConnecting(false)
    }
  }

  const handleDisconnect = async (serial: string) => {
    setBusySerial(serial)
    try {
      await fetch("/api/custom/adb/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: serial }),
      })
      toast.success(isZh ? `已断开：${serial}` : `Disconnected: ${serial}`)
      void refreshAdbStatus()
    } finally {
      setBusySerial(null)
    }
  }

  const handleTcpip5555 = async (serial: string) => {
    setBusySerial(serial)
    try {
      const res = await fetch("/api/custom/adb/tcpip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serial, port: 5555 }),
      })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) {
        toast.success(
          isZh
            ? `已切换到固定 TCP 5555 端口（后续可直接连 IP:5555）`
            : "Switched device to TCP port 5555"
        )
      } else {
        toast.error(data?.output || "tcpip 5555 failed")
      }
    } finally {
      setBusySerial(null)
    }
  }

  const handleInspectDevice = async (serial: string) => {
    setBusySerial(serial)
    try {
      const res = await fetch(
        `/api/custom/adb/device-info?serial=${encodeURIComponent(serial)}`,
        { cache: "no-store" }
      )
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) {
        setDeviceDetails((prev) => ({
          ...prev,
          [serial]: {
            androidVersion: data.androidVersion,
            model: data.model,
            screenSize: data.screenSize,
          },
        }))
      }
    } finally {
      setBusySerial(null)
    }
  }

  const handleRestartAdb = async () => {
    setRestartingAdb(true)
    try {
      await fetch("/api/custom/adb/restart", { method: "POST" })
      toast.success(isZh ? "ADB 服务已重启" : "ADB server restarted")
      void refreshAdbStatus()
    } finally {
      setRestartingAdb(false)
    }
  }

  const handleTestSsh = async (key: string, host: string, port: number | string, user: string) => {
    setTestingSsh(key)
    try {
      const res = await fetch("/api/custom/connections/ssh-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host, port, user }),
      })
      const data = await res.json().catch(() => null)
      setSshResults((prev) => ({
        ...prev,
        [key]: {
          ok: Boolean(data?.ok),
          latencyMs: data?.latencyMs,
          output: data?.output || data?.error || `HTTP ${res.status}`,
        },
      }))
    } catch (err) {
      setSshResults((prev) => ({
        ...prev,
        [key]: { ok: false, output: err instanceof Error ? err.message : String(err) },
      }))
    } finally {
      setTestingSsh(null)
    }
  }

  const handleAddEndpoint = async () => {
    try {
      const res = await fetch("/api/custom/connections/endpoints", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          epType === "http"
            ? { name: epName, type: "http", url: epUrl }
            : { name: epName, type: "tcp", host: epHost, port: epPort }
        ),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        toast.error(data?.error || `HTTP ${res.status}`)
        return
      }
      setEndpoints(data.endpoints || [])
      setEpName("")
      setEpUrl("")
      setEpPort("")
      toast.success(isZh ? "已保存服务端点" : "Endpoint saved")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleProbeEndpoint = async (ep: CustomEndpoint) => {
    setProbingId(ep.id)
    try {
      const res = await fetch("/api/custom/connections/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          ep.type === "http"
            ? { type: "http", url: ep.url }
            : { type: "tcp", host: ep.host, port: ep.port }
        ),
      })
      const data = await res.json().catch(() => null)
      if (data) {
        setProbeResults((prev) => ({
          ...prev,
          [ep.id]: {
            reachable: Boolean(data.reachable),
            latencyMs: Number(data.latencyMs || 0),
            status: data.status ?? null,
            error: data.error ?? null,
          },
        }))
      }
    } finally {
      setProbingId(null)
    }
  }

  const handleDeleteEndpoint = async (id: string) => {
    const res = await fetch(
      `/api/custom/connections/endpoints?id=${encodeURIComponent(id)}`,
      { method: "DELETE" }
    )
    const data = await res.json().catch(() => null)
    if (res.ok && data?.ok) {
      setEndpoints(data.endpoints || [])
    }
  }

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-4 p-3 md:p-4">
        {/* Top module switcher */}
        <div
          role="tablist"
          className="flex flex-wrap items-center gap-1.5 rounded-xl border bg-card p-1.5"
        >
          {(
            [
              ["adb", Smartphone, isZh ? "ADB 无线调试" : "ADB Wireless"],
              ["ssh", Terminal, isZh ? "SSH 远程主机" : "SSH Hosts"],
              ["endpoints", Network, isZh ? "局域网与服务探测" : "LAN & Services"],
            ] as const
          ).map(([id, Icon, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                "inline-flex flex-1 select-none items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-none sm:flex-none",
                tab === id
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground"
              )}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </div>

        {/* ═══════════════ TAB 1: ADB WIRELESS DEBUGGING ═══════════════ */}
        {tab === "adb" ? (
          <div className="space-y-4">
            {/* Environment bar */}
            <section className="rounded-xl border bg-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Cable className="size-4 text-primary" />
                  <h2 className="text-sm font-semibold">
                    {isZh ? "ADB 无线调试连接管理" : "ADB Wireless Debugging"}
                  </h2>
                  <Badge variant={adbStatus?.adbAvailable ? "secondary" : "destructive"} className="text-[10px]">
                    {adbStatus?.adbAvailable
                      ? isZh
                        ? "ADB 就绪"
                        : "ADB Ready"
                      : isZh
                        ? "未检测到 ADB"
                        : "ADB Missing"}
                  </Badge>
                  {adbStatus?.mdnsSupported ? (
                    <Badge variant="outline" className="text-[10px]">
                      mDNS OK
                    </Badge>
                  ) : adbStatus?.adbAvailable ? (
                    <Badge
                      variant="outline"
                      className="border-amber-500/50 text-[10px] text-amber-700 dark:text-amber-400"
                    >
                      {isZh ? "mDNS 未启用" : "mDNS unavailable"}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={loadingAdb}
                    onClick={() => void refreshAdbStatus()}
                  >
                    <RefreshCw className={cn("mr-1 size-3", loadingAdb && "animate-spin")} />
                    {isZh ? "刷新" : "Refresh"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={restartingAdb}
                    onClick={() => void handleRestartAdb()}
                  >
                    <RotateCw className={cn("mr-1 size-3", restartingAdb && "animate-spin")} />
                    {isZh ? "重启 ADB" : "Restart ADB"}
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span>{adbStatus?.adbVersion || (isZh ? "正在探测本机 adb…" : "Probing adb…")}</span>
                {lanIps.length > 0 ? (
                  <span className="font-mono">
                    · {isZh ? "本机局域网 IP：" : "Local LAN: "}
                    {lanIps.map((x) => x.address).join(", ")}
                  </span>
                ) : null}
              </div>

              {/* Explicit Port-Difference Guide (Critical user requirement!) */}
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/8 p-3 text-xs space-y-1.5">
                <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="size-4 shrink-0" />
                  <span>
                    {isZh
                      ? "重要指引：无线调试的「配对端口」与「连接端口」是不一样的！"
                      : "Important: Pairing Port and Connect Port are TWO DIFFERENT ports!"}
                  </span>
                </div>
                <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-foreground/85">
                  <li>
                    {isZh
                      ? "在安卓手机/平板打开「设置 → 开发者选项 → 无线调试」（未开启开发者选项时，先在「关于手机」连续点击版本号 7 次）。"
                      : "On Android, open Settings → Developer options → Wireless debugging."}
                  </li>
                  <li>
                    <strong className="text-foreground">
                      {isZh ? "第 1 步（首次配对）：" : "Step 1 (First-time Pair): "}
                    </strong>
                    {isZh
                      ? "点击「使用配对码配对设备」，弹窗里显示的「IP 地址和端口」是临时配对端口（例如 37215）+ 6 位配对码。⚠️ 配对完成前请勿关闭该弹窗，否则端口会立即失效！"
                      : "Tap 'Pair device with pairing code'. The popup shows a temporary Pairing Port + 6-digit code. Keep the popup open until pairing succeeds!"}
                  </li>
                  <li>
                    <strong className="text-foreground">
                      {isZh ? "第 2 步（连接设备）：" : "Step 2 (Connect): "}
                    </strong>
                    {isZh
                      ? "配对成功后返回「无线调试」主页面，顶部「IP 地址和端口」处显示的是连接端口（例如 41823，与第 1 步不同！），将其填入连接框即可连上。已配对过的设备可直接跳过第 1 步。"
                      : "Return to the main Wireless debugging screen. Use the IP & Connect Port shown at the top (different from Step 1) to connect. Already-paired devices can skip Step 1."}
                  </li>
                  <li>
                    <strong className="text-foreground">
                      {isZh ? "连本机（Termux / proot 宿主）：" : "Local Android Host: "}
                    </strong>
                    {isZh
                      ? "IP 直接填 127.0.0.1；建议用安卓分屏或悬浮窗打开本页，这样切到系统「配对码弹窗」时弹窗不会消失。"
                      : "Use 127.0.0.1 and open Android split-screen so the pairing popup stays visible."}
                  </li>
                </ol>
              </div>
            </section>

            {/* Two Connection Modes: QR Code vs Manual WLAN Pairing/Connect */}
            <section className="rounded-xl border bg-card p-4 space-y-4">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setAdbMode("qr")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium",
                    adbMode === "qr"
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted"
                  )}
                >
                  <QrCode className="size-3.5" />
                  {isZh ? "方式一：扫码配对连接（同局域网设备）" : "Mode 1: QR Code Pairing"}
                </button>
                <button
                  type="button"
                  onClick={() => setAdbMode("manual")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium",
                    adbMode === "manual"
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted"
                  )}
                >
                  <Wifi className="size-3.5" />
                  {isZh ? "方式二：WLAN 配对码与连接端口（本机 / 局域网）" : "Mode 2: WLAN Pairing Code & Port"}
                </button>
              </div>

              {adbMode === "qr" ? (
                <div className="grid gap-4 md:grid-cols-[240px_1fr]">
                  <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-background p-4">
                    {qrSession && qrSession.status !== "cancelled" ? (
                      <>
                        <div className="rounded-lg bg-white p-3 shadow-xs">
                          <QRCodeSVG value={qrSession.qrPayload} size={184} level="M" />
                        </div>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {qrSession.serviceName}
                        </span>
                      </>
                    ) : (
                      <div className="flex h-48 flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
                        <QrCode className="size-10 opacity-40" />
                        <span>{isZh ? "点击右侧按钮生成无线调试二维码" : "Generate an ADB pairing QR code"}</span>
                      </div>
                    )}
                  </div>

                  <div className="space-y-3 text-xs">
                    <div className="space-y-1">
                      <h3 className="font-semibold">
                        {isZh ? "安卓「无线调试 → 使用二维码配对设备」直接扫码" : "Scan via Android Wireless Debugging → Pair with QR Code"}
                      </h3>
                      <p className="leading-relaxed text-muted-foreground">
                        {isZh
                          ? "生成符合 Android AOSP 标准的 WIFI:T:ADB 二维码。同局域网下的手机或平板打开「无线调试 → 使用二维码配对设备」扫描后，后端会自动通过 mDNS 发现配对端口完成配对，并自动查找连接端口建立连接。"
                          : "Generates a standard Android WIFI:T:ADB QR code. When scanned on the same LAN, Codeg automatically discovers the pairing & connect services via mDNS."}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={startingQr}
                        onClick={() => void handleStartQr()}
                      >
                        {startingQr ? (
                          <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                        ) : (
                          <QrCode className="mr-1.5 size-3.5" />
                        )}
                        {qrSession ? (isZh ? "重新生成二维码" : "Regenerate QR") : isZh ? "生成配对二维码" : "Generate QR Code"}
                      </Button>
                      {qrSession &&
                      (qrSession.status === "waiting" ||
                        qrSession.status === "pairing" ||
                        qrSession.status === "connecting") ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void handleCancelQr()}
                        >
                          <X className="mr-1 size-3.5" />
                          {isZh ? "取消监听" : "Cancel"}
                        </Button>
                      ) : null}
                    </div>

                    {qrSession ? (
                      <div className="space-y-1.5 rounded-lg border border-border bg-muted/25 p-2.5">
                        <div className="flex items-center gap-2">
                          <Badge
                            variant={
                              qrSession.status === "connected"
                                ? "default"
                                : qrSession.status === "error" || qrSession.status === "expired"
                                  ? "destructive"
                                  : "secondary"
                            }
                            className="text-[10px]"
                          >
                            {qrSession.status.toUpperCase()}
                          </Badge>
                          <span className="font-medium">{qrSession.message}</span>
                        </div>
                        {qrSession.events.length > 0 ? (
                          <div className="max-h-24 overflow-y-auto rounded bg-background/80 p-1.5 font-mono text-[10px] text-muted-foreground">
                            {qrSession.events.map((ev, i) => (
                              <div key={i}>{ev}</div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {adbStatus && adbStatus.adbAvailable && !adbStatus.mdnsSupported ? (
                      <div className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-amber-500/45 bg-amber-500/10 p-2.5 text-[11px] text-amber-800 dark:text-amber-300">
                        <div className="flex items-start gap-1.5">
                          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            {isZh
                              ? "检测到当前宿主机 adb 未启用 mDNS 发现守护进程（常见于发行版自带 adb 或容器环境），扫码后可能无法自动发现配对端口。推荐直接使用「方式二（WLAN 配对码与连接端口）」。"
                              : "This host's adb build does not expose an mDNS discovery daemon, so QR auto-discovery may not trigger. Use Mode 2 (WLAN Pairing Code & Port) instead."}
                          </span>
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setAdbMode("manual")}
                        >
                          {isZh ? "切换到方式二" : "Switch to Mode 2"}
                        </Button>
                      </div>
                    ) : null}

                    <div className="flex items-start gap-1.5 rounded-lg border border-border/70 bg-muted/20 p-2.5 text-[11px] text-muted-foreground">
                      <Info className="mt-0.5 size-3.5 shrink-0 text-primary" />
                      <span>
                        {isZh
                          ? "提示：如果路由器开启了 AP 隔离、热点禁止 mDNS 组播，或容器环境屏蔽了 5353/UDP 组播，扫码后若 15 秒无响应，请直接切换到「方式二（WLAN 配对码与连接端口）」，无需 mDNS 即可 100% 连通。"
                          : "Note: If Wi-Fi AP isolation or container networking blocks mDNS multicast, switch to Mode 2 (WLAN Pairing Code & Connect Port)."}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Target device preset: Local Android host (127.0.0.1) vs LAN device */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">{isZh ? "目标设备：" : "Target:"}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setHostPreset("local")
                        setHostInput("127.0.0.1")
                      }}
                      className={cn(
                        "rounded-md border px-2.5 py-1 text-[11px]",
                        hostPreset === "local"
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      )}
                    >
                      {isZh ? "本机 Android 宿主 (127.0.0.1)" : "This Device (127.0.0.1)"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setHostPreset("lan")
                        if (hostInput === "127.0.0.1") {
                          const firstIp = lanIps[0]?.address
                          setHostInput(
                            firstIp
                              ? `${firstIp.split(".").slice(0, 3).join(".")}.`
                              : "192.168.1."
                          )
                        }
                      }}
                      className={cn(
                        "rounded-md border px-2.5 py-1 text-[11px]",
                        hostPreset === "lan"
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      )}
                    >
                      {isZh ? "局域网其他设备 (填写对方 IP)" : "Other LAN Device"}
                    </button>
                  </div>

                  <div className="grid gap-3 md:grid-cols-2">
                    {/* Step 1: Pair */}
                    <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">
                          {isZh ? "第 1 步：WLAN 配对（首次需要）" : "Step 1: Pair (First Time)"}
                        </span>
                        <Badge variant="outline" className="text-[10px]">
                          adb pair
                        </Badge>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {isZh
                          ? "填「使用配对码配对设备」弹窗里的 IP、配对端口与 6 位配对码。"
                          : "Use the IP, temporary Pairing Port, and 6-digit code from the pairing popup."}
                      </p>
                      <div className="space-y-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-muted-foreground">
                            {isZh ? "设备 IP 地址" : "Device IP"}
                          </label>
                          <Input
                            value={hostInput}
                            onChange={(e) => setHostInput(e.target.value)}
                            placeholder="127.0.0.1 / 192.168.1.x"
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-amber-700 dark:text-amber-400">
                              {isZh ? "配对端口（弹窗内）" : "Pairing Port (Popup)"}
                            </label>
                            <Input
                              value={pairPort}
                              onChange={(e) => setPairPort(e.target.value)}
                              placeholder="例如 37215"
                              inputMode="numeric"
                              className="h-8 font-mono text-xs"
                            />
                          </div>
                          <div>
                            <label className="mb-1 block text-[11px] text-muted-foreground">
                              {isZh ? "6 位配对码" : "6-Digit Code"}
                            </label>
                            <Input
                              value={pairCode}
                              onChange={(e) => setPairCode(e.target.value)}
                              placeholder="例如 482910"
                              inputMode="numeric"
                              className="h-8 font-mono text-xs"
                            />
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          disabled={pairing || !hostInput.trim() || !pairPort.trim() || !pairCode.trim()}
                          onClick={() => void handleAdbPair()}
                          className="w-full"
                        >
                          {pairing ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
                          {isZh ? "执行配对 (adb pair)" : "Pair Device"}
                        </Button>
                        {pairFeedback ? (
                          <p
                            className={cn(
                              "rounded border px-2 py-1.5 font-mono text-[11px] break-all",
                              pairFeedback.ok
                                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                : "border-destructive/40 bg-destructive/10 text-destructive"
                            )}
                          >
                            {pairFeedback.text}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    {/* Step 2: Connect */}
                    <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">
                          {isZh ? "第 2 步：连接设备（配对后 / 重连）" : "Step 2: Connect Device"}
                        </span>
                        <Badge variant="outline" className="text-[10px]">
                          adb connect
                        </Badge>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {isZh
                          ? "填「无线调试」主页面顶部显示的 IP 与连接端口（注意与第 1 步配对端口不同！已配对可直接点此连接）。"
                          : "Use the Connect Port shown at the top of the Wireless debugging page (different from Pairing Port)."}
                      </p>
                      <div className="space-y-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-muted-foreground">
                            {isZh ? "设备 IP 地址（与第 1 步同步）" : "Device IP"}
                          </label>
                          <Input
                            value={hostInput}
                            onChange={(e) => setHostInput(e.target.value)}
                            placeholder="127.0.0.1 / 192.168.1.x"
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-primary">
                            {isZh ? "连接端口（无线调试主页面，非配对端口）" : "Connect Port (Main Screen)"}
                          </label>
                          <Input
                            value={connectPort}
                            onChange={(e) => setConnectPort(e.target.value)}
                            placeholder="例如 41823（或 tcpip 5555）"
                            inputMode="numeric"
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={connecting || !hostInput.trim() || !connectPort.trim()}
                          onClick={() => void handleAdbConnect()}
                          className="w-full"
                        >
                          {connecting ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
                          {isZh ? "连接设备 (adb connect)" : "Connect Device"}
                        </Button>
                        {connectFeedback ? (
                          <p
                            className={cn(
                              "rounded border px-2 py-1.5 font-mono text-[11px] break-all",
                              connectFeedback.ok
                                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                : "border-destructive/40 bg-destructive/10 text-destructive"
                            )}
                          >
                            {connectFeedback.text}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </section>

            {/* Discovered mDNS Connect Services + Connected Devices */}
            <section className="rounded-xl border bg-card p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  {isZh
                    ? `已连接 ADB 设备 (${adbStatus?.devices.length ?? 0})`
                    : `Connected ADB Devices (${adbStatus?.devices.length ?? 0})`}
                </span>
                {adbStatus && adbStatus.mdnsServices.length > 0 ? (
                  <Badge variant="secondary" className="text-[10px]">
                    <Radio className="mr-1 size-3" />
                    {isZh
                      ? `mDNS 发现 ${adbStatus.mdnsServices.length} 个服务`
                      : `${adbStatus.mdnsServices.length} mDNS`}
                  </Badge>
                ) : null}
              </div>

              {adbStatus && adbStatus.mdnsServices.filter((s) => s.serviceType === "_adb-tls-connect._tcp").length > 0 ? (
                <div className="space-y-1.5 rounded-lg border border-primary/30 bg-primary/5 p-2.5">
                  <p className="text-[11px] font-medium text-primary">
                    {isZh ? "局域网自动发现的无线调试连接端口（点击直连）：" : "Discovered wireless connect ports:"}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {adbStatus.mdnsServices
                      .filter((s) => s.serviceType === "_adb-tls-connect._tcp")
                      .map((svc) => (
                        <Button
                          key={`${svc.name}-${svc.address}`}
                          type="button"
                          size="xs"
                          variant="secondary"
                          onClick={() => {
                            setHostInput(svc.host)
                            setConnectPort(String(svc.port))
                            void handleAdbConnect(svc.host, svc.port)
                          }}
                        >
                          <Wifi className="mr-1 size-3" />
                          {svc.address}
                        </Button>
                      ))}
                  </div>
                </div>
              ) : null}

              {!adbStatus || adbStatus.devices.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border py-6 text-center text-muted-foreground">
                  {isZh
                    ? "当前暂无已连接的 ADB 设备。请通过上方二维码或 WLAN 配对码添加。"
                    : "No ADB devices connected yet."}
                </p>
              ) : (
                <div className="space-y-2">
                  {adbStatus.devices.map((dev) => {
                    const info = deviceDetails[dev.serial]
                    const busy = busySerial === dev.serial
                    return (
                      <div
                        key={dev.serial}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 p-3"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold">{dev.serial}</span>
                            <Badge
                              variant={dev.state === "device" ? "default" : "destructive"}
                              className="text-[10px]"
                            >
                              {dev.state}
                            </Badge>
                            {dev.model ? (
                              <Badge variant="outline" className="text-[10px]">
                                {dev.model}
                              </Badge>
                            ) : null}
                          </div>
                          {info ? (
                            <p className="text-[11px] text-muted-foreground">
                              Android {info.androidVersion || "?"} · {info.model || dev.model || "Device"} ·{" "}
                              {info.screenSize || "?"}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {dev.state === "device" ? (
                            <>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => void handleInspectDevice(dev.serial)}
                              >
                                {isZh ? "读取信息" : "Inspect"}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => void handleTcpip5555(dev.serial)}
                                title={isZh ? "切换为固定 5555 端口方便重连" : "Enable TCP/IP 5555"}
                              >
                                TCP 5555
                              </Button>
                            </>
                          ) : null}
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleDisconnect(dev.serial)}
                            className="text-destructive hover:bg-destructive/10"
                          >
                            <Unplug className="mr-1 size-3" />
                            {isZh ? "断开" : "Disconnect"}
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        ) : null}

        {/* ═══════════════ TAB 2: SSH HOSTS ═══════════════ */}
        {tab === "ssh" ? (
          <div className="space-y-4 text-xs">
            <section className="rounded-xl border bg-card p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Terminal className="size-4 text-primary" />
                  <h2 className="text-sm font-semibold">
                    {isZh ? "SSH 远程主机连通性测试" : "SSH Remote Hosts"}
                  </h2>
                </div>
                <Button type="button" size="xs" variant="outline" onClick={() => void refreshOverview()}>
                  <RefreshCw className="mr-1 size-3" />
                  {isZh ? "重新读取 ~/.ssh/config" : "Reload ~/.ssh/config"}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                {isZh
                  ? "采用非交互安全探测（BatchMode=yes + ConnectTimeout=5s + 硬超时 8s），绝不卡死终端，且不读取或展示私钥内容。"
                  : "Runs non-interactive SSH connectivity probes (BatchMode=yes, 8s hard timeout) without exposing private keys."}
              </p>

              <div className="grid gap-2 sm:grid-cols-[1fr_110px_80px_auto]">
                <Input
                  value={sshTestHost}
                  onChange={(e) => setSshTestHost(e.target.value)}
                  placeholder={isZh ? "主机名 / IP（如 192.168.1.10）" : "Host or IP"}
                  className="h-8 font-mono text-xs"
                />
                <Input
                  value={sshTestUser}
                  onChange={(e) => setSshTestUser(e.target.value)}
                  placeholder={isZh ? "用户名（可选）" : "User (opt)"}
                  className="h-8 font-mono text-xs"
                />
                <Input
                  value={sshTestPort}
                  onChange={(e) => setSshTestPort(e.target.value)}
                  placeholder="22"
                  inputMode="numeric"
                  className="h-8 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={!sshTestHost.trim() || testingSsh === "__adhoc__"}
                  onClick={() =>
                    void handleTestSsh("__adhoc__", sshTestHost.trim(), sshTestPort.trim() || 22, sshTestUser.trim())
                  }
                >
                  {testingSsh === "__adhoc__" ? (
                    <Loader2 className="mr-1 size-3.5 animate-spin" />
                  ) : (
                    <Activity className="mr-1 size-3.5" />
                  )}
                  {isZh ? "测试连接" : "Test"}
                </Button>
              </div>
              {sshResults.__adhoc__ ? (
                <div
                  className={cn(
                    "rounded border px-2.5 py-1.5 font-mono text-[11px]",
                    sshResults.__adhoc__.ok
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                      : "border-destructive/40 bg-destructive/10 text-destructive"
                  )}
                >
                  {sshResults.__adhoc__.ok ? "✓ OK" : "✗ FAIL"}{" "}
                  {sshResults.__adhoc__.latencyMs ? `(${sshResults.__adhoc__.latencyMs}ms) ` : ""}
                  {sshResults.__adhoc__.output}
                </div>
              ) : null}

              {sshHosts.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border py-5 text-center text-muted-foreground">
                  {isZh ? "未在 ~/.ssh/config 中发现命名主机配置" : "No named Host entries found in ~/.ssh/config"}
                </p>
              ) : (
                <div className="space-y-2">
                  {sshHosts.map((h) => {
                    const res = sshResults[h.alias]
                    const cmd = `ssh ${h.user ? `${h.user}@` : ""}${h.hostName}${h.port !== 22 ? ` -p ${h.port}` : ""}`
                    return (
                      <div
                        key={h.alias}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 p-2.5"
                      >
                        <div className="min-w-0">
                          <p className="font-mono font-semibold">{h.alias}</p>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {h.user ? `${h.user}@` : ""}
                            {h.hostName}:{h.port}
                          </p>
                          {res ? (
                            <p
                              className={cn(
                                "mt-1 font-mono text-[10px]",
                                res.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                              )}
                            >
                              {res.ok ? `✓ ${res.latencyMs ?? 0}ms` : `✗ ${res.output}`}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={async () => {
                              if (await copyText(cmd)) {
                                toast.success(isZh ? `已复制：${cmd}` : `Copied: ${cmd}`)
                              }
                            }}
                          >
                            <Copy className="mr-1 size-3" />
                            {isZh ? "复制命令" : "Copy"}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={testingSsh === h.alias}
                            onClick={() => void handleTestSsh(h.alias, h.hostName, h.port, h.user)}
                          >
                            {testingSsh === h.alias ? (
                              <Loader2 className="mr-1 size-3 animate-spin" />
                            ) : (
                              <Activity className="mr-1 size-3" />
                            )}
                            {isZh ? "测速" : "Test"}
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        ) : null}

        {/* ═══════════════ TAB 3: LAN & CUSTOM SERVICE ENDPOINTS ═══════════════ */}
        {tab === "endpoints" ? (
          <div className="space-y-4 text-xs">
            <section className="rounded-xl border bg-card p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Server className="size-4 text-primary" />
                <h2 className="text-sm font-semibold">
                  {isZh ? "本机局域网地址与自定义服务端点探测" : "LAN Addresses & Service Endpoint Probes"}
                </h2>
              </div>

              {lanIps.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {lanIps.map((ip) => (
                    <button
                      key={`${ip.iface}-${ip.address}`}
                      type="button"
                      onClick={async () => {
                        if (await copyText(ip.address)) {
                          toast.success(isZh ? `已复制 IP：${ip.address}` : `Copied ${ip.address}`)
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 font-mono text-[11px] hover:border-primary/50"
                    >
                      <span className="text-muted-foreground">{ip.iface}</span>
                      <span>{ip.address}</span>
                      <Copy className="size-3 text-muted-foreground" />
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                <p className="font-medium">
                  {isZh ? "添加常用服务端点（Ollama / LM Studio / MCP HTTP / 局域网设备端口）" : "Add Custom Endpoint"}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {(["http", "tcp"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setEpType(t)}
                      className={cn(
                        "rounded border px-2 py-0.5 text-[11px] uppercase",
                        epType === t
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground"
                      )}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <div className="grid gap-2 sm:grid-cols-[140px_1fr_auto]">
                  <Input
                    value={epName}
                    onChange={(e) => setEpName(e.target.value)}
                    placeholder={isZh ? "名称（如 Ollama）" : "Name"}
                    className="h-8 text-xs"
                  />
                  {epType === "http" ? (
                    <Input
                      value={epUrl}
                      onChange={(e) => setEpUrl(e.target.value)}
                      placeholder="http://127.0.0.1:11434/api/tags"
                      className="h-8 font-mono text-xs"
                    />
                  ) : (
                    <div className="grid grid-cols-[1fr_90px] gap-1.5">
                      <Input
                        value={epHost}
                        onChange={(e) => setEpHost(e.target.value)}
                        placeholder="127.0.0.1"
                        className="h-8 font-mono text-xs"
                      />
                      <Input
                        value={epPort}
                        onChange={(e) => setEpPort(e.target.value)}
                        placeholder="端口"
                        inputMode="numeric"
                        className="h-8 font-mono text-xs"
                      />
                    </div>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    disabled={!epName.trim() || (epType === "http" ? !epUrl.trim() : !epHost.trim() || !epPort.trim())}
                    onClick={() => void handleAddEndpoint()}
                  >
                    <Plus className="mr-1 size-3.5" />
                    {isZh ? "添加" : "Add"}
                  </Button>
                </div>
              </div>

              {endpoints.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border py-5 text-center text-muted-foreground">
                  {isZh ? "暂无自定义探测端点" : "No custom endpoints saved yet"}
                </p>
              ) : (
                <div className="space-y-2">
                  {endpoints.map((ep) => {
                    const pr = probeResults[ep.id]
                    return (
                      <div
                        key={ep.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 p-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold">{ep.name}</span>
                            <Badge variant="outline" className="text-[10px] uppercase">
                              {ep.type}
                            </Badge>
                          </div>
                          <p className="truncate font-mono text-[11px] text-muted-foreground">
                            {ep.type === "http" ? ep.url : `${ep.host}:${ep.port}`}
                          </p>
                          {pr ? (
                            <p
                              className={cn(
                                "mt-0.5 font-mono text-[10px]",
                                pr.reachable ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                              )}
                            >
                              {pr.reachable
                                ? `✓ ${pr.status ? `HTTP ${pr.status} · ` : ""}${pr.latencyMs}ms`
                                : `✗ ${pr.error || "unreachable"}`}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={probingId === ep.id}
                            onClick={() => void handleProbeEndpoint(ep)}
                          >
                            {probingId === ep.id ? (
                              <Loader2 className="mr-1 size-3 animate-spin" />
                            ) : pr?.reachable ? (
                              <Check className="mr-1 size-3 text-emerald-600" />
                            ) : (
                              <Activity className="mr-1 size-3" />
                            )}
                            {isZh ? "探测" : "Probe"}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="text-destructive hover:bg-destructive/10"
                            onClick={() => void handleDeleteEndpoint(ep.id)}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        ) : null}
      </div>
    </ScrollArea>
  )
}
