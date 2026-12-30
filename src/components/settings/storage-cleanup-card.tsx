"use client"

import { useCallback, useEffect, useState } from "react"
import { HardDrive, Loader2, RefreshCw, Trash2 } from "lucide-react"
import { useLocale } from "next-intl"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

interface StorageAcpItem {
  name: string
  bytes: number
  files: number
}

interface StorageSummary {
  ok: boolean
  totalBytes: number
  acpBinaries: { totalBytes: number; items: StorageAcpItem[] }
  wallpapers: {
    totalBytes: number
    buckets: {
      transcoded: { bytes: number; files: number }
      thumbs: { bytes: number; files: number }
      scenes: { bytes: number; files: number }
      uploads: { bytes: number; files: number }
    }
  }
  logs: { totalBytes: number; files: number }
  cache: { bytes: number; files: number }
  database: { bytes: number }
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function StorageCleanupCard() {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")
  const [data, setData] = useState<StorageSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const loadSummary = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch("/api/custom/storage/summary", { cache: "no-store" })
      if (!res.ok) {
        setData(null)
        return
      }
      const json = (await res.json()) as StorageSummary
      if (json?.ok) setData(json)
    } catch {
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSummary()
  }, [loadSummary])

  const prune = async (key: string, payload: { target: string; name?: string }) => {
    setBusyKey(key)
    try {
      const res = await fetch("/api/custom/storage/prune", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || `HTTP ${res.status}`)
      }
      toast.success(
        isZh
          ? `清理完成，释放 ${fmtBytes(json.freedBytes || 0)}`
          : `Cleaned up ${fmtBytes(json.freedBytes || 0)}`
      )
      await loadSummary()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  if (!loading && !data) return null

  return (
    <section className="rounded-xl border border-border bg-card p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HardDrive className="size-4 text-primary" />
          <div>
            <h3 className="text-sm font-semibold">
              {isZh ? "本机存储占用与安全瘦身" : "Host Storage & Safe Cleanup"}
            </h3>
            <p className="text-xs text-muted-foreground">
              {isZh
                ? "仅限主机或主令牌操作，可查看 ACP 二进制与壁纸缓存明细并按需回收空间。"
                : "Host/master-token only. Inspect ACP binaries & wallpaper cache usage and reclaim disk space."}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {data ? (
            <Badge variant="secondary" className="font-mono text-[11px]">
              {isZh ? `总计 ${fmtBytes(data.totalBytes)}` : `Total ${fmtBytes(data.totalBytes)}`}
            </Badge>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loading}
            onClick={() => void loadSummary()}
          >
            <RefreshCw className={`mr-1 size-3 ${loading ? "animate-spin" : ""}`} />
            {isZh ? "刷新" : "Refresh"}
          </Button>
        </div>
      </div>

      {loading && !data ? (
        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          {isZh ? "正在统计数据目录占用…" : "Measuring data directory…"}
        </div>
      ) : data ? (
        <div className="space-y-3 text-xs">
          <div className="grid gap-2 sm:grid-cols-3">
            <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5">
              <div className="text-[11px] text-muted-foreground">
                {isZh ? "ACP 运行时二进制" : "ACP Binaries"}
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold">
                {fmtBytes(data.acpBinaries.totalBytes)}
              </div>
            </div>
            <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5 flex items-center justify-between gap-2">
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {isZh ? "壁纸缓存（转码/缩略图）" : "Wallpaper Cache"}
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold">
                  {fmtBytes(
                    data.wallpapers.buckets.transcoded.bytes +
                      data.wallpapers.buckets.thumbs.bytes +
                      data.wallpapers.buckets.scenes.bytes
                  )}
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyKey !== null}
                onClick={() =>
                  void prune("wallpaper_cache", { target: "wallpaper_cache" })
                }
              >
                {busyKey === "wallpaper_cache" ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Trash2 className="size-3" />
                )}
              </Button>
            </div>
            <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5 flex items-center justify-between gap-2">
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {isZh ? "日志 & 数据库" : "Logs & Database"}
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold">
                  {fmtBytes(data.logs.totalBytes + data.database.bytes)}
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyKey !== null}
                onClick={() => void prune("old_logs", { target: "old_logs" })}
                title={isZh ? "清理 7 天前旧日志与轮转备份" : "Prune logs older than 7d"}
              >
                {busyKey === "old_logs" ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Trash2 className="size-3" />
                )}
              </Button>
            </div>
          </div>

          {data.acpBinaries.items.length > 0 ? (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                {isZh
                  ? "按智能体拆分（可删除未使用的 ACP 二进制目录，下次需要可重新下载）"
                  : "Per-agent ACP binaries (unused entries can be safely removed)"}
              </div>
              <div className="divide-y divide-border/60 rounded-lg border border-border/70">
                {data.acpBinaries.items.map((item) => (
                  <div
                    key={item.name}
                    className="flex items-center justify-between gap-2 px-3 py-1.5"
                  >
                    <div className="min-w-0">
                      <span className="font-mono font-medium text-foreground">
                        {item.name}
                      </span>
                      <span className="ml-2 text-[11px] text-muted-foreground">
                        {fmtBytes(item.bytes)} · {item.files}{" "}
                        {isZh ? "个文件" : "files"}
                      </span>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void prune(`acp:${item.name}`, {
                          target: "acp_binary",
                          name: item.name,
                        })
                      }
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      {busyKey === `acp:${item.name}` ? (
                        <Loader2 className="mr-1 size-3 animate-spin" />
                      ) : (
                        <Trash2 className="mr-1 size-3" />
                      )}
                      {isZh ? "清理" : "Remove"}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
