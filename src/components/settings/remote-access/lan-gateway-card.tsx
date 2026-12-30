"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
} from "lucide-react"
import { useLocale } from "next-intl"
import { QRCodeSVG } from "qrcode.react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { CloudflareTunnelCard } from "./cloudflare-tunnel-card"

interface GatewayTokenView {
  id: string
  label: string
  prefix: string
  createdAt: string
  expiresAt?: string
  lastUsedAt?: string
  lastUsedIp?: string
  revoked: boolean
  expired: boolean
  active: boolean
}

interface GatewayStatus {
  ok: boolean
  lanEnabled: boolean
  bindAddr: string
  port: number
  lanIps: string[]
  tokens: GatewayTokenView[]
  activeWs: number
  rateLimitBlocked: number
  pluginsUp: boolean
  coreUp: boolean
  tlsEnabled?: boolean
  tlsActive?: boolean
  tlsPort?: number
  tlsBindAddr?: string
  tlsMinVersion?: string
  tlsPqMode?: string
  strictTunnelFailClosed?: boolean
  wsOriginGuard?: boolean
}

interface CreatedTokenReveal {
  token: string
  item: GatewayTokenView
  directUrls: string[]
}

const TTL_OPTIONS = [
  { value: "3600", zh: "1 小时", en: "1 hour" },
  { value: "86400", zh: "24 小时", en: "24 hours" },
  { value: "604800", zh: "7 天（推荐）", en: "7 days (Recommended)" },
  { value: "2592000", zh: "30 天", en: "30 days" },
  { value: "0", zh: "永久有效", en: "Never expires" },
]

function formatShortDate(iso?: string, locale = "zh"): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function LanGatewaySection({
  onGatewayAvailabilityChange,
}: {
  onGatewayAvailabilityChange?: (available: boolean) => void
} = {}) {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")

  const [status, setStatus] = useState<GatewayStatus | null>(null)
  const [forbidden, setForbidden] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [loading, setLoading] = useState(true)
  const [togglingLan, setTogglingLan] = useState(false)
  const [togglingTls, setTogglingTls] = useState(false)

  // Selected LAN IP for QR & direct URL
  const [selectedIp, setSelectedIp] = useState<string>("")

  // Create token form
  const [label, setLabel] = useState("")
  const [ttl, setTtl] = useState("604800")
  const [customToken, setCustomToken] = useState("")
  const [showCustomToken, setShowCustomToken] = useState(false)
  const [creating, setCreating] = useState(false)
  const [reveal, setReveal] = useState<CreatedTokenReveal | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokingAll, setRevokingAll] = useState(false)

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/gateway/status", { cache: "no-store" })
      if (res.status === 403) {
        setForbidden(true)
        setUnavailable(false)
        setLoading(false)
        onGatewayAvailabilityChange?.(true)
        return
      }
      if (!res.ok) {
        setUnavailable(true)
        setLoading(false)
        onGatewayAvailabilityChange?.(false)
        return
      }
      const data = (await res.json()) as GatewayStatus
      if (data && data.ok) {
        setStatus(data)
        setForbidden(false)
        setUnavailable(false)
        onGatewayAvailabilityChange?.(true)
        if (data.lanIps?.length > 0) {
          setSelectedIp((prev) =>
            prev && data.lanIps.includes(prev) ? prev : data.lanIps[0]
          )
        }
      } else {
        setUnavailable(true)
        onGatewayAvailabilityChange?.(false)
      }
    } catch {
      setUnavailable(true)
      onGatewayAvailabilityChange?.(false)
    } finally {
      setLoading(false)
    }
  }, [onGatewayAvailabilityChange])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  const copyText = (key: string, text: string, successMsg: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key)
      toast.success(successMsg)
      setTimeout(() => setCopiedKey(null), 1800)
    })
  }

  const handleToggleLan = async (next: boolean) => {
    if (!status || togglingLan) return
    setTogglingLan(true)
    try {
      const res = await fetch("/api/gateway/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lanEnabled: next }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      toast.success(
        next
          ? isZh
            ? "已对局域网开放（监听 0.0.0.0），请使用下方直达链接或二维码访问"
            : "LAN access enabled (0.0.0.0). Use a token link or QR below."
          : isZh
            ? "已关闭局域网开放（仅限本机 127.0.0.1 访问）"
            : "LAN access disabled (loopback 127.0.0.1 only)"
      )
      // Wait briefly for Go Gateway's async listener rebind
      setTimeout(() => void loadStatus(), 350)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingLan(false)
    }
  }

  const handleToggleTls = async (next: boolean) => {
    if (!status || togglingTls) return
    setTogglingTls(true)
    try {
      const res = await fetch("/api/gateway/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tlsEnabled: next }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      const tp = data.tlsPort ?? status.tlsPort ?? port + 355
      toast.success(
        next
          ? isZh
            ? `已开启局域网 PQ-HTTPS 加密端口 :${tp}（TLS 1.3 · ML-KEM-768+X25519），原 :${port} 保持兼容`
            : `Enabled LAN PQ-HTTPS on :${tp} (TLS 1.3 · X25519MLKEM768+X25519)`
          : isZh
            ? "已关闭局域网独立 PQ-HTTPS 端口"
            : "Disabled dedicated LAN PQ-HTTPS listener"
      )
      setTimeout(() => void loadStatus(), 350)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingTls(false)
    }
  }

  const handleCreateToken = async () => {
    if (creating) return
    setCreating(true)
    try {
      const res = await fetch("/api/gateway/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: label.trim() || (isZh ? "移动设备" : "Mobile Device"),
          ttlSeconds: Number(ttl) || 0,
          customToken: showCustomToken ? customToken.trim() : "",
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setReveal({
        token: data.token,
        item: data.item,
        directUrls: Array.isArray(data.directUrls) ? data.directUrls : [],
      })
      setLabel("")
      setCustomToken("")
      await loadStatus()
      toast.success(
        isZh ? "访问令牌已生成（仅完整显示这一次）" : "Access token created"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const handleRevokeToken = async (id: string) => {
    setRevokingId(id)
    try {
      const res = await fetch(
        `/api/gateway/tokens/${encodeURIComponent(id)}`,
        { method: "DELETE" }
      )
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      if (reveal?.item.id === id) setReveal(null)
      await loadStatus()
      toast.success(
        isZh
          ? `令牌已吊销${data.kickedWs > 0 ? `并立即断开 ${data.kickedWs} 个连接` : ""}`
          : "Token revoked"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRevokingId(null)
    }
  }

  const handleRevokeAll = async () => {
    setRevokingAll(true)
    try {
      const res = await fetch("/api/gateway/tokens/revoke-all", {
        method: "POST",
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setReveal(null)
      await loadStatus()
      toast.success(
        isZh
          ? `已吊销全部子令牌${data.kickedWs > 0 ? `并断开 ${data.kickedWs} 个活跃连接` : ""}`
          : "All sub-tokens revoked"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRevokingAll(false)
    }
  }

  const activeHost = selectedIp || status?.lanIps?.[0] || "127.0.0.1"
  const port = status?.port ?? 3088
  const tlsActive = Boolean(status?.tlsActive)
  const tlsPort = status?.tlsPort ?? port + 355
  const lanScheme = tlsActive ? "https" : "http"
  const lanEffectivePort = tlsActive ? tlsPort : port
  const baseLanUrl = `${lanScheme}://${activeHost}:${lanEffectivePort}`
  const revealDirectUrl = useMemo(() => {
    if (!reveal) return ""
    return `${lanScheme}://${activeHost}:${lanEffectivePort}/?token=${encodeURIComponent(reveal.token)}`
  }, [activeHost, lanEffectivePort, lanScheme, reveal])

  if (unavailable && !loading) {
    // Gracefully absent in desktop-only Tauri mode or unit tests without gateway
    return null
  }

  if (forbidden) {
    return (
      <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-xs">
        <div className="flex items-start gap-2.5">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="space-y-1">
            <h2 className="font-semibold text-foreground">
              {isZh ? "局域网安全网关（只读视图）" : "LAN Security Gateway (Read-Only)"}
            </h2>
            <p className="leading-relaxed text-muted-foreground">
              {isZh
                ? "出于安全隔离策略，局域网开关、生成/吊销访问令牌仅允许在主机本机（127.0.0.1）或使用主令牌进行管理。"
                : "For security isolation, LAN bind settings and token management can only be modified from the host machine (127.0.0.1) or with the master token."}
            </p>
          </div>
        </div>
      </section>
    )
  }

  if (loading || !status) {
    return (
      <section className="flex items-center gap-2 rounded-xl border bg-card p-4 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        {isZh ? "正在读取本机 Go 安全网关状态…" : "Loading LAN gateway status…"}
      </section>
    )
  }

  const activeTokenCount = status.tokens.filter((t) => t.active).length

  return (
    <div className="space-y-4">
      {/* Card 1: LAN Gateway Switch & Connection Address */}
      <section className="rounded-xl border bg-card p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span
              className={cn(
                "grid size-9 shrink-0 place-items-center rounded-lg",
                status.lanEnabled
                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                  : "bg-muted text-muted-foreground"
              )}
            >
              <Wifi className="size-4.5" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold">
                  {isZh ? "局域网直连网关" : "LAN Direct Gateway"}
                </h2>
                <Badge
                  variant={status.lanEnabled ? "default" : "secondary"}
                  className="text-[10px]"
                >
                  {status.lanEnabled
                    ? isZh
                      ? "已对局域网开放"
                      : "LAN Open"
                    : isZh
                      ? "仅本机访问"
                      : "Localhost Only"}
                </Badge>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {isZh
                  ? "开启后同一 Wi-Fi 下的手机、平板或电脑可通过带令牌的链接或二维码免配直接访问，验证后自动转为 HttpOnly Cookie 并清除地址栏令牌。"
                  : "Allow phones, tablets, or computers on the same Wi-Fi to connect via expiring token links or QR codes with automatic 302 cookie exchange."}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <span className="text-xs font-medium text-foreground">
              {isZh ? "对局域网开放" : "Expose to LAN"}
            </span>
            <Switch
              checked={status.lanEnabled}
              disabled={togglingLan}
              onCheckedChange={(v) => void handleToggleLan(v)}
              aria-label={isZh ? "对局域网开放" : "Expose to LAN"}
            />
          </div>
        </div>

        {/* Gateway Runtime Telemetry & IP Picker */}
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
            <div className="text-[11px] text-muted-foreground">
              {isZh ? "当前监听地址" : "Listen Address"}
            </div>
            <div className="mt-0.5 font-mono font-medium text-foreground">
              {status.bindAddr || `127.0.0.1:${port}`}
            </div>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
            <div className="text-[11px] text-muted-foreground">
              {isZh ? "有效访问令牌" : "Active Tokens"}
            </div>
            <div className="mt-0.5 font-medium text-foreground">
              {activeTokenCount} {isZh ? "个" : "active"} · {status.activeWs}{" "}
              {isZh ? "路实时连接" : "live WS"}
            </div>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
            <div className="text-[11px] text-muted-foreground">
              {isZh ? "防爆破拦截" : "Brute-Force Shield"}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="size-3.5" />
              <span>
                {isZh
                  ? `已启用（已拦截 ${status.rateLimitBlocked} 次）`
                  : `Active (${status.rateLimitBlocked} blocked)`}
              </span>
            </div>
          </div>
        </div>

        {/* Post-Quantum TLS 1.3 Dedicated LAN HTTPS Toggle & Security Status */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-xs">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <ShieldCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span className="font-medium text-foreground">
                {isZh ? "局域网抗量子 HTTPS（独立加密端口）" : "LAN Post-Quantum HTTPS (Dedicated Port)"}
              </span>
              <Badge variant="outline" className="font-mono text-[10px]">
                {status.tlsMinVersion || "TLSv1.3"} · {status.tlsPqMode || "X25519MLKEM768+X25519"}
              </Badge>
              {status.wsOriginGuard ? (
                <Badge variant="secondary" className="text-[10px]">
                  {isZh ? "WS 同源校验" : "WS Origin Guard"}
                </Badge>
              ) : null}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {tlsActive
                ? isZh
                  ? `已监听 ${status.tlsBindAddr || `:${tlsPort}`}，下方直达链接与二维码已自动切为 https://（自签证书首次访问需在浏览器确认；也可通过 CODEG_TLS_CERT / CODEG_TLS_KEY 指定自有证书），原 :${port} 保持兼容本机与 Cloudflare 隧道。`
                  : `Listening on ${status.tlsBindAddr || `:${tlsPort}`}. Direct links now use https:// while :${port} stays available for loopback & Cloudflare Tunnel.`
                : isZh
                  ? `开启后将在 :${tlsPort} 启动 Go 1.24 原生 ML-KEM-768 + X25519 加密端口，不影响 :${port} 回环及 Cloudflare 隧道。`
                  : `Enables a dedicated Go 1.24 X25519MLKEM768+X25519 TLS 1.3 port on :${tlsPort} without disrupting :${port}.`}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[11px] text-muted-foreground">
              {tlsActive ? `:${tlsPort}` : isZh ? "未启用" : "Off"}
            </span>
            <Switch
              checked={Boolean(status.tlsEnabled)}
              disabled={togglingTls}
              onCheckedChange={(v) => void handleToggleTls(v)}
              aria-label={isZh ? "局域网抗量子 HTTPS" : "LAN Post-Quantum HTTPS"}
            />
          </div>
        </div>

        {/* LAN IPs selector + quick copy */}
        {status.lanIps.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <Smartphone className="size-3.5 text-primary" />
                <span className="font-medium">
                  {isZh ? "局域网访问地址：" : "LAN Address:"}
                </span>
                {status.lanIps.map((ip) => (
                  <button
                    key={ip}
                    type="button"
                    onClick={() => setSelectedIp(ip)}
                    className={cn(
                      "rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors",
                      activeHost === ip
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {ip}
                  </button>
                ))}
              </div>
              <code className="block truncate font-mono text-xs text-muted-foreground">
                {baseLanUrl}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  copyText(
                    "base-url",
                    baseLanUrl,
                    isZh ? "已复制局域网地址" : "Copied LAN URL"
                  )
                }
              >
                {copiedKey === "base-url" ? (
                  <Check className="mr-1 size-3 text-emerald-500" />
                ) : (
                  <Copy className="mr-1 size-3" />
                )}
                {isZh ? "复制地址" : "Copy URL"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void loadStatus()}
                title={isZh ? "刷新网关状态" : "Refresh"}
              >
                <RefreshCw className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      {/* Card 2: Access Token Generator & Management */}
      <section className="rounded-xl border bg-card p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-primary" />
            <div>
              <h2 className="text-sm font-semibold">
                {isZh ? "访问令牌与过期管理" : "Access Tokens & Expiration"}
              </h2>
              <p className="text-xs text-muted-foreground">
                {isZh
                  ? "每个设备可独立生成带过期时间的令牌，仅保存 SHA-256 哈希，吊销后立即断开 WebSocket 会话。"
                  : "Issue per-device expiring tokens stored as SHA-256 hashes only; revoking immediately kicks active WebSockets."}
              </p>
            </div>
          </div>
          {activeTokenCount > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={revokingAll}
              onClick={() => void handleRevokeAll()}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {revokingAll ? (
                <Loader2 className="mr-1 size-3 animate-spin" />
              ) : (
                <Trash2 className="mr-1 size-3" />
              )}
              {isZh ? "一键全部吊销" : "Revoke All"}
            </Button>
          ) : null}
        </div>

        {/* Create Form (Responsive for phone & desktop) */}
        <div className="grid gap-2 sm:grid-cols-[1fr_10rem_auto]">
          <Input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={
              isZh ? "设备备注（如：安卓手机 / iPad）" : "Device label (e.g., Android Phone)"
            }
            className="h-9 text-xs"
          />
          <Select value={ttl} onValueChange={setTtl}>
            <SelectTrigger className="h-9 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TTL_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {isZh ? opt.zh : opt.en}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="sm"
            disabled={creating}
            onClick={() => void handleCreateToken()}
            className="h-9"
          >
            {creating ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Plus className="mr-1.5 size-3.5" />
            )}
            {isZh ? "生成链接与令牌" : "Generate Token"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setShowCustomToken((v) => !v)}
            className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {showCustomToken
              ? isZh
                ? "改用系统随机高强度令牌"
                : "Use random high-entropy token instead"
              : isZh
                ? "高级：手动指定自定义令牌…"
                : "Advanced: set a custom token…"}
          </button>
          {showCustomToken ? (
            <Input
              value={customToken}
              onChange={(e) => setCustomToken(e.target.value)}
              placeholder={
                isZh ? "输入 8–128 位自定义令牌" : "8–128 character custom token"
              }
              className="h-8 max-w-xs font-mono text-xs"
            />
          ) : null}
        </div>

        {/* One-time Token Reveal + Mobile QR Code */}
        {reveal ? (
          <div className="rounded-xl border border-primary/40 bg-primary/5 p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                <QrCode className="size-4" />
                <span>
                  {isZh
                    ? `「${reveal.item.label}」直达链接已就绪（关闭后不再显示明文）`
                    : `Direct link for "${reveal.item.label}" (shown once)`}
                </span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setReveal(null)}
              >
                {isZh ? "我已保存" : "Done"}
              </Button>
            </div>

            <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
              <div className="shrink-0 rounded-xl border bg-white p-2.5 shadow-xs">
                <QRCodeSVG
                  value={revealDirectUrl}
                  size={140}
                  level="M"
                  role="img"
                  aria-label="LAN access QR code"
                />
              </div>
              <div className="min-w-0 flex-1 space-y-2.5 w-full">
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {isZh
                      ? "带令牌直达链接（手机扫码或粘贴打开，自动转 Cookie 并隐藏令牌）"
                      : "One-tap direct URL (auto-strips ?token= via 302 cookie redirect)"}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <code className="min-w-0 flex-1 truncate rounded-md border bg-background px-2.5 py-1.5 font-mono text-[11px]">
                      {revealDirectUrl}
                    </code>
                    <Button
                      type="button"
                      size="xs"
                      onClick={() =>
                        copyText(
                          "direct-url",
                          revealDirectUrl,
                          isZh ? "已复制带令牌直达链接" : "Copied direct URL"
                        )
                      }
                    >
                      {copiedKey === "direct-url" ? (
                        <Check className="mr-1 size-3" />
                      ) : (
                        <Copy className="mr-1 size-3" />
                      )}
                      {isZh ? "复制链接" : "Copy Link"}
                    </Button>
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {isZh ? "纯访问令牌" : "Raw Token"}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <code className="min-w-0 flex-1 truncate rounded-md border bg-background px-2.5 py-1.5 font-mono text-[11px]">
                      {reveal.token}
                    </code>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        copyText(
                          "raw-tok",
                          reveal.token,
                          isZh ? "已复制访问令牌" : "Copied raw token"
                        )
                      }
                    >
                      {copiedKey === "raw-tok" ? (
                        <Check className="mr-1 size-3 text-emerald-500" />
                      ) : (
                        <Copy className="mr-1 size-3" />
                      )}
                      {isZh ? "复制令牌" : "Copy"}
                    </Button>
                  </div>
                </div>

                {!status.lanEnabled ? (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400">
                    {isZh
                      ? "提示：当前「对局域网开放」尚未打开，如需手机访问请打开上方开关。"
                      : "Note: 'Expose to LAN' is currently OFF. Turn it on above before scanning from another device."}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {/* Existing Tokens List */}
        {status.tokens.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border/80 px-4 py-6 text-center text-xs text-muted-foreground">
            {isZh
              ? "暂未创建任何局域网访问令牌。点击上方「生成链接与令牌」即可创建。"
              : "No access tokens issued yet. Click Generate Token above to create one."}
          </div>
        ) : (
          <div className="divide-y divide-border/60 rounded-xl border border-border/70">
            {status.tokens.map((tok) => (
              <div
                key={tok.id}
                className="flex flex-col gap-2 px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">
                      {tok.label}
                    </span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {tok.prefix}
                    </code>
                    {tok.active ? (
                      <Badge
                        variant="secondary"
                        className="bg-emerald-500/15 text-[10px] text-emerald-700 dark:text-emerald-400"
                      >
                        {isZh ? "生效中" : "Active"}
                      </Badge>
                    ) : tok.revoked ? (
                      <Badge
                        variant="secondary"
                        className="text-[10px] text-muted-foreground"
                      >
                        {isZh ? "已吊销" : "Revoked"}
                      </Badge>
                    ) : (
                      <Badge
                        variant="secondary"
                        className="bg-amber-500/15 text-[10px] text-amber-700 dark:text-amber-400"
                      >
                        {isZh ? "已过期" : "Expired"}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span>
                      {tok.expiresAt
                        ? `${isZh ? "到期：" : "Expires: "}${formatShortDate(tok.expiresAt, locale)}`
                        : isZh
                          ? "永久有效"
                          : "No expiry"}
                    </span>
                    {tok.lastUsedAt ? (
                      <span>
                        {isZh ? "最近访问：" : "Last used: "}
                        {formatShortDate(tok.lastUsedAt, locale)}
                        {tok.lastUsedIp ? ` (${tok.lastUsedIp})` : ""}
                      </span>
                    ) : (
                      <span>{isZh ? "尚未使用" : "Unused"}</span>
                    )}
                  </div>
                </div>

                {tok.active ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={revokingId === tok.id}
                    onClick={() => void handleRevokeToken(tok.id)}
                    className="self-start text-destructive hover:bg-destructive/10 hover:text-destructive sm:self-center"
                  >
                    {revokingId === tok.id ? (
                      <Loader2 className="mr-1 size-3 animate-spin" />
                    ) : (
                      <Trash2 className="mr-1 size-3" />
                    )}
                    {isZh ? "吊销" : "Revoke"}
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Card 3: Cloudflare Named & Quick Tunnel (Official SHA-256 cloudflared component) */}
      <CloudflareTunnelCard
        defaultPort={port}
        activeToken={reveal?.token ?? null}
      />
    </div>
  )
}
