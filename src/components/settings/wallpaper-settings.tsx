"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useLocale } from "next-intl"
import {
  AlertCircle,
  Bookmark,
  Bug,
  Check,
  Copy,
  Download,
  Film,
  FolderPlus,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Layers,
  ListMusic,
  Loader2,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shuffle,
  Sliders,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import {
  clearWallpaperCache,
  deleteWallpaperCacheItem,
  deleteWallpaperFile,
  getWallpaperCacheStats,
  listWallpaperCache,
  scanWallpapers,
  transcodeWallpaper,
  type WallpaperCacheEntry,
  type WallpaperCacheStats,
  type WallpaperItem,
  type WallpaperPreset,
  type WallpaperScanResult,
} from "@/lib/api"
import {
  buildWallpaperThumbUrl,
  DEFAULT_WALLPAPER_SETTINGS,
  getClientWebToken,
  getWallpaperStoreSnapshot,
  loadWallpaperSettings,
  reportWallpaperError,
  subscribeWallpaperStore,
  updateWallpaperSettings,
} from "@/lib/wallpaper-store"
import {
  ensureMpkgWallpaperLoaded,
  getMpkgHostState,
  setMpkgLocale,
  subscribeMpkgHost,
  syncMpkgCodegBridge,
} from "@/lib/mpkg-wallpaper-host"
import { cn } from "@/lib/utils"

type TabId = "library" | "visuals" | "frosted" | "presets" | "engine"

interface WallpaperErrorLogEntry {
  id: string
  level: "error" | "warn" | "info"
  source: string
  code: string
  message: string
  detail?: string
  wallpaperPath?: string
  wallpaperTitle?: string
  wallpaperKind?: string
  count: number
  createdAt: string
  lastSeenAt: string
}

interface WallpaperErrorLogSnapshot {
  count: number
  maxEntries: number
  diskBytes: number
  maxDiskBytes: number
  entries: WallpaperErrorLogEntry[]
}

async function copyAbsolutePath(absPath: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(absPath)
      return true
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement("textarea")
    ta.value = absPath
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const units = ["B", "KB", "MB", "GB"]
  let idx = 0
  let v = bytes
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx++
  }
  return `${v >= 10 || idx === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[idx]}`
}

function WallpaperThumb({
  item,
  isZh,
}: {
  item: WallpaperItem
  isZh: boolean
}) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const thumbUrl = useMemo(
    () => buildWallpaperThumbUrl(item.path, item.previewEntry ?? null),
    [item.path, item.previewEntry]
  )

  useEffect(() => {
    setFailed(false)
    setLoaded(false)
  }, [thumbUrl])

  const canAttemptThumb =
    item.kind === "image" ||
    item.kind === "video" ||
    item.kind === "scene" ||
    Boolean(item.previewEntry)

  if (!canAttemptThumb || failed) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-muted/60 text-muted-foreground">
        {item.kind === "video" ? (
          <Film className="size-6 opacity-70" />
        ) : item.kind === "web" ? (
          <Globe className="size-6 opacity-70" />
        ) : item.kind === "scene" ? (
          <Sparkles className="size-6 opacity-70" />
        ) : (
          <ImageIcon className="size-6 opacity-70" />
        )}
        <span className="text-[10px] uppercase tracking-wide opacity-75">
          {item.container === "file"
            ? item.kind
            : item.container || (isZh ? "壁纸" : "Media")}
        </span>
      </div>
    )
  }

  return (
    <div className="relative h-full w-full overflow-hidden bg-muted/50">
      {!loaded ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 flex items-center justify-center bg-muted/70 animate-pulse"
        >
          {item.kind === "video" ? (
            <Film className="size-5 text-muted-foreground/45" />
          ) : item.kind === "scene" ? (
            <Sparkles className="size-5 text-muted-foreground/45" />
          ) : (
            <ImageIcon className="size-5 text-muted-foreground/45" />
          )}
        </div>
      ) : null}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={thumbUrl}
        alt={item.title}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={cn(
          "h-full w-full object-cover transition-[opacity,transform] duration-300 group-hover:scale-[1.03]",
          loaded ? "opacity-100" : "opacity-0"
        )}
      />
    </div>
  )
}

function ExternalPluginPanel({ isZh, locale }: { isZh: boolean; locale: string }) {
  const host = useSyncExternalStore(
    subscribeMpkgHost,
    getMpkgHostState,
    getMpkgHostState
  )

  useEffect(() => {
    setMpkgLocale(locale)
    void ensureMpkgWallpaperLoaded(locale)
  }, [locale])

  const sectionProps = useMemo(() => {
    if (!host.section) return null
    const injected = host.section.meta.inject?.() ?? {}
    const origCommit =
      typeof injected.commit === "function"
        ? (injected.commit as (...args: unknown[]) => unknown)
        : null
    return {
      t: host.translate,
      ...injected,
      commit: (...args: unknown[]) => {
        const res = origCommit ? origCommit(...args) : undefined
        syncMpkgCodegBridge()
        return res
      },
      scanTab: true,
    }
  }, [host.section, host.translate])

  const SectionComp = host.section?.Component ?? null

  if (host.status === "loading" || (host.status === "idle" && !SectionComp)) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card py-12 text-xs text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>
          {isZh ? "正在连接外部壁纸插件…" : "Loading external wallpaper plugin…"}
        </span>
      </div>
    )
  }

  if (host.status === "error" || !SectionComp || !sectionProps) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-muted/30 p-4 text-xs">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <AlertCircle className="size-4 shrink-0 text-amber-500" />
          <span>
            {isZh
              ? "未检测到外部壁纸插件"
              : "External Wallpaper Plugin Not Mounted"}
          </span>
        </div>
        <p className="leading-relaxed text-muted-foreground">
          {host.error ??
            (isZh
              ? "如需使用外部 WebGL 场景插件，请在环境变量中设置 CODEG_WALLPAPER_PLUGIN_DIR 并重启 codeg-plugins。普通视频/图片/MPKG/scene.pkg/HTML 壁纸推荐直接使用内置 Rust 原生引擎。"
              : "Set CODEG_WALLPAPER_PLUGIN_DIR to enable an optional external WebGL scene plugin. For video, image, .mpkg, scene.pkg, and HTML wallpapers, use the built-in Rust engine.")}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            onClick={() =>
              updateWallpaperSettings({ engineMode: "native" }, { immediate: true })
            }
          >
            {isZh ? "切回内置 Rust 引擎" : "Switch to Native Rust Engine"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void ensureMpkgWallpaperLoaded(locale)}
          >
            <RefreshCw className="mr-1.5 size-3.5" />
            {isZh ? "重试连接" : "Retry"}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="codeg-mpw-host rounded-xl border border-border bg-card p-3 md:p-4">
      <SectionComp {...sectionProps} />
    </div>
  )
}

function SliderRow({
  label,
  valueLabel,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string
  valueLabel: string
  value: number
  min: number
  max: number
  step: number
  onChange: (next: number) => void
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-foreground/90">{label}</span>
        <span className="font-mono text-[11px] text-muted-foreground">
          {valueLabel}
        </span>
      </div>
      <Slider
        value={[value]}
        min={min}
        max={max}
        step={step}
        onValueChange={([v]) => {
          if (typeof v === "number") onChange(v)
        }}
      />
    </div>
  )
}

/**
 * Built-in Native Rust Wallpaper Engine settings panel (5 clean tabs) with
 * TEX/scene.pkg carving, persistent 4K transcode cache, unified blur/fog,
 * per-area visibility toggles, presets, rotation, and optional external plugin hook.
 */
export function WallpaperEngineEmbedded() {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")
  const store = useSyncExternalStore(
    subscribeWallpaperStore,
    getWallpaperStoreSnapshot,
    getWallpaperStoreSnapshot
  )
  const settings = store.settings

  const [activeTab, setActiveTab] = useState<TabId>("library")
  const [scanResult, setScanResult] = useState<WallpaperScanResult | null>(null)
  const [cacheStats, setCacheStats] = useState<WallpaperCacheStats | null>(null)
  const [cacheEntries, setCacheEntries] = useState<WallpaperCacheEntry[]>([])
  const [showCacheManager, setShowCacheManager] = useState(false)
  const [deletingCacheKey, setDeletingCacheKey] = useState<string | null>(null)
  const [clearingCache, setClearingCache] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [newDirInput, setNewDirInput] = useState("")
  const [searchQuery, setSearchQuery] = useState("")
  const [kindFilter, setKindFilter] = useState<
    "all" | "video" | "image" | "web" | "scene"
  >("all")
  const [categoryFilter, setCategoryFilter] = useState<string>("all")
  const [uploading, setUploading] = useState(false)
  const [transcodingId, setTranscodingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [presetName, setPresetName] = useState("")
  const [externalAvailable, setExternalAvailable] = useState<boolean | null>(null)
  const [errorLogs, setErrorLogs] = useState<WallpaperErrorLogSnapshot | null>(null)
  const [loadingLogs, setLoadingLogs] = useState(false)
  const [copiedItemId, setCopiedItemId] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const loadErrorLogs = useCallback(async () => {
    setLoadingLogs(true)
    try {
      const res = await fetch("/api/custom/wallpaper-logs", { cache: "no-store" })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) {
        setErrorLogs({
          count: Number(data.count || 0),
          maxEntries: Number(data.maxEntries || 200),
          diskBytes: Number(data.diskBytes || 0),
          maxDiskBytes: Number(data.maxDiskBytes || 262144),
          entries: Array.isArray(data.entries) ? data.entries : [],
        })
      }
    } catch {
      // ignore if sidecar unavailable
    } finally {
      setLoadingLogs(false)
    }
  }, [])

  const handleClearErrorLogs = async () => {
    try {
      const res = await fetch("/api/custom/wallpaper-logs", { method: "DELETE" })
      if (res.ok) {
        await loadErrorLogs()
        toast.success(isZh ? "已清空壁纸诊断日志" : "Cleared wallpaper error logs")
      }
    } catch {
      // ignore
    }
  }

  const handleManualReportSnapshot = async () => {
    reportWallpaperError({
      level: "warn",
      source: "manual",
      code: "USER_REPORTED_RENDER_ISSUE",
      message: isZh
        ? "用户手动上报当前壁纸渲染/显示异常快照"
        : "User manually reported active wallpaper rendering issue",
      detail: JSON.stringify({
        engineMode: settings.engineMode,
        selectedKind: settings.selectedKind,
        selectedEntry: settings.selectedEntry,
        resMax: settings.resMax,
        fpsCap: settings.fpsCap,
        blurUnified: settings.blurUnified,
      }),
      wallpaperPath: settings.selectedPath,
      wallpaperTitle: settings.selectedTitle,
      wallpaperKind: settings.selectedKind,
    })
    setTimeout(() => void loadErrorLogs(), 250)
    toast.success(isZh ? "已记录当前壁纸异常快照到诊断日志" : "Recorded diagnostic snapshot")
  }

  useEffect(() => {
    void loadWallpaperSettings(true)
  }, [])

  const loadCacheStats = useCallback(async () => {
    try {
      const stats = await getWallpaperCacheStats()
      setCacheStats(stats)
    } catch {
      // ignore if older server
    }
    try {
      const list = await listWallpaperCache()
      if (Array.isArray(list)) setCacheEntries(list)
    } catch {
      // ignore if older server without wallpaper_cache_list
    }
  }, [])

  const runScan = useCallback(
    async (dirsOverride?: string[]) => {
      setScanning(true)
      try {
        const res = await scanWallpapers(dirsOverride)
        setScanResult(res)
      } catch (err) {
        toast.error(
          isZh ? "壁纸扫描失败" : "Failed to scan wallpaper directories",
          {
            description: err instanceof Error ? err.message : String(err),
          }
        )
      } finally {
        setScanning(false)
      }
    },
    [isZh]
  )

  useEffect(() => {
    if (store.loaded && settings.engineMode === "native") {
      void runScan(settings.directories.length ? settings.directories : undefined)
      void loadCacheStats()
      void loadErrorLogs()
    }
  }, [
    store.loaded,
    settings.engineMode,
    settings.directories,
    runScan,
    loadCacheStats,
    loadErrorLogs,
  ])

  useEffect(() => {
    let cancelled = false
    fetch("/api/mpkg-wallpaper/ping", { cache: "no-store" })
      .then((res) => {
        if (!cancelled) setExternalAvailable(res.ok)
      })
      .catch(() => {
        if (!cancelled) setExternalAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleApplyItem = useCallback(
    (item: WallpaperItem) => {
      updateWallpaperSettings(
        {
          enabled: true,
          engineMode: "native",
          selectedId: item.id,
          selectedPath: item.path,
          selectedKind: item.kind,
          selectedEntry: item.mediaEntry ?? null,
          selectedPreviewEntry: item.previewEntry ?? null,
          selectedWebUrl: item.webUrl ?? null,
          selectedTitle: item.title,
          activeAudioEntry: item.audioEntries?.[0] ?? null,
        },
        { immediate: true }
      )
      toast.success(
        isZh ? `已应用壁纸：${item.title}` : `Applied wallpaper: ${item.title}`
      )
    },
    [isZh]
  )

  const handleAddDirectory = () => {
    const trimmed = newDirInput.trim()
    if (!trimmed) return
    if (settings.directories.includes(trimmed)) {
      setNewDirInput("")
      return
    }
    const nextDirs = [...settings.directories, trimmed]
    updateWallpaperSettings({ directories: nextDirs }, { immediate: true })
    setNewDirInput("")
    void runScan(nextDirs)
  }

  const handleRemoveDirectory = (dir: string) => {
    const nextDirs = settings.directories.filter((d) => d !== dir)
    updateWallpaperSettings({ directories: nextDirs }, { immediate: true })
    void runScan(nextDirs)
  }

  const handleUploadFile = async (file: File) => {
    setUploading(true)
    try {
      const form = new FormData()
      form.append("file", file)
      const headers: Record<string, string> = {}
      const token = getClientWebToken()
      if (token) headers.Authorization = `Bearer ${token}`
      const res = await fetch("/api/wallpaper_upload", {
        method: "POST",
        headers,
        body: form,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => res.statusText)
        throw new Error(text || `HTTP ${res.status}`)
      }
      const data = (await res.json()) as { fileName: string; path: string }
      toast.success(
        isZh ? `上传成功：${data.fileName}` : `Uploaded: ${data.fileName}`
      )
      const scanned = await scanWallpapers(
        settings.directories.length ? settings.directories : undefined
      )
      setScanResult(scanned)
      const uploadedItem = scanned.items.find((it) => it.path === data.path)
      if (uploadedItem) {
        handleApplyItem(uploadedItem)
      }
    } catch (err) {
      toast.error(isZh ? "壁纸上传失败" : "Wallpaper upload failed", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  const handleManualTranscode = async (item: WallpaperItem) => {
    setTranscodingId(item.id)
    try {
      const res = await transcodeWallpaper({
        path: item.path,
        entry: item.mediaEntry ?? null,
        maxWidth: settings.resMax > 0 ? settings.resMax : 1920,
        fpsCap: settings.fpsCap,
      })
      if (res.status === "ready") {
        toast.success(
          isZh
            ? `已命中/完成缓存：${res.fileName ?? item.title}`
            : `Transcode ready: ${res.fileName ?? item.title}`
        )
      } else {
        toast.info(
          isZh
            ? `已启动后台转码（刷新页面不会中断），完成后自动切换播放`
            : `Background transcode started (survives refresh)`
        )
      }
      handleApplyItem(item)
      void loadCacheStats()
    } catch (err) {
      toast.error(isZh ? "转码启动失败" : "Transcode failed", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setTranscodingId(null)
    }
  }

  const handleClearCache = async (
    bucket?: "all" | "transcoded" | "scene" | "thumbs"
  ) => {
    setClearingCache(true)
    try {
      const stats = await clearWallpaperCache(bucket)
      setCacheStats(stats)
      await loadCacheStats()
      toast.success(
        isZh
          ? bucket && bucket !== "all"
            ? `已清空 ${bucket === "transcoded" ? "转码" : bucket === "scene" ? "场景提取" : "缩略图"} 缓存`
            : "已清空全部壁纸缓存（运行中的任务不受影响）"
          : "Cleared wallpaper cache"
      )
    } catch (err) {
      toast.error(isZh ? "清理缓存失败" : "Failed to clear cache", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setClearingCache(false)
    }
  }

  const handleDeleteCacheEntry = async (entry: WallpaperCacheEntry) => {
    const key = `${entry.bucket}:${entry.fileName}`
    setDeletingCacheKey(key)
    try {
      const stats = await deleteWallpaperCacheItem({
        bucket: entry.bucket,
        fileName: entry.fileName,
      })
      setCacheStats(stats)
      setCacheEntries((prev) =>
        prev.filter(
          (e) => !(e.bucket === entry.bucket && e.fileName === entry.fileName)
        )
      )
      toast.success(
        isZh ? `已删除缓存项：${entry.title}` : `Deleted cache item: ${entry.title}`
      )
    } catch (err) {
      toast.error(isZh ? "删除缓存项失败" : "Failed to delete cache item", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setDeletingCacheKey(null)
    }
  }

  const handleDeleteItem = async (item: WallpaperItem) => {
    setDeletingId(item.id)
    try {
      await deleteWallpaperFile(item.path)
      if (settings.selectedPath === item.path) {
        updateWallpaperSettings(
          {
            selectedId: null,
            selectedPath: null,
            selectedKind: null,
            selectedEntry: null,
            selectedPreviewEntry: null,
            selectedWebUrl: null,
            selectedTitle: null,
          },
          { immediate: true }
        )
      }
      toast.success(isZh ? `已删除：${item.title}` : `Deleted: ${item.title}`)
      void runScan(settings.directories.length ? settings.directories : undefined)
    } catch (err) {
      toast.error(isZh ? "删除失败" : "Delete failed", {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setDeletingId(null)
    }
  }

  const togglePlaylistItem = (id: string) => {
    const exists = settings.playlist.includes(id)
    const next = exists
      ? settings.playlist.filter((x) => x !== id)
      : [...settings.playlist, id]
    updateWallpaperSettings({ playlist: next }, { immediate: true })
  }

  const handleSavePreset = () => {
    const name =
      presetName.trim() ||
      settings.selectedTitle ||
      (isZh
        ? `预设 ${settings.presets.length + 1}`
        : `Preset ${settings.presets.length + 1}`)
    const preset: WallpaperPreset = {
      id: `wp_${Date.now().toString(36)}`,
      name,
      selectedId: settings.selectedId,
      selectedPath: settings.selectedPath,
      selectedKind: settings.selectedKind,
      selectedEntry: settings.selectedEntry,
      selectedPreviewEntry: settings.selectedPreviewEntry,
      selectedWebUrl: settings.selectedWebUrl,
      selectedTitle: settings.selectedTitle,
      blurGlobal: settings.blurGlobal,
      blurSidebar: settings.blurSidebar,
      blurHeader: settings.blurHeader,
      blurChatCard: settings.blurChatCard,
      blurModal: settings.blurModal,
      blurUnified: settings.blurUnified,
      fogEnabled: settings.fogEnabled,
      fogColor: settings.fogColor,
      fogOpacity: settings.fogOpacity,
      showSidebarWp: settings.showSidebarWp,
      showHeaderWp: settings.showHeaderWp,
      showChatWp: settings.showChatWp,
      surfaceOpacity: settings.surfaceOpacity,
      dimOpacity: settings.dimOpacity,
      floatingCards: settings.floatingCards,
      brightness: settings.brightness,
      saturation: settings.saturation,
      zoom: settings.zoom,
      panX: settings.panX,
      panY: settings.panY,
      flipX: settings.flipX,
      flipY: settings.flipY,
      fitMode: settings.fitMode,
      mouseGlow: settings.mouseGlow,
    }
    updateWallpaperSettings(
      { presets: [preset, ...settings.presets].slice(0, 32) },
      { immediate: true }
    )
    setPresetName("")
    toast.success(isZh ? `已保存预设：${name}` : `Saved preset: ${name}`)
  }

  const handleApplyPreset = (p: WallpaperPreset) => {
    updateWallpaperSettings(
      {
        enabled: true,
        engineMode: "native",
        selectedId: p.selectedId,
        selectedPath: p.selectedPath,
        selectedKind: p.selectedKind,
        selectedEntry: p.selectedEntry,
        selectedPreviewEntry: p.selectedPreviewEntry,
        selectedWebUrl: p.selectedWebUrl,
        selectedTitle: p.selectedTitle,
        blurGlobal: p.blurGlobal,
        blurSidebar: p.blurSidebar,
        blurHeader: p.blurHeader,
        blurChatCard: p.blurChatCard,
        blurModal: p.blurModal,
        blurUnified: p.blurUnified,
        fogEnabled: p.fogEnabled,
        fogColor: p.fogColor,
        fogOpacity: p.fogOpacity,
        showSidebarWp: p.showSidebarWp,
        showHeaderWp: p.showHeaderWp,
        showChatWp: p.showChatWp,
        surfaceOpacity: p.surfaceOpacity,
        dimOpacity: p.dimOpacity,
        floatingCards: p.floatingCards,
        brightness: p.brightness,
        saturation: p.saturation,
        zoom: p.zoom,
        panX: p.panX,
        panY: p.panY,
        flipX: p.flipX,
        flipY: p.flipY,
        fitMode: p.fitMode,
        mouseGlow: p.mouseGlow,
      },
      { immediate: true }
    )
    toast.success(isZh ? `已应用预设：${p.name}` : `Applied preset: ${p.name}`)
  }

  const handleDeletePreset = (id: string) => {
    updateWallpaperSettings(
      { presets: settings.presets.filter((p) => p.id !== id) },
      { immediate: true }
    )
  }

  const handleRotateNext = () => {
    const items = scanResult?.items ?? []
    const pool =
      settings.playlist.length > 0
        ? items.filter((it) => settings.playlist.includes(it.id))
        : items
    if (pool.length === 0) return
    const idx = pool.findIndex((it) => it.id === settings.selectedId)
    const next = pool[(idx + 1) % pool.length]
    if (next) handleApplyItem(next)
  }

  const filteredItems = useMemo(() => {
    const items = scanResult?.items ?? []
    const q = searchQuery.trim().toLowerCase()
    return items.filter((it) => {
      if (kindFilter !== "all" && it.kind !== kindFilter) return false
      if (categoryFilter !== "all" && it.category !== categoryFilter) return false
      if (
        q &&
        !it.title.toLowerCase().includes(q) &&
        !it.category.toLowerCase().includes(q)
      ) {
        return false
      }
      return true
    })
  }, [scanResult, searchQuery, kindFilter, categoryFilter])

  const selectedItem = useMemo(
    () => (scanResult?.items ?? []).find((it) => it.id === settings.selectedId) ?? null,
    [scanResult, settings.selectedId]
  )

  const tabs: Array<{ id: TabId; label: string; icon: typeof ImageIcon }> = [
    { id: "library", label: isZh ? "壁纸库" : "Library", icon: ImageIcon },
    { id: "visuals", label: isZh ? "画面与转码" : "Playback & 4K", icon: Sliders },
    { id: "frosted", label: isZh ? "界面统一与磨砂" : "Unify & Glass", icon: Layers },
    { id: "presets", label: isZh ? "预设与轮播" : "Presets", icon: Bookmark },
    {
      id: "engine",
      label:
        errorLogs && errorLogs.count > 0
          ? isZh
            ? `引擎与日志 (${errorLogs.count})`
            : `Engine & Logs (${errorLogs.count})`
          : isZh
            ? "引擎与日志"
            : "Engine & Logs",
      icon: Plug,
    },
  ]

  if (settings.engineMode === "external") {
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3 text-xs">
          <div className="flex items-center gap-2">
            <Plug className="size-4 text-primary" />
            <span className="font-medium">
              {isZh ? "当前引擎：外部插件模式" : "Active Engine: External Plugin"}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              updateWallpaperSettings({ engineMode: "native" }, { immediate: true })
            }
          >
            {isZh ? "切回内置 Rust 原生引擎" : "Switch to Native Rust Engine"}
          </Button>
        </div>
        <ExternalPluginPanel isZh={isZh} locale={locale} />
      </div>
    )
  }

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      {/* Header summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="size-4 text-primary" />
            <h3 className="text-sm font-semibold">
              {isZh ? "内置 Rust 原生壁纸引擎" : "Native Rust Wallpaper Engine"}
            </h3>
            <Badge variant="secondary" className="text-[10px]">
              Rust + TEX + 4K 持久缓存
            </Badge>
            {scanResult?.ffmpegAvailable ? (
              <Badge variant="outline" className="text-[10px]">
                ffmpeg
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {settings.selectedTitle
              ? isZh
                ? `当前壁纸（全端同步）：${settings.selectedTitle}`
                : `Active (synced across devices): ${settings.selectedTitle}`
              : isZh
                ? "尚未选择壁纸 — 从下方壁纸库选择或上传视频 / 图片 / .mpkg / scene.pkg / HTML 壁纸"
                : "No wallpaper selected — pick or upload a video, image, .mpkg, scene.pkg, or HTML wallpaper"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {settings.selectedPath || settings.selectedWebUrl ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                updateWallpaperSettings(
                  {
                    selectedId: null,
                    selectedPath: null,
                    selectedKind: null,
                    selectedEntry: null,
                    selectedPreviewEntry: null,
                    selectedWebUrl: null,
                    selectedTitle: null,
                    activeAudioEntry: null,
                  },
                  { immediate: true }
                )
                toast.success(
                  isZh
                    ? "已清除壁纸（服务端已持久化，手机/平板端将自动同步）"
                    : "Wallpaper cleared across all devices"
                )
              }}
            >
              <X className="mr-1 size-3.5" />
              {isZh ? "清除壁纸" : "Clear"}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap gap-1.5">
        {tabs.map((tab) => {
          const Icon = tab.icon
          const active = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id)
                if (tab.id === "visuals") void loadCacheStats()
                if (tab.id === "engine") void loadErrorLogs()
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <Icon className="size-3.5" />
              {tab.label}
            </button>
          )
        })}
      </div>

      {/* TAB 1: Library & Scan */}
      {activeTab === "library" ? (
        <div className="space-y-4">
          <div className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium">
                {isZh ? "壁纸扫描目录与上传" : "Wallpaper Folders & Upload"}
              </span>
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".mp4,.webm,.mkv,.mov,.avi,.gif,.png,.jpg,.jpeg,.webp,.avif,.mpkg,.pkg"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void handleUploadFile(f)
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? (
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <Upload className="mr-1.5 size-3.5" />
                  )}
                  {isZh ? "上传壁纸文件" : "Upload File"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={scanning}
                  onClick={() =>
                    void runScan(
                      settings.directories.length ? settings.directories : undefined
                    )
                  }
                >
                  <RefreshCw
                    className={cn("mr-1.5 size-3.5", scanning && "animate-spin")}
                  />
                  {isZh ? "重新扫描" : "Rescan"}
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {settings.directories.map((dir) => (
                <span
                  key={dir}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-foreground"
                >
                  <span className="truncate">{dir}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${dir}`}
                    onClick={() => handleRemoveDirectory(dir)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>

            <div className="flex gap-2">
              <Input
                value={newDirInput}
                onChange={(e) => setNewDirInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    handleAddDirectory()
                  }
                }}
                placeholder={
                  isZh
                    ? "输入服务器本地壁纸目录路径，例如 /home/user/Wallpapers"
                    : "Add local directory path, e.g. /home/user/Wallpapers"
                }
                className="h-8 text-xs font-mono"
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={handleAddDirectory}
              >
                <FolderPlus className="mr-1.5 size-3.5" />
                {isZh ? "添加目录" : "Add"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={isZh ? "搜索壁纸名称或分组…" : "Search wallpapers…"}
                className="h-8 pl-8 text-xs"
              />
            </div>
            <div className="flex flex-wrap gap-1">
              {(["all", "video", "image", "web", "scene"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKindFilter(k)}
                  className={cn(
                    "rounded-md border px-2.5 py-1 text-[11px] transition-colors",
                    kindFilter === k
                      ? "border-primary bg-primary/15 font-medium text-primary"
                      : "border-border bg-background text-muted-foreground hover:bg-muted"
                  )}
                >
                  {k === "all"
                    ? isZh
                      ? "全部"
                      : "All"
                    : k === "video"
                      ? isZh
                        ? "视频"
                        : "Video"
                      : k === "image"
                        ? isZh
                          ? "图片"
                          : "Image"
                        : k === "web"
                          ? isZh
                            ? "网页"
                            : "Web"
                          : isZh
                            ? "场景包"
                            : "Scene"}
                </button>
              ))}
            </div>
          </div>

          {scanResult && scanResult.categories.length > 1 ? (
            <div className="flex flex-wrap gap-1">
              <button
                type="button"
                onClick={() => setCategoryFilter("all")}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[11px]",
                  categoryFilter === "all"
                    ? "border-primary bg-primary/15 text-primary"
                    : "border-border bg-background text-muted-foreground hover:bg-muted"
                )}
              >
                {isZh
                  ? `全部分组 (${scanResult.items.length})`
                  : `All (${scanResult.items.length})`}
              </button>
              {scanResult.categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={cn(
                    "rounded-full border px-2.5 py-0.5 text-[11px]",
                    categoryFilter === cat
                      ? "border-primary bg-primary/15 text-primary"
                      : "border-border bg-background text-muted-foreground hover:bg-muted"
                  )}
                >
                  {cat}
                </button>
              ))}
            </div>
          ) : null}

          {scanning && !scanResult ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>{isZh ? "正在扫描壁纸目录…" : "Scanning wallpapers…"}</span>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-muted/20 p-8 text-center text-xs text-muted-foreground">
              <p className="font-medium text-foreground">
                {isZh ? "当前目录下暂无壁纸" : "No wallpapers found"}
              </p>
              <p className="mt-1">
                {isZh
                  ? "点击上方「上传壁纸文件」直接导入 MP4 / WebM / MKV / GIF / PNG / JPG / .mpkg / scene.pkg，或添加本地壁纸目录路径。"
                  : "Upload MP4, WebM, MKV, GIF, PNG, JPG, .mpkg, or scene.pkg files, or add a local folder above."}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {filteredItems.map((item) => {
                const isActive = settings.selectedId === item.id
                const inPlaylist = settings.playlist.includes(item.id)
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "group overflow-hidden rounded-xl border bg-background transition-all",
                      isActive
                        ? "border-primary ring-2 ring-primary/30"
                        : "border-border hover:border-primary/45"
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleApplyItem(item)}
                      className="relative block aspect-video w-full overflow-hidden bg-muted text-left"
                    >
                      <WallpaperThumb item={item} isZh={isZh} />
                      <div className="absolute left-2 top-2 flex flex-wrap gap-1">
                        <Badge
                          variant="secondary"
                          className="bg-background/85 text-[10px] backdrop-blur-sm"
                        >
                          {item.kind.toUpperCase()}
                        </Badge>
                        {item.container === "mpkg" || item.container === "pkg" ? (
                          <Badge
                            variant="outline"
                            className="bg-background/85 text-[10px] backdrop-blur-sm"
                          >
                            .{item.container}
                          </Badge>
                        ) : null}
                      </div>
                      {isActive ? (
                        <span className="absolute right-2 top-2 grid size-6 place-items-center rounded-full bg-primary text-primary-foreground shadow">
                          <Check className="size-3.5" />
                        </span>
                      ) : null}
                    </button>

                    <div className="space-y-2 p-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium" title={item.title}>
                          {item.title}
                        </p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {item.category} · {formatBytes(item.fileSize)}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant={isActive ? "default" : "secondary"}
                          onClick={() => handleApplyItem(item)}
                        >
                          <Play className="mr-1 size-3" />
                          {isActive
                            ? isZh
                              ? "使用中"
                              : "Active"
                            : isZh
                              ? "应用"
                              : "Apply"}
                        </Button>

                        <Button
                          type="button"
                          size="xs"
                          variant={inPlaylist ? "default" : "outline"}
                          title={
                            isZh ? "加入/移出轮播列表" : "Toggle in rotation playlist"
                          }
                          onClick={() => togglePlaylistItem(item.id)}
                        >
                          <ListMusic className="size-3" />
                        </Button>

                        {item.needsTranscode && scanResult?.ffmpegAvailable ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={transcodingId === item.id}
                            onClick={() => void handleManualTranscode(item)}
                            title={
                              isZh
                                ? "后台转码为浏览器原生 H.264 MP4 并永久缓存"
                                : "Background transcode to cached H.264 MP4"
                            }
                          >
                            {transcodingId === item.id ? (
                              <Loader2 className="mr-1 size-3 animate-spin" />
                            ) : (
                              <Wand2 className="mr-1 size-3" />
                            )}
                            MP4
                          </Button>
                        ) : null}

                        <div className="ml-auto flex items-center gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={async () => {
                              const ok = await copyAbsolutePath(item.path)
                              if (ok) {
                                setCopiedItemId(item.id)
                                setTimeout(() => {
                                  setCopiedItemId((cur) => (cur === item.id ? null : cur))
                                }, 1500)
                                toast.success(
                                  isZh ? "已复制壁纸绝对路径" : "Copied absolute path",
                                  { description: item.path }
                                )
                              } else {
                                toast.error(isZh ? "复制失败" : "Copy failed")
                              }
                            }}
                            title={
                              isZh
                                ? `复制绝对路径：${item.path}`
                                : `Copy absolute path: ${item.path}`
                            }
                            aria-label={
                              isZh
                                ? `复制 ${item.title} 的绝对路径`
                                : `Copy absolute path for ${item.title}`
                            }
                          >
                            {copiedItemId === item.id ? (
                              <Check className="mr-1 size-3 text-emerald-600" />
                            ) : (
                              <Copy className="mr-1 size-3" />
                            )}
                            {isZh ? "复制路径" : "Path"}
                          </Button>

                          {item.managed ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={deletingId === item.id}
                              onClick={() => void handleDeleteItem(item)}
                              className="text-destructive hover:bg-destructive/10"
                              title={isZh ? "删除已上传壁纸" : "Delete managed file"}
                            >
                              {deletingId === item.id ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : (
                                <Trash2 className="size-3" />
                              )}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      ) : null}

      {/* TAB 2: Visuals, Playback & 4K Transcode Cache */}
      {activeTab === "visuals" ? (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <p className="text-xs font-semibold">
                {isZh ? "构图与变换" : "Framing & Transform"}
              </p>

              <div className="space-y-1.5">
                <span className="text-xs text-muted-foreground">
                  {isZh ? "填充方式" : "Fit Mode"}
                </span>
                <div className="grid grid-cols-3 gap-1.5">
                  {(["cover", "contain", "fill"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() =>
                        updateWallpaperSettings({ fitMode: mode }, { immediate: true })
                      }
                      className={cn(
                        "rounded-md border py-1.5 text-xs transition-colors",
                        settings.fitMode === mode
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      )}
                    >
                      {mode === "cover"
                        ? isZh
                          ? "铺满裁剪"
                          : "Cover"
                        : mode === "contain"
                          ? isZh
                            ? "完整居中"
                            : "Contain"
                          : isZh
                            ? "拉伸填充"
                            : "Fill"}
                    </button>
                  ))}
                </div>
              </div>

              <SliderRow
                label={isZh ? "画面缩放" : "Zoom"}
                valueLabel={`${Math.round(settings.zoom * 100)}%`}
                value={settings.zoom}
                min={0.5}
                max={2.5}
                step={0.05}
                onChange={(zoom) => updateWallpaperSettings({ zoom })}
              />
              <SliderRow
                label={isZh ? "水平偏移 X" : "Pan X"}
                valueLabel={`${Math.round(settings.panX)}%`}
                value={settings.panX}
                min={0}
                max={100}
                step={1}
                onChange={(panX) => updateWallpaperSettings({ panX })}
              />
              <SliderRow
                label={isZh ? "垂直偏移 Y" : "Pan Y"}
                valueLabel={`${Math.round(settings.panY)}%`}
                value={settings.panY}
                min={0}
                max={100}
                step={1}
                onChange={(panY) => updateWallpaperSettings({ panY })}
              />

              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-xs">
                <span>{isZh ? "水平镜像翻转" : "Flip Horizontal"}</span>
                <Switch
                  className="border-border/80"
                  checked={settings.flipX}
                  onCheckedChange={(flipX) =>
                    updateWallpaperSettings({ flipX }, { immediate: true })
                  }
                />
              </div>
              <div className="flex items-center justify-between text-xs">
                <span>{isZh ? "垂直镜像翻转" : "Flip Vertical"}</span>
                <Switch
                  className="border-border/80"
                  checked={settings.flipY}
                  onCheckedChange={(flipY) =>
                    updateWallpaperSettings({ flipY }, { immediate: true })
                  }
                />
              </div>
            </div>

            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <p className="text-xs font-semibold">
                {isZh ? "色彩滤镜与播放控制" : "Filters & Playback"}
              </p>

              <SliderRow
                label={isZh ? "壁纸背景模糊（GPU 友好）" : "Wallpaper Blur"}
                valueLabel={`${settings.blurGlobal} px`}
                value={settings.blurGlobal}
                min={0}
                max={48}
                step={1}
                onChange={(blurGlobal) => updateWallpaperSettings({ blurGlobal })}
              />
              <SliderRow
                label={isZh ? "亮度" : "Brightness"}
                valueLabel={`${Math.round(settings.brightness * 100)}%`}
                value={settings.brightness}
                min={0.2}
                max={2.0}
                step={0.05}
                onChange={(brightness) => updateWallpaperSettings({ brightness })}
              />
              <SliderRow
                label={isZh ? "饱和度" : "Saturation"}
                valueLabel={`${Math.round(settings.saturation * 100)}%`}
                value={settings.saturation}
                min={0}
                max={2.0}
                step={0.05}
                onChange={(saturation) => updateWallpaperSettings({ saturation })}
              />
              <SliderRow
                label={isZh ? "播放倍速" : "Playback Speed"}
                valueLabel={`${settings.playbackRate.toFixed(2)}x`}
                value={settings.playbackRate}
                min={0.25}
                max={2.5}
                step={0.05}
                onChange={(playbackRate) =>
                  updateWallpaperSettings({ playbackRate })
                }
              />

              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-xs">
                <span className="inline-flex items-center gap-1.5">
                  {settings.muted ? (
                    <VolumeX className="size-3.5 text-muted-foreground" />
                  ) : (
                    <Volume2 className="size-3.5 text-primary" />
                  )}
                  {isZh ? "静音播放" : "Mute Audio"}
                </span>
                <Switch
                  className="border-border/80"
                  checked={settings.muted}
                  onCheckedChange={(muted) =>
                    updateWallpaperSettings({ muted }, { immediate: true })
                  }
                />
              </div>

              {!settings.muted ? (
                <SliderRow
                  label={isZh ? "音量" : "Volume"}
                  valueLabel={`${Math.round(settings.volume * 100)}%`}
                  value={settings.volume}
                  min={0}
                  max={1}
                  step={0.02}
                  onChange={(volume) => updateWallpaperSettings({ volume })}
                />
              ) : null}

              <div className="flex items-center justify-between text-xs">
                <span>
                  {isZh ? "标签页不可见时自动暂停省电" : "Pause when tab hidden"}
                </span>
                <Switch
                  className="border-border/80"
                  checked={settings.pauseWhenHidden}
                  onCheckedChange={(pauseWhenHidden) =>
                    updateWallpaperSettings({ pauseWhenHidden }, { immediate: true })
                  }
                />
              </div>

              {selectedItem?.audioEntries && selectedItem.audioEntries.length > 0 ? (
                <div className="space-y-1 border-t border-border/60 pt-2">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {isZh ? "内嵌音轨 (.mpkg)" : "Embedded Audio Track"}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        updateWallpaperSettings(
                          { activeAudioEntry: null },
                          { immediate: true }
                        )
                      }
                      className={cn(
                        "rounded border px-2 py-0.5 text-[11px]",
                        !settings.activeAudioEntry
                          ? "border-primary bg-primary/15 text-primary"
                          : "border-border bg-background text-muted-foreground"
                      )}
                    >
                      {isZh ? "关闭音轨" : "None"}
                    </button>
                    {selectedItem.audioEntries.map((ae) => (
                      <button
                        key={ae}
                        type="button"
                        onClick={() =>
                          updateWallpaperSettings(
                            { activeAudioEntry: ae, muted: false },
                            { immediate: true }
                          )
                        }
                        className={cn(
                          "rounded border px-2 py-0.5 text-[11px]",
                          settings.activeAudioEntry === ae
                            ? "border-primary bg-primary/15 text-primary"
                            : "border-border bg-background text-muted-foreground"
                        )}
                      >
                        {ae}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {/* 4K Auto-Downscale & Persistent Transcode Cache Card */}
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold">
                <HardDrive className="size-3.5 text-primary" />
                <span>
                  {isZh
                    ? "4K 自动降档与持久化转码缓存（刷新绝不重转）"
                    : "4K Auto-Downscale & Persistent Transcode Cache"}
                </span>
              </div>
              {cacheStats ? (
                <Badge variant="outline" className="font-mono text-[10px]">
                  {cacheStats.transcodeFiles} MP4 ·{" "}
                  {formatBytes(
                    cacheStats.transcodeBytes +
                      cacheStats.sceneCacheBytes +
                      cacheStats.thumbBytes
                  )}
                </Badge>
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="font-medium">
                  {isZh
                    ? "≥4K 视频首次自动后台降档至 1080p"
                    : "Auto-downscale ≥4K videos to 1080p in background"}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {isZh
                    ? "在宿主后台独立线程完成一次转码并落盘（LRU 512MB）；浏览器刷新、切页或重连均不中断，第二次起 0ms 直接命中缓存。"
                    : "Transcodes once in a detached server task (LRU 512MB); survives browser refresh and loads from disk in 0ms thereafter."}
                </p>
              </div>
              <Switch
                className="border-border/80"
                checked={settings.autoDownscale4k}
                onCheckedChange={(autoDownscale4k) =>
                  updateWallpaperSettings({ autoDownscale4k }, { immediate: true })
                }
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="text-[11px] text-muted-foreground">
                  {isZh ? "分辨率上限" : "Max Resolution Width"}
                </span>
                <div className="flex flex-wrap gap-1">
                  {(
                    [
                      [0, isZh ? "自动" : "Auto"],
                      [1920, "1080p"],
                      [1280, "720p"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() =>
                        updateWallpaperSettings({ resMax: val }, { immediate: true })
                      }
                      className={cn(
                        "rounded-md border px-2.5 py-1 text-[11px]",
                        settings.resMax === val
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="text-[11px] text-muted-foreground">
                  {isZh ? "帧率上限（省电）" : "FPS Cap"}
                </span>
                <div className="flex flex-wrap gap-1">
                  {([0, 24, 30, 48, 60] as const).map((val) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() =>
                        updateWallpaperSettings({ fpsCap: val }, { immediate: true })
                      }
                      className={cn(
                        "rounded-md border px-2.5 py-1 text-[11px]",
                        settings.fpsCap === val
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      )}
                    >
                      {val === 0 ? (isZh ? "原始" : "Original") : `${val} fps`}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="space-y-2 border-t border-border/60 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">
                  {cacheStats
                    ? isZh
                      ? `转码 ${cacheStats.transcodeFiles} 个 (${formatBytes(cacheStats.transcodeBytes)}) · 场景 ${cacheStats.sceneCacheFiles} 个 (${formatBytes(cacheStats.sceneCacheBytes)}) · 缩略图 ${cacheStats.thumbFiles} 个 (${formatBytes(cacheStats.thumbBytes)})`
                      : `Transcodes: ${cacheStats.transcodeFiles} (${formatBytes(cacheStats.transcodeBytes)}) · Scene: ${cacheStats.sceneCacheFiles} · Thumbs: ${cacheStats.thumbFiles}`
                    : isZh
                      ? "缓存上限：最多 12 个转码产物 / 512 MB 自动 LRU 回收"
                      : "LRU cap: 12 transcoded videos / 512 MB"}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      setShowCacheManager((v) => !v)
                      void loadCacheStats()
                    }}
                  >
                    {showCacheManager
                      ? isZh
                        ? "收起明细"
                        : "Hide Items"
                      : isZh
                        ? `逐项清理 (${cacheEntries.length})`
                        : `Manage Items (${cacheEntries.length})`}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={clearingCache}
                    onClick={() => void handleClearCache("transcoded")}
                  >
                    {isZh ? "只清转码" : "Clear Transcodes"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={clearingCache}
                    onClick={() => void handleClearCache("all")}
                  >
                    {clearingCache ? (
                      <Loader2 className="mr-1 size-3 animate-spin" />
                    ) : (
                      <Trash2 className="mr-1 size-3" />
                    )}
                    {isZh ? "清空全部" : "Clear All"}
                  </Button>
                </div>
              </div>

              {showCacheManager ? (
                <div className="max-h-52 space-y-1 overflow-y-auto rounded-md border border-border/60 bg-background/70 p-2">
                  {cacheEntries.length === 0 ? (
                    <p className="py-3 text-center text-[11px] text-muted-foreground">
                      {isZh ? "暂无缓存文件" : "No cached files"}
                    </p>
                  ) : (
                    cacheEntries.map((entry) => {
                      const k = `${entry.bucket}:${entry.fileName}`
                      const busy = deletingCacheKey === k
                      return (
                        <div
                          key={k}
                          className="flex items-center justify-between gap-2 rounded border border-border/50 bg-card px-2 py-1 text-[11px]"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium">{entry.title}</p>
                            <p className="text-[10px] text-muted-foreground">
                              {entry.bucket === "transcoded"
                                ? isZh
                                  ? "转码 MP4"
                                  : "Transcoded"
                                : entry.bucket === "scene"
                                  ? isZh
                                    ? "场景提取"
                                    : "Scene"
                                  : isZh
                                    ? "缩略图"
                                    : "Thumb"}{" "}
                              · {formatBytes(entry.bytes)}
                            </p>
                          </div>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            className="h-6 px-1.5 text-destructive hover:bg-destructive/10"
                            onClick={() => void handleDeleteCacheEntry(entry)}
                          >
                            {busy ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              <Trash2 className="size-3" />
                            )}
                          </Button>
                        </div>
                      )
                    })
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 3: Surface Unify, Frosted Glass & Per-Area Visibility */}
      {activeTab === "frosted" ? (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <p className="text-xs font-semibold">
                {isZh ? "界面统一与色调雾罩" : "Surface Unify & Fog Veil"}
              </p>

              <div className="flex items-center justify-between text-xs">
                <div>
                  <p className="font-medium">
                    {isZh ? "统一虚化（推荐 / 省 GPU）" : "Unified Backdrop Blur"}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {isZh
                      ? "对整张壁纸统一施加模糊 + 半透明表面，避免多块 backdrop-filter 撕裂与移动端掉帧"
                      : "Blurs the wallpaper layer once instead of stacking heavy per-card backdrop filters"}
                  </p>
                </div>
                <Switch
                  className="border-border/80"
                  checked={settings.blurUnified}
                  onCheckedChange={(blurUnified) =>
                    updateWallpaperSettings({ blurUnified }, { immediate: true })
                  }
                />
              </div>

              <div className="flex items-center justify-between text-xs">
                <div>
                  <p className="font-medium">
                    {isZh ? "悬浮毛玻璃界面" : "Floating Translucent Surfaces"}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {isZh
                      ? "让主内容区与卡片呈现半透明效果，透出动态壁纸"
                      : "Make panels and cards translucent over the live wallpaper"}
                  </p>
                </div>
                <Switch
                  className="border-border/80"
                  checked={settings.floatingCards}
                  onCheckedChange={(floatingCards) =>
                    updateWallpaperSettings({ floatingCards }, { immediate: true })
                  }
                />
              </div>

              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-xs">
                <div>
                  <p className="font-medium">
                    {isZh ? "统一色调雾罩" : "Unified Color Fog"}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {isZh
                      ? "在壁纸上层叠加均匀纯色雾罩，使全屏表面色调协调一致"
                      : "Soft uniform color mist across the wallpaper layer"}
                  </p>
                </div>
                <Switch
                  className="border-border/80"
                  checked={settings.fogEnabled}
                  onCheckedChange={(fogEnabled) =>
                    updateWallpaperSettings({ fogEnabled }, { immediate: true })
                  }
                />
              </div>

              {settings.fogEnabled ? (
                <div className="space-y-2 rounded-md border border-border/60 bg-background/60 p-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span>{isZh ? "雾罩颜色" : "Fog Color"}</span>
                    <div className="flex items-center gap-2">
                      <input
                        type="color"
                        value={settings.fogColor || "#ffffff"}
                        onChange={(e) =>
                          updateWallpaperSettings({ fogColor: e.target.value })
                        }
                        className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent"
                      />
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {settings.fogColor}
                      </span>
                    </div>
                  </div>
                  <SliderRow
                    label={isZh ? "雾罩浓度" : "Fog Opacity"}
                    valueLabel={`${Math.round(settings.fogOpacity * 100)}%`}
                    value={settings.fogOpacity}
                    min={0}
                    max={0.75}
                    step={0.02}
                    onChange={(fogOpacity) =>
                      updateWallpaperSettings({ fogOpacity })
                    }
                  />
                </div>
              ) : null}

              <SliderRow
                label={isZh ? "界面面板不透明度" : "Surface Opacity"}
                valueLabel={`${Math.round(settings.surfaceOpacity * 100)}%`}
                value={settings.surfaceOpacity}
                min={0.15}
                max={1.0}
                step={0.02}
                onChange={(surfaceOpacity) =>
                  updateWallpaperSettings({ surfaceOpacity })
                }
              />

              <SliderRow
                label={isZh ? "背景压暗遮罩（提升文字可读性）" : "Background Dim Scrim"}
                valueLabel={`${Math.round(settings.dimOpacity * 100)}%`}
                value={settings.dimOpacity}
                min={0}
                max={0.85}
                step={0.02}
                onChange={(dimOpacity) => updateWallpaperSettings({ dimOpacity })}
              />

              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-xs">
                <span>{isZh ? "指针跟随微光" : "Pointer Radial Glow"}</span>
                <Switch
                  className="border-border/80"
                  checked={settings.mouseGlow}
                  onCheckedChange={(mouseGlow) =>
                    updateWallpaperSettings({ mouseGlow }, { immediate: true })
                  }
                />
              </div>
            </div>

            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold">
                  {isZh ? "分区透出壁纸与独立虚化" : "Per-Area Visibility & Blur"}
                </p>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    updateWallpaperSettings(
                      {
                        blurGlobal: DEFAULT_WALLPAPER_SETTINGS.blurGlobal,
                        blurSidebar: DEFAULT_WALLPAPER_SETTINGS.blurSidebar,
                        blurHeader: DEFAULT_WALLPAPER_SETTINGS.blurHeader,
                        blurChatCard: DEFAULT_WALLPAPER_SETTINGS.blurChatCard,
                        blurModal: DEFAULT_WALLPAPER_SETTINGS.blurModal,
                        blurUnified: true,
                        fogEnabled: false,
                        fogOpacity: DEFAULT_WALLPAPER_SETTINGS.fogOpacity,
                        showSidebarWp: true,
                        showHeaderWp: true,
                        showChatWp: true,
                        surfaceOpacity: DEFAULT_WALLPAPER_SETTINGS.surfaceOpacity,
                        dimOpacity: DEFAULT_WALLPAPER_SETTINGS.dimOpacity,
                        brightness: DEFAULT_WALLPAPER_SETTINGS.brightness,
                        saturation: DEFAULT_WALLPAPER_SETTINGS.saturation,
                        zoom: DEFAULT_WALLPAPER_SETTINGS.zoom,
                        panX: DEFAULT_WALLPAPER_SETTINGS.panX,
                        panY: DEFAULT_WALLPAPER_SETTINGS.panY,
                        flipX: false,
                        flipY: false,
                      },
                      { immediate: true }
                    )
                  }
                >
                  <RotateCcw className="mr-1 size-3" />
                  {isZh ? "恢复默认" : "Reset"}
                </Button>
              </div>

              <div className="space-y-2 rounded-md border border-border/60 bg-background/50 p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span>{isZh ? "左侧边栏透出壁纸" : "Show behind Sidebar"}</span>
                  <Switch
                    className="border-border/80"
                    checked={settings.showSidebarWp}
                    onCheckedChange={(showSidebarWp) =>
                      updateWallpaperSettings({ showSidebarWp }, { immediate: true })
                    }
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span>{isZh ? "顶栏透出壁纸" : "Show behind Header"}</span>
                  <Switch
                    className="border-border/80"
                    checked={settings.showHeaderWp}
                    onCheckedChange={(showHeaderWp) =>
                      updateWallpaperSettings({ showHeaderWp }, { immediate: true })
                    }
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span>{isZh ? "主内容与卡片透出壁纸" : "Show behind Cards"}</span>
                  <Switch
                    className="border-border/80"
                    checked={settings.showChatWp}
                    onCheckedChange={(showChatWp) =>
                      updateWallpaperSettings({ showChatWp }, { immediate: true })
                    }
                  />
                </div>
              </div>

              {settings.blurUnified ? (
                <SliderRow
                  label={isZh ? "统一背景虚化半径" : "Unified Blur Radius"}
                  valueLabel={`${settings.blurGlobal} px`}
                  value={settings.blurGlobal}
                  min={0}
                  max={48}
                  step={1}
                  onChange={(blurGlobal) => updateWallpaperSettings({ blurGlobal })}
                />
              ) : (
                <>
                  <SliderRow
                    label={isZh ? "侧边栏模糊" : "Sidebar Blur"}
                    valueLabel={`${settings.blurSidebar} px`}
                    value={settings.blurSidebar}
                    min={0}
                    max={48}
                    step={1}
                    onChange={(blurSidebar) =>
                      updateWallpaperSettings({ blurSidebar })
                    }
                  />
                  <SliderRow
                    label={isZh ? "顶栏模糊" : "Header Blur"}
                    valueLabel={`${settings.blurHeader} px`}
                    value={settings.blurHeader}
                    min={0}
                    max={48}
                    step={1}
                    onChange={(blurHeader) =>
                      updateWallpaperSettings({ blurHeader })
                    }
                  />
                  <SliderRow
                    label={isZh ? "对话与卡片模糊" : "Card Blur"}
                    valueLabel={`${settings.blurChatCard} px`}
                    value={settings.blurChatCard}
                    min={0}
                    max={48}
                    step={1}
                    onChange={(blurChatCard) =>
                      updateWallpaperSettings({ blurChatCard })
                    }
                  />
                </>
              )}

              <SliderRow
                label={isZh ? "弹窗与浮层模糊" : "Dialog / Popover Blur"}
                valueLabel={`${settings.blurModal} px`}
                value={settings.blurModal}
                min={0}
                max={48}
                step={1}
                onChange={(blurModal) => updateWallpaperSettings({ blurModal })}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 4: Presets & Auto-Rotation */}
      {activeTab === "presets" ? (
        <div className="space-y-4">
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex items-center justify-between text-xs">
              <div>
                <p className="font-semibold">
                  {isZh ? "定时自动轮播壁纸" : "Automatic Wallpaper Rotation"}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {settings.playlist.length > 0
                    ? isZh
                      ? `当前轮播池：已勾选 ${settings.playlist.length} 张壁纸`
                      : `Rotation playlist: ${settings.playlist.length} selected items`
                    : isZh
                      ? "未勾选轮播清单时，默认在全部扫描壁纸中顺序切换"
                      : "When playlist is empty, cycles through all scanned wallpapers"}
                </p>
              </div>
              <Switch
                className="border-border/80"
                checked={settings.rotationEnabled}
                onCheckedChange={(rotationEnabled) =>
                  updateWallpaperSettings({ rotationEnabled }, { immediate: true })
                }
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {[5, 15, 30, 60, 120].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() =>
                    updateWallpaperSettings(
                      { rotationMinutes: mins },
                      { immediate: true }
                    )
                  }
                  className={cn(
                    "rounded-md border px-2.5 py-1 text-xs transition-colors",
                    settings.rotationMinutes === mins
                      ? "border-primary bg-primary/15 font-medium text-primary"
                      : "border-border bg-background text-muted-foreground hover:bg-muted"
                  )}
                >
                  {isZh ? `每 ${mins} 分钟` : `${mins}m`}
                </button>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="ml-auto"
                onClick={handleRotateNext}
              >
                <Shuffle className="mr-1.5 size-3.5" />
                {isZh ? "立即切换下一张" : "Next Now"}
              </Button>
            </div>
          </div>

          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
            <p className="text-xs font-semibold">
              {isZh ? "收藏外观与壁纸预设" : "Saved Wallpaper Presets"}
            </p>
            <div className="flex gap-2">
              <Input
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    handleSavePreset()
                  }
                }}
                placeholder={
                  isZh
                    ? "输入预设名称（保存当前壁纸 + 统一虚化/雾罩/亮度/缩放）"
                    : "Preset name (captures current wallpaper & glass settings)"
                }
                className="h-8 text-xs"
              />
              <Button type="button" size="sm" onClick={handleSavePreset}>
                <Save className="mr-1.5 size-3.5" />
                {isZh ? "保存当前" : "Save Current"}
              </Button>
            </div>

            {settings.presets.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                {isZh ? "暂无已保存预设" : "No presets saved yet"}
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {settings.presets.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium">{p.name}</p>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {p.selectedTitle ?? (isZh ? "仅视觉参数" : "Visual settings")} ·{" "}
                        {Math.round(p.surfaceOpacity * 100)}%
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        onClick={() => handleApplyPreset(p)}
                      >
                        {isZh ? "应用" : "Apply"}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => handleDeletePreset(p.id)}
                        className="text-destructive"
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {/* TAB 5: Engine Mode */}
      {activeTab === "engine" ? (
        <div className="space-y-3 text-xs">
          <div className="rounded-lg border border-primary/40 bg-primary/5 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground">
                {isZh
                  ? "内置 Rust 原生壁纸引擎（推荐 / 当前生效）"
                  : "Native Rust Engine (Active)"}
              </span>
              <Badge variant="default" className="text-[10px]">
                {isZh ? "内置零依赖 · 全端同步" : "Built-in · Synced"}
              </Badge>
            </div>
            <p className="mt-1.5 leading-relaxed text-muted-foreground">
              {isZh
                ? "直接编译进 codeg-server（Rust）：支持 MP4/WebM/MKV/MOV/AVI、GIF/PNG/JPG/WebP/AVIF、.mpkg 与 scene.pkg 内嵌 TEX 视频/主图解包、HTML 网页壁纸、HTTP 206 Range 零拷贝流式播放、ffprobe 编码探测、≥4K 首次后台持久转码缓存（刷新绝不重转，LRU 512MB）、统一虚化与雾罩、多端实时同步。"
                : "Compiled directly into codeg-server (Rust): supports MP4/WebM/MKV/MOV/AVI, GIF/PNG/JPG/WebP/AVIF, .mpkg & scene.pkg TEX video/frame carving, HTML web wallpapers, HTTP 206 streaming, ffprobe codec gating, persistent 4K background transcoding cache, unified blur/fog, and cross-device SQLite sync."}
            </p>
          </div>

          <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">
                {isZh
                  ? "可选：外部 WebGL 场景壁纸插件"
                  : "Optional: External WebGL Scene Plugin"}
              </span>
              <Badge
                variant={externalAvailable ? "secondary" : "outline"}
                className="text-[10px]"
              >
                {externalAvailable === null
                  ? isZh
                    ? "检测中…"
                    : "Probing…"
                  : externalAvailable
                    ? isZh
                      ? "已挂载"
                      : "Mounted"
                    : isZh
                      ? "未挂载"
                      : "Not Mounted"}
              </Badge>
            </div>
            <p className="leading-relaxed text-muted-foreground">
              {isZh
                ? "如果你需要渲染复杂的 Wallpaper Engine 3D/粒子 scene.pkg 实时着色器场景，可在宿主环境变量中设置 CODEG_WALLPAPER_PLUGIN_DIR 指向兼容的外部插件目录，然后在此切换。"
                : "If you need full WebGL scene.pkg shader particle rendering, set CODEG_WALLPAPER_PLUGIN_DIR in your host env and switch here."}
            </p>
            {externalAvailable ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  updateWallpaperSettings(
                    { engineMode: "external", enabled: true },
                    { immediate: true }
                  )
                }
              >
                <Plug className="mr-1.5 size-3.5" />
                {isZh ? "切换到外部插件模式" : "Switch to External Plugin"}
              </Button>
            ) : null}
          </div>

          {/* Bounded Wallpaper Diagnostic & Error Log Panel */}
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-foreground">
                <Bug className="size-4 text-primary" />
                <span>
                  {isZh
                    ? "壁纸渲染报错日志（环形限量缓存，不占内存）"
                    : "Wallpaper Error Logs (Bounded Ring Buffer)"}
                </span>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {errorLogs
                    ? `${errorLogs.count}/${errorLogs.maxEntries} · ${formatBytes(errorLogs.diskBytes)}/${formatBytes(errorLogs.maxDiskBytes)}`
                    : "0/200 · 0 B/256 KB"}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loadingLogs}
                  onClick={() => void loadErrorLogs()}
                >
                  <RefreshCw className={cn("mr-1 size-3", loadingLogs && "animate-spin")} />
                  {isZh ? "刷新" : "Refresh"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => void handleManualReportSnapshot()}
                >
                  <AlertCircle className="mr-1 size-3" />
                  {isZh ? "上报当前异常" : "Report Active Issue"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    window.open("/api/custom/wallpaper-logs/export?format=txt", "_blank")
                  }}
                >
                  <Download className="mr-1 size-3" />
                  {isZh ? "导出日志 (.txt)" : "Export .txt"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    window.open("/api/custom/wallpaper-logs/export?format=json", "_blank")
                  }}
                >
                  <Download className="mr-1 size-3" />
                  JSON
                </Button>
                {errorLogs && errorLogs.count > 0 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="text-destructive hover:bg-destructive/10"
                    onClick={() => void handleClearErrorLogs()}
                  >
                    <Trash2 className="mr-1 size-3" />
                    {isZh ? "清空" : "Clear"}
                  </Button>
                ) : null}
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {isZh
                ? "自动捕获 WebGL 场景渲染器（/webloader/）、视频解码与后台转码的报错，相同错误 5 秒内自动去重合并；内存中最多保留 200 条、磁盘上限 256 KB，超出自动覆盖最旧记录，绝不无限增长占用内存。"
                : "Automatically captures WebGL scene (/webloader/), video decode, and transcode errors with 5s deduplication. Strictly bounded to 200 entries / 256 KB on disk with ring eviction."}
            </p>

            {!errorLogs || errorLogs.entries.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/70 bg-background/50 py-5 text-center text-[11px] text-muted-foreground">
                {isZh
                  ? "暂无壁纸报错记录。若某张壁纸无法渲染，切回后可点击「上报当前异常」或直接「导出日志」。"
                  : "No wallpaper errors recorded yet."}
              </div>
            ) : (
              <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-md border border-border/60 bg-background/70 p-2">
                {[...errorLogs.entries].reverse().map((log) => (
                  <div
                    key={log.id}
                    className="space-y-0.5 rounded border border-border/60 bg-card p-2 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={log.level === "error" ? "destructive" : "secondary"}
                          className="text-[9px] uppercase"
                        >
                          {log.level}
                        </Badge>
                        <span className="font-mono font-medium text-foreground">
                          {log.source}/{log.code}
                        </span>
                        {log.count > 1 ? (
                          <Badge variant="outline" className="font-mono text-[9px]">
                            x{log.count}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {new Date(log.lastSeenAt || log.createdAt).toLocaleString()}
                      </span>
                    </div>
                    {log.wallpaperTitle || log.wallpaperPath ? (
                      <p className="truncate font-mono text-[10px] text-muted-foreground">
                        {log.wallpaperTitle ? `${log.wallpaperTitle} · ` : ""}
                        {log.wallpaperPath || ""}
                      </p>
                    ) : null}
                    <p className="break-all text-foreground/90">{log.message}</p>
                    {log.detail ? (
                      <p className="line-clamp-2 break-all font-mono text-[10px] text-muted-foreground">
                        {log.detail}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function WallpaperSettings() {
  return <WallpaperEngineEmbedded />
}
