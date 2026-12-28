"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useLocale } from "next-intl"
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  PackagePlus,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react"
import { toast } from "sonner"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

interface InstallerHostInfo {
  platform: string
  arch: string
  envKind: string
  nodeVersion: string
  npmAvailable: boolean
  curlAvailable: boolean
  ffmpegAvailable: boolean
}

interface InstallerCatalogItem {
  id: string
  name: string
  region: "global" | "cn" | "universal"
  featured: boolean
  isCustomPreset: boolean
  presetRegistered: boolean
  acpAgentType: string
  cliLabel: string
  acpLabel: string
  acpBuiltin: boolean
  officialUrl: string
  cliInstalled: boolean
  cliPath: string | null
  cliVersion: string | null
  acpReady: boolean
  acpPath: string | null
  activeJobId: string | null
}

interface InstallerJob {
  id: string
  agentId: string
  agentName: string
  mode: "cli" | "acp" | "both"
  arch: string
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted"
  stage: string
  pid: number | null
  exitCode: number | null
  error: string | null
  logs: string[]
  startedAt: string
  updatedAt: string
  finishedAt: string | null
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {}
  if (typeof window !== "undefined") {
    try {
      const tok = window.localStorage.getItem("codeg_token")
      if (tok) headers.Authorization = `Bearer ${tok}`
    } catch {
      // ignore storage errors
    }
  }
  return headers
}

export function AgentCliInstallerDialog({
  open,
  onOpenChange,
  onAgentsChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAgentsChanged?: () => void
}) {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")

  const [host, setHost] = useState<InstallerHostInfo | null>(null)
  const [items, setItems] = useState<InstallerCatalogItem[]>([])
  const [jobs, setJobs] = useState<InstallerJob[]>([])
  const [loading, setLoading] = useState(false)
  const [seeding, setSeeding] = useState(false)
  const [startingKey, setStartingKey] = useState<string | null>(null)
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<"all" | "featured" | "missing" | "ready">("all")
  const [serviceUnavailable, setServiceUnavailable] = useState(false)

  const fetchState = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const headers = getAuthHeaders()
      const [catRes, jobsRes] = await Promise.all([
        fetch("/api/custom/installer/catalog", { cache: "no-store", headers }),
        fetch("/api/custom/installer/jobs", { cache: "no-store", headers }),
      ])
      if (!catRes.ok || !jobsRes.ok) {
        setServiceUnavailable(true)
        return
      }
      const catData = (await catRes.json()) as {
        ok: boolean
        host?: InstallerHostInfo
        items?: InstallerCatalogItem[]
      }
      const jobsData = (await jobsRes.json()) as {
        ok: boolean
        jobs?: InstallerJob[]
      }
      setServiceUnavailable(false)
      if (catData.host) setHost(catData.host)
      if (Array.isArray(catData.items)) setItems(catData.items)
      if (Array.isArray(jobsData.jobs)) {
        setJobs((prev) => {
          const prevRunning = prev.filter((j) => j.status === "running").length
          const nextRunning = jobsData.jobs!.filter(
            (j) => j.status === "running"
          ).length
          if (prevRunning > 0 && nextRunning < prevRunning) {
            onAgentsChanged?.()
          }
          return jobsData.jobs!
        })
      }
    } catch {
      setServiceUnavailable(true)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [onAgentsChanged])

  useEffect(() => {
    if (!open) return
    void fetchState(false)
  }, [open, fetchState])

  const hasRunningJobs = useMemo(
    () => jobs.some((j) => j.status === "running"),
    [jobs]
  )

  useEffect(() => {
    if (!open || !hasRunningJobs) return
    const timer = setInterval(() => {
      void fetchState(true)
    }, 1500)
    return () => clearInterval(timer)
  }, [open, hasRunningJobs, fetchState])

  const handleSeedPresets = async () => {
    setSeeding(true)
    try {
      const res = await fetch("/api/custom/installer/seed-presets", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getAuthHeaders(),
        },
        body: "{}",
      })
      const data = (await res.json()) as {
        ok: boolean
        added?: string[]
        skipped?: string[]
        error?: string
      }
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`)
      }
      if (data.added && data.added.length > 0) {
        toast.success(
          isZh
            ? `已补齐默认预设：${data.added.join("、")}`
            : `Added default presets: ${data.added.join(", ")}`
        )
      } else {
        toast.info(
          isZh
            ? "CodeBuddy 国内外 / Qoder 国内外 / Muse 预设均已就绪"
            : "All default presets (CodeBuddy Global/CN, Qoder Global/CN, Muse) are already configured"
        )
      }
      onAgentsChanged?.()
      void fetchState(true)
    } catch (err) {
      toast.error(isZh ? "预设补齐失败" : "Failed to seed presets", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setSeeding(false)
    }
  }

  const handleRunInstall = async (
    item: InstallerCatalogItem,
    mode: "cli" | "acp" | "both"
  ) => {
    const key = `${item.id}:${mode}`
    setStartingKey(key)
    try {
      const res = await fetch("/api/custom/installer/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getAuthHeaders(),
        },
        body: JSON.stringify({ agentId: item.id, mode }),
      })
      const data = (await res.json()) as {
        ok: boolean
        job?: InstallerJob
        reused?: boolean
        error?: string
      }
      if (!res.ok || !data.ok || !data.job) {
        throw new Error(data.error || `HTTP ${res.status}`)
      }
      setExpandedJobId(data.job.id)
      toast.success(
        isZh
          ? data.reused
            ? `${item.name} 已在后台下载中，已自动接管进度`
            : `已启动后台下载：${item.name}（关闭窗口不会中断）`
          : `Started background install for ${item.name}`
      )
      void fetchState(true)
    } catch (err) {
      toast.error(isZh ? "启动安装任务失败" : "Failed to start install", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setStartingKey(null)
    }
  }

  const handleCancelJob = async (jobId: string) => {
    try {
      const res = await fetch(
        `/api/custom/installer/jobs/${encodeURIComponent(jobId)}/cancel`,
        {
          method: "POST",
          headers: getAuthHeaders(),
        }
      )
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      toast.info(isZh ? "已发送终止信号并取消后台任务" : "Cancelled background job")
      void fetchState(true)
    } catch (err) {
      toast.error(isZh ? "取消失败" : "Cancel failed", {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleClearFinished = async () => {
    try {
      const res = await fetch("/api/custom/installer/jobs/clear", {
        method: "POST",
        headers: getAuthHeaders(),
      })
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean
        jobs?: InstallerJob[]
        error?: string
      } | null
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      if (Array.isArray(data?.jobs)) {
        setJobs(data.jobs)
      } else {
        setJobs((prev) => prev.filter((j) => j.status === "running"))
      }
      toast.success(isZh ? "已清除已结束任务" : "Cleared finished jobs")
      void fetchState(true)
    } catch (err) {
      toast.error(isZh ? "清除失败" : "Failed to clear jobs", {
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    return items.filter((it) => {
      if (filter === "featured" && !it.featured) return false
      if (filter === "missing" && it.cliInstalled && it.acpReady) return false
      if (filter === "ready" && !(it.cliInstalled && it.acpReady)) return false
      if (
        q &&
        !it.name.toLowerCase().includes(q) &&
        !it.cliLabel.toLowerCase().includes(q) &&
        !it.acpLabel.toLowerCase().includes(q)
      ) {
        return false
      }
      return true
    })
  }, [items, search, filter])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] w-[96vw] max-w-4xl flex-col gap-3 overflow-hidden p-4 sm:p-5">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
            <Download className="size-4 text-primary" />
            <span>
              {isZh
                ? "智能体官方 CLI 与 ACP 一键安装中心"
                : "Official Agent CLI & ACP Installer"}
            </span>
            {host ? (
              <Badge variant="secondary" className="font-mono text-[10px]">
                {host.platform}/{host.arch} · {host.envKind}
              </Badge>
            ) : null}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {isZh
              ? "直接从各厂商官方源拉取安装 CLI 与 ACP 适配器。下载任务在宿主后台独立进程组执行，关闭窗口、切换页面或手机切后台均不会中断，随时可回来查看进度或取消。"
              : "Pulls official CLIs and ACP adapters directly from vendor sources in detached background process groups — safe to close this dialog or switch tabs while installing."}
          </DialogDescription>
        </DialogHeader>

        {serviceUnavailable ? (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-foreground">
            <p className="font-medium">
              {isZh
                ? "未连接到 codeg-plugins 后台安装服务"
                : "Installer service (codeg-plugins) unavailable"}
            </p>
            <p className="mt-1 text-muted-foreground">
              {isZh
                ? "请确认通过 codeg-web start 启动了完整服务栈（codeg-gateway :3088 + codeg-plugins :13089）。"
                : "Start the full service stack via `codeg-web start` to enable background CLI & ACP downloads."}
            </p>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            {/* Top actions strip */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span>Node {host?.nodeVersion ?? "-"}</span>
                <span>·</span>
                <span>npm {host?.npmAvailable ? "OK" : "Missing"}</span>
                <span>·</span>
                <span>curl {host?.curlAvailable ? "OK" : "Missing"}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={seeding}
                  onClick={() => void handleSeedPresets()}
                >
                  {seeding ? (
                    <Loader2 className="mr-1.5 size-3 animate-spin" />
                  ) : (
                    <PackagePlus className="mr-1.5 size-3" />
                  )}
                  {isZh
                    ? "补齐默认预设（CodeBuddy 国内外 / Qoder 国内外 / Muse）"
                    : "Seed Default Presets"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loading}
                  onClick={() => void fetchState(false)}
                >
                  <RefreshCw
                    className={cn("mr-1 size-3", loading && "animate-spin")}
                  />
                  {isZh ? "刷新检测" : "Rescan"}
                </Button>
              </div>
            </div>

            {/* Active & recent background jobs */}
            {jobs.length > 0 ? (
              <div className="shrink-0 space-y-2 rounded-lg border border-border bg-muted/20 p-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <Terminal className="size-3.5 text-primary" />
                    {isZh
                      ? `后台安装任务队列（${jobs.filter((j) => j.status === "running").length} 运行中 / 共 ${jobs.length} 条）`
                      : `Background Jobs (${jobs.filter((j) => j.status === "running").length} running)`}
                  </span>
                  {jobs.some((j) => j.status !== "running") ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => void handleClearFinished()}
                    >
                      <Trash2 className="mr-1 size-3" />
                      {isZh ? "清除已结束" : "Clear Finished"}
                    </Button>
                  ) : null}
                </div>

                <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                  {jobs.slice(0, 6).map((job) => {
                    const expanded = expandedJobId === job.id
                    return (
                      <div
                        key={job.id}
                        className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedJobId(expanded ? null : job.id)
                            }
                            className="flex min-w-0 items-center gap-2 text-left"
                          >
                            {job.status === "running" ? (
                              <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
                            ) : job.status === "completed" ? (
                              <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                            ) : (
                              <XCircle className="size-3.5 shrink-0 text-destructive" />
                            )}
                            <span className="truncate font-medium">
                              {job.agentName}
                            </span>
                            <Badge variant="outline" className="text-[10px]">
                              {job.mode.toUpperCase()}
                            </Badge>
                            <span className="text-[11px] text-muted-foreground">
                              {job.stage}
                            </span>
                          </button>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                setExpandedJobId(expanded ? null : job.id)
                              }
                            >
                              {expanded
                                ? isZh
                                  ? "收起日志"
                                  : "Hide Log"
                                : isZh
                                  ? "查看日志"
                                  : "Log"}
                            </Button>
                            {job.status === "running" ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="destructive"
                                onClick={() => void handleCancelJob(job.id)}
                              >
                                <Square className="mr-1 size-2.5 fill-current" />
                                {isZh ? "取消" : "Cancel"}
                              </Button>
                            ) : null}
                          </div>
                        </div>

                        {expanded ? (
                          <pre className="mt-2 max-h-36 overflow-auto rounded bg-muted/60 p-2 font-mono text-[10px] leading-relaxed text-foreground">
                            {job.logs.slice(-60).join("\n") || "(no output yet)"}
                          </pre>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {/* Filter bar */}
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <div className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={
                    isZh
                      ? "搜索智能体、CLI 包名或 ACP 适配器…"
                      : "Search agents, CLI packages, or ACP adapters…"
                  }
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ["all", isZh ? "全部" : "All"],
                    ["featured", isZh ? "默认预设" : "Presets"],
                    ["missing", isZh ? "待安装" : "Not Installed"],
                    ["ready", isZh ? "已就绪" : "Ready"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setFilter(id)}
                    className={cn(
                      "rounded-md border px-2.5 py-1 text-[11px] transition-colors",
                      filter === id
                        ? "border-primary bg-primary/15 font-medium text-primary"
                        : "border-border bg-background text-muted-foreground hover:bg-muted"
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Catalog list */}
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
              {loading && items.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  <span>{isZh ? "正在检测本地 CLI 与 ACP 状态…" : "Probing host CLIs…"}</span>
                </div>
              ) : (
                filteredItems.map((item) => {
                  const isRunning = Boolean(item.activeJobId)
                  const allReady =
                    item.cliInstalled && item.acpReady && item.presetRegistered
                  return (
                    <div
                      key={item.id}
                      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold">
                            {item.name}
                          </span>
                          {item.region === "cn" ? (
                            <Badge variant="secondary" className="text-[10px]">
                              {isZh ? "国内版" : "CN"}
                            </Badge>
                          ) : item.featured ? (
                            <Badge variant="outline" className="text-[10px]">
                              {isZh ? "国际版" : "Global"}
                            </Badge>
                          ) : null}
                          <Badge
                            variant={item.cliInstalled ? "secondary" : "outline"}
                            className={cn(
                              "text-[10px]",
                              item.cliInstalled
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-muted-foreground"
                            )}
                          >
                            CLI: {item.cliInstalled ? (isZh ? "已安装" : "Installed") : isZh ? "未安装" : "Missing"}
                          </Badge>
                          <Badge
                            variant={item.acpReady ? "secondary" : "outline"}
                            className={cn(
                              "text-[10px]",
                              item.acpReady
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-amber-600 dark:text-amber-400"
                            )}
                          >
                            ACP: {item.acpReady ? (isZh ? "就绪" : "Ready") : isZh ? "待配置" : "Pending"}
                          </Badge>
                          <a
                            href={item.officialUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground hover:text-primary"
                          >
                            {isZh ? "官方源" : "Docs"}
                            <ExternalLink className="size-2.5" />
                          </a>
                        </div>
                        <p className="truncate font-mono text-[11px] text-muted-foreground">
                          CLI: {item.cliLabel} · ACP: {item.acpLabel}
                        </p>
                        {item.cliVersion ? (
                          <p className="truncate font-mono text-[10px] text-emerald-600/90 dark:text-emerald-400/90">
                            {item.cliVersion}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant={allReady ? "outline" : "default"}
                          disabled={isRunning || startingKey === `${item.id}:both`}
                          onClick={() => void handleRunInstall(item, "both")}
                        >
                          {isRunning || startingKey === `${item.id}:both` ? (
                            <Loader2 className="mr-1 size-3 animate-spin" />
                          ) : (
                            <Download className="mr-1 size-3" />
                          )}
                          {allReady
                            ? isZh
                              ? "更新 / 重装"
                              : "Update"
                            : isZh
                              ? "一键安装"
                              : "Install All"}
                        </Button>

                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={isRunning || startingKey === `${item.id}:cli`}
                          onClick={() => void handleRunInstall(item, "cli")}
                        >
                          {isZh ? "仅装 CLI" : "CLI"}
                        </Button>

                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={isRunning || startingKey === `${item.id}:acp`}
                          onClick={() => void handleRunInstall(item, "acp")}
                        >
                          {isZh ? "配置 ACP" : "ACP"}
                        </Button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
