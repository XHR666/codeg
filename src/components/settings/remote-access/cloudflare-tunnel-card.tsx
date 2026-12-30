"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react"
import { useLocale } from "next-intl"
import { QRCodeSVG } from "qrcode.react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"

interface CloudflareStatusResponse {
  ok: boolean
  component: {
    installed: boolean
    managed: boolean
    binaryPath: string | null
    pinnedVersion: string
    archKey: string
    supported: boolean
    download: {
      status: "downloading" | "completed" | "failed"
      receivedBytes: number
      totalBytes: number
      error: string | null
    } | null
  }
  config: {
    enabled: boolean
    mode: "named" | "quick"
    hostname: string
    targetPort: number
    protocol: "http2" | "auto" | "quic"
    hasToken: boolean
  }
  runtime: {
    state: "off" | "starting" | "connecting" | "ready" | "error"
    pid: number | null
    origin: string | null
    error: string | null
    logs: string[]
  }
  pqSecurity?: {
    tlsMinVersion: string
    keyExchange: string
    certAuth: string
    strictTunnelFailClosed: boolean
  }
}

export function CloudflareTunnelCard({
  defaultPort = 3088,
  activeToken = null,
}: {
  defaultPort?: number
  activeToken?: string | null
}) {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")

  const [data, setData] = useState<CloudflareStatusResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showLogs, setShowLogs] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Editable Named/Quick Tunnel form state
  const [mode, setMode] = useState<"named" | "quick">("named")
  const [hostname, setHostname] = useState("")
  const [targetPort, setTargetPort] = useState(String(defaultPort))
  const [protocol, setProtocol] = useState<"http2" | "auto" | "quic">("http2")
  const [tokenInput, setTokenInput] = useState("")
  const [, setFormInitialized] = useState(false)

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/custom/cloudflare/status", {
        cache: "no-store",
      })
      if (res.status === 403 || !res.ok) {
        setUnavailable(true)
        setLoading(false)
        return
      }
      const json = (await res.json()) as CloudflareStatusResponse
      if (!json?.ok) {
        setUnavailable(true)
        setLoading(false)
        return
      }
      setData(json)
      setUnavailable(false)
      setFormInitialized((prev) => {
        if (!prev) {
          setMode(json.config.mode)
          setHostname(json.config.hostname || "")
          setTargetPort(String(json.config.targetPort || defaultPort))
          setProtocol(json.config.protocol || "http2")
        }
        return true
      })
    } catch {
      setUnavailable(true)
    } finally {
      setLoading(false)
    }
  }, [defaultPort])

  useEffect(() => {
    void fetchStatus()
  }, [fetchStatus])

  const shouldPoll = Boolean(
    data &&
      (data.component.download?.status === "downloading" ||
        data.runtime.state === "starting" ||
        data.runtime.state === "connecting")
  )

  useEffect(() => {
    if (!shouldPoll) return
    const timer = setInterval(() => void fetchStatus(), 1500)
    return () => clearInterval(timer)
  }, [shouldPoll, fetchStatus])

  const copyText = (key: string, text: string, msg: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key)
      toast.success(msg)
      setTimeout(() => setCopiedKey(null), 1800)
    })
  }

  const handleInstallComponent = async () => {
    setBusy(true)
    try {
      const res = await fetch("/api/custom/cloudflare/component/install", {
        method: "POST",
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.ok) throw new Error(j?.error || `HTTP ${res.status}`)
      toast.success(
        isZh
          ? "已启动官方 cloudflared 组件下载与 SHA-256 校验（后台进行）"
          : "Started official cloudflared download with SHA-256 verification"
      )
      void fetchStatus()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveAndConnect = async (connect: boolean) => {
    setBusy(true)
    try {
      const res = await fetch("/api/custom/cloudflare/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          hostname: hostname.trim(),
          targetPort: Number(targetPort) || defaultPort,
          protocol,
          token: tokenInput.trim(),
          connect,
        }),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.ok) throw new Error(j?.error || `HTTP ${res.status}`)
      setTokenInput("")
      setData(j)
      toast.success(
        connect
          ? isZh
            ? "配置已保存，正在连接 Cloudflare 边缘节点…"
            : "Saved and connecting Cloudflare tunnel…"
          : isZh
            ? "Cloudflare 隧道配置已保存"
            : "Cloudflare tunnel settings saved"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleToggle = async (enabled: boolean) => {
    setBusy(true)
    try {
      const res = await fetch("/api/custom/cloudflare/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.ok) throw new Error(j?.error || `HTTP ${res.status}`)
      setData(j)
      toast.success(
        enabled
          ? isZh
            ? "正在启动 Cloudflare 隧道…"
            : "Starting Cloudflare tunnel…"
          : isZh
            ? "Cloudflare 隧道已断开"
            : "Cloudflare tunnel stopped"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleClearToken = async () => {
    setBusy(true)
    try {
      const res = await fetch("/api/custom/cloudflare/token", {
        method: "DELETE",
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.ok) throw new Error(j?.error || `HTTP ${res.status}`)
      setTokenInput("")
      setMode("quick")
      setData(j)
      toast.success(
        isZh
          ? "已清除保存的隧道令牌并停止连接"
          : "Cleared saved tunnel token and stopped tunnel"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const publicOrigin = data?.runtime.origin ?? null
  const publicDirectUrl = useMemo(() => {
    if (!publicOrigin) return null
    if (!activeToken) return publicOrigin
    return `${publicOrigin}/?token=${encodeURIComponent(activeToken)}`
  }, [publicOrigin, activeToken])

  if (unavailable || (loading && !data)) return null
  if (!data) return null

  const dl = data.component.download
  const dlPct =
    dl && dl.totalBytes > 0
      ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100))
      : 0

  const stateBadge =
    data.runtime.state === "ready"
      ? {
          text: isZh ? "公网已连通" : "Connected",
          cls: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
        }
      : data.runtime.state === "connecting" || data.runtime.state === "starting"
        ? {
            text: isZh ? "正在握手…" : "Connecting…",
            cls: "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
          }
        : data.runtime.state === "error"
          ? {
              text: isZh ? "连接异常" : "Error",
              cls: "bg-destructive/15 text-destructive border-destructive/30",
            }
          : {
              text: isZh ? "未启动" : "Stopped",
              cls: "bg-muted text-muted-foreground border-border",
            }

  return (
    <section className="space-y-4 rounded-xl border bg-card p-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className={cn(
              "grid size-9 shrink-0 place-items-center rounded-lg",
              data.runtime.state === "ready"
                ? "bg-orange-500/15 text-orange-600 dark:text-orange-400"
                : "bg-muted text-muted-foreground"
            )}
          >
            <Cloud className="size-4.5" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">
                {isZh
                  ? "Cloudflare 公网隧道（自有域名 / 快速隧道）"
                  : "Cloudflare Tunnel (Named Domain / Quick)"}
              </h2>
              <Badge variant="outline" className={cn("text-[10px]", stateBadge.cls)}>
                {stateBadge.text}
              </Badge>
              <Badge variant="outline" className="font-mono text-[10px] border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                {data.pqSecurity
                  ? `${data.pqSecurity.tlsMinVersion} · ${data.pqSecurity.keyExchange} + ${data.pqSecurity.certAuth}`
                  : "TLSv1.3 · X25519MLKEM768 + ML-DSA-44"}
              </Badge>
              <Badge variant="secondary" className="text-[10px]">
                {isZh ? "未授权极简 403 零暴露" : "Fail-Closed Bare 403"}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {isZh
                ? "通过 Cloudflare 官方 cloudflared 建立出站加密隧道，无需开放公网端口；直接访问未带有效令牌的域名/IP 仅返回极简 403 授权失败文本，不暴露登录表单、前端资源或服务指纹。"
                : "Outbound post-quantum encrypted tunnel via official cloudflared with zero open ports. Unauthenticated requests fail closed with bare plain-text 403."}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Switch
            className="border-border/80"
            checked={data.config.enabled}
            disabled={busy || !data.component.installed}
            onCheckedChange={(v) => void handleToggle(v)}
          />
        </div>
      </div>

      {/* Component installer bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <ShieldCheck
            className={cn(
              "size-4 shrink-0",
              data.component.installed
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-amber-500"
            )}
          />
          <span className="font-medium">
            {data.component.installed
              ? isZh
                ? `cloudflared 官方组件已就绪 (v${data.component.pinnedVersion})`
                : `cloudflared ready (v${data.component.pinnedVersion})`
              : isZh
                ? `尚未安装 cloudflared 组件 (${data.component.archKey})`
                : `cloudflared component not installed (${data.component.archKey})`}
          </span>
          {dl?.status === "downloading" ? (
            <Badge variant="secondary" className="font-mono text-[10px]">
              <Loader2 className="mr-1 size-3 animate-spin" />
              {dlPct}%
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {!data.component.installed ? (
            <Button
              type="button"
              size="xs"
              disabled={busy || dl?.status === "downloading"}
              onClick={() => void handleInstallComponent()}
            >
              <Download className="mr-1 size-3" />
              {isZh ? "一键下载官方组件 (SHA-256)" : "Download cloudflared"}
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void fetchStatus()}
            >
              <RefreshCw className="mr-1 size-3" />
              {isZh ? "刷新状态" : "Refresh"}
            </Button>
          )}
        </div>
      </div>

      {dl?.status === "failed" && dl.error ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {dl.error}
        </p>
      ) : null}

      {/* Mode Switcher: Named Tunnel vs Quick Tunnel */}
      <div className="grid gap-2 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => setMode("named")}
          className={cn(
            "rounded-lg border p-2.5 text-left text-xs transition-colors",
            mode === "named"
              ? "border-primary bg-primary/8 ring-1 ring-primary/30"
              : "border-border bg-background/60 hover:bg-muted/40"
          )}
        >
          <div className="flex items-center justify-between font-semibold">
            <span>{isZh ? "命名隧道（自有固定域名 · 推荐）" : "Named Tunnel (Custom Domain)"}</span>
            {mode === "named" ? <Check className="size-3.5 text-primary" /> : null}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {isZh
              ? "重启地址不变、完整支持 WebSocket/SSE，令牌仅存环境变量，永不出现在命令行"
              : "Stable custom domain, full WebSocket/SSE support, token passed via env only"}
          </p>
        </button>

        <button
          type="button"
          onClick={() => setMode("quick")}
          className={cn(
            "rounded-lg border p-2.5 text-left text-xs transition-colors",
            mode === "quick"
              ? "border-primary bg-primary/8 ring-1 ring-primary/30"
              : "border-border bg-background/60 hover:bg-muted/40"
          )}
        >
          <div className="flex items-center justify-between font-semibold">
            <span>{isZh ? "快速隧道（临时 trycloudflare.com）" : "Quick Tunnel (Ephemeral)"}</span>
            {mode === "quick" ? <Check className="size-3.5 text-primary" /> : null}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {isZh
              ? "无需 Cloudflare 账号，每次启动随机分配临时 HTTPS 地址，适合临时测试"
              : "No account needed; random HTTPS URL on each start (testing only)"}
          </p>
        </button>
      </div>

      {/* Config Form */}
      <div className="space-y-3 rounded-lg border border-border bg-muted/15 p-3 text-xs">
        {mode === "named" ? (
          <>
            <div className="rounded-md border border-border/70 bg-background/70 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
              {isZh ? (
                <>
                  <strong className="text-foreground">Cloudflare 控制台配置（一次即可）：</strong>
                  进入 <code>Networking → Tunnels</code> 创建隧道并复制 <strong>Tunnel Token</strong>；在{" "}
                  <code>Routes → Published application</code> 绑定自有域名，Service 选{" "}
                  <code>HTTP</code> → <code>127.0.0.1:{targetPort || defaultPort}</code>。
                </>
              ) : (
                <>
                  Create a tunnel in <code>Cloudflare Dashboard → Networking → Tunnels</code>, copy
                  the Tunnel Token, and add a Published Application route pointing to{" "}
                  <code>HTTP → 127.0.0.1:{targetPort || defaultPort}</code>.
                </>
              )}
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-muted-foreground">
                  {isZh ? "公网域名（Hostname）" : "Public Hostname"}
                </label>
                <Input
                  value={hostname}
                  onChange={(e) => setHostname(e.target.value)}
                  placeholder="codeg.example.com"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-muted-foreground">
                  {isZh ? "本机转发端口（与 Cloudflare Service 一致）" : "Local Forward Port"}
                </label>
                <Input
                  value={targetPort}
                  onChange={(e) => setTargetPort(e.target.value)}
                  placeholder={String(defaultPort)}
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-medium text-muted-foreground">
                  {isZh
                    ? "连接器令牌（Tunnel Token · 仅写入不回显）"
                    : "Connector Token (write-only)"}
                </label>
                {data.config.hasToken ? (
                  <Badge variant="secondary" className="text-[10px]">
                    {isZh ? "已安全保存（留空保留原令牌）" : "Saved (leave blank to keep)"}
                  </Badge>
                ) : null}
              </div>
              <Input
                type="password"
                autoComplete="off"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder={
                  data.config.hasToken
                    ? isZh
                      ? "已保存令牌，留空不修改；粘贴新令牌可覆盖"
                      : "Token saved; leave blank to keep existing"
                    : "eyJhIjoi..."
                }
                className="h-8 font-mono text-xs"
              />
            </div>
          </>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">
              {isZh ? "隧道协议：" : "Protocol:"}
            </span>
            {(
              [
                ["http2", isZh ? "HTTP/2 (推荐)" : "HTTP/2"],
                ["auto", isZh ? "自动" : "Auto"],
                ["quic", "QUIC"],
              ] as const
            ).map(([p, lbl]) => (
              <button
                key={p}
                type="button"
                onClick={() => setProtocol(p)}
                className={cn(
                  "rounded border px-2 py-0.5 text-[11px]",
                  protocol === p
                    ? "border-primary bg-primary/15 font-medium text-primary"
                    : "border-border bg-background text-muted-foreground"
                )}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {data.config.hasToken ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void handleClearToken()}
                className="text-destructive"
              >
                <Trash2 className="mr-1 size-3" />
                {isZh ? "移除令牌" : "Remove Token"}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              disabled={busy || !data.component.installed}
              onClick={() => void handleSaveAndConnect(true)}
            >
              {busy ? <Loader2 className="mr-1 size-3 animate-spin" /> : null}
              {isZh ? "保存并连接" : "Save & Connect"}
            </Button>
          </div>
        </div>
      </div>

      {/* Live Public URL + QR */}
      {publicOrigin ? (
        <div className="space-y-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="font-medium text-foreground">
                {activeToken
                  ? isZh
                    ? "公网 HTTPS 直达链接（已附带刚生成的访问令牌）"
                    : "Public HTTPS Direct Link (with newly issued token)"
                  : isZh
                    ? "公网 HTTPS 访问地址（在上方生成令牌后可一键带入免密直达）"
                    : "Public HTTPS URL (create a token above for 1-click link)"}
              </p>
              <p className="truncate font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                {publicDirectUrl}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="secondary"
                onClick={() =>
                  copyText(
                    "cf-url",
                    publicDirectUrl || publicOrigin,
                    isZh ? "已复制 Cloudflare 公网链接" : "Copied public URL"
                  )
                }
              >
                {copiedKey === "cf-url" ? (
                  <Check className="mr-1 size-3" />
                ) : (
                  <Copy className="mr-1 size-3" />
                )}
                {isZh ? "复制链接" : "Copy"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowQr((v) => !v)}
              >
                <QrCode className="mr-1 size-3" />
                QR
              </Button>
              <a
                href={publicDirectUrl || publicOrigin}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] hover:bg-muted"
              >
                <ExternalLink className="size-3" />
              </a>
            </div>
          </div>

          {showQr && publicDirectUrl ? (
            <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-white p-3">
              <QRCodeSVG value={publicDirectUrl} size={160} level="M" />
              <span className="text-[11px] text-zinc-600">
                {isZh ? "手机扫码通过 Cloudflare 公网安全访问" : "Scan on mobile"}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {data.runtime.error ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {data.runtime.error}
        </p>
      ) : null}

      {/* Expandable diagnostic logs */}
      {data.runtime.logs.length > 0 ? (
        <div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setShowLogs((v) => !v)}
          >
            <Terminal className="mr-1.5 size-3" />
            {showLogs
              ? isZh
                ? "收起 cloudflared 日志"
                : "Hide Logs"
              : isZh
                ? `查看 cloudflared 连接日志 (${data.runtime.logs.length})`
                : `View Logs (${data.runtime.logs.length})`}
          </Button>
          {showLogs ? (
            <pre className="mt-1.5 max-h-40 overflow-auto rounded-lg border border-border bg-muted/60 p-2.5 font-mono text-[10px] leading-relaxed">
              {data.runtime.logs.join("\n")}
            </pre>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
