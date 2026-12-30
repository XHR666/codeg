"use client"

import {
  getWallpaperSettings,
  saveWallpaperSettings,
  type WallpaperProbeResult,
  type WallpaperSettings,
  type WallpaperTranscodeJob,
} from "@/lib/api"
import { getTransport } from "@/lib/transport"

export const WALLPAPER_SETTINGS_UPDATED_EVENT = "wallpaper://settings-updated"

const LOCAL_CACHE_KEY = "codeg.native-wallpaper.v2"

export const DEFAULT_WALLPAPER_SETTINGS: WallpaperSettings = {
  enabled: false,
  engineMode: "native",
  directories: [],
  selectedId: null,
  selectedPath: null,
  selectedKind: null,
  selectedEntry: null,
  selectedPreviewEntry: null,
  selectedWebUrl: null,
  selectedTitle: null,
  blurGlobal: 6,
  blurSidebar: 14,
  blurHeader: 12,
  blurChatCard: 10,
  blurModal: 18,
  blurUnified: true,
  fogEnabled: false,
  fogColor: "#ffffff",
  fogOpacity: 0.16,
  showSidebarWp: true,
  showHeaderWp: true,
  showChatWp: true,
  surfaceOpacity: 0.78,
  dimOpacity: 0.18,
  floatingCards: true,
  brightness: 1.0,
  saturation: 1.0,
  zoom: 1.0,
  panX: 50,
  panY: 50,
  flipX: false,
  flipY: false,
  fitMode: "cover",
  mouseGlow: false,
  muted: true,
  volume: 0.5,
  playbackRate: 1.0,
  pauseWhenHidden: true,
  autoDownscale4k: true,
  resMax: 0,
  fpsCap: 0,
  rotationEnabled: false,
  rotationMinutes: 15,
  sceneFpsCap: 30,
  activeAudioEntry: null,
  playlist: [],
  presets: [],
}

export interface WallpaperStoreState {
  settings: WallpaperSettings
  loaded: boolean
  saving: boolean
  error: string | null
}

const listeners = new Set<() => void>()
let saveTimer: ReturnType<typeof setTimeout> | null = null
let loadPromise: Promise<WallpaperSettings> | null = null
let crossDeviceSyncWired = false

function readCachedSettings(): WallpaperSettings {
  if (typeof window === "undefined") return DEFAULT_WALLPAPER_SETTINGS
  try {
    const raw = window.localStorage.getItem(LOCAL_CACHE_KEY)
    if (!raw) return DEFAULT_WALLPAPER_SETTINGS
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object") {
      return { ...DEFAULT_WALLPAPER_SETTINGS, ...parsed }
    }
  } catch {
    // ignore corrupted local cache
  }
  return DEFAULT_WALLPAPER_SETTINGS
}

function writeCachedSettings(settings: WallpaperSettings) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(settings))
  } catch {
    // ignore quota errors
  }
}

let snapshot: WallpaperStoreState = {
  settings: readCachedSettings(),
  loaded: false,
  saving: false,
  error: null,
}

function notify() {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeWallpaperStore(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function getWallpaperStoreSnapshot(): WallpaperStoreState {
  return snapshot
}

export function applyWallpaperCssVars(settings: WallpaperSettings): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  const hasMedia = Boolean(settings.selectedPath || settings.selectedWebUrl)
  const nativeActive =
    settings.enabled && settings.engineMode === "native" && hasMedia

  if (nativeActive) {
    root.setAttribute("data-wallpaper-engine", "on")
    if (settings.floatingCards) {
      root.setAttribute("data-wallpaper-floating", "on")
    } else {
      root.removeAttribute("data-wallpaper-floating")
    }
    root.setAttribute("data-wp-unified", settings.blurUnified ? "on" : "off")
    root.setAttribute("data-wp-sidebar", settings.showSidebarWp ? "on" : "off")
    root.setAttribute("data-wp-header", settings.showHeaderWp ? "on" : "off")
    root.setAttribute("data-wp-chat", settings.showChatWp ? "on" : "off")

    root.style.setProperty("--wp-blur-global", `${settings.blurGlobal}px`)
    root.style.setProperty("--wp-blur-sidebar", `${settings.blurSidebar}px`)
    root.style.setProperty("--wp-blur-header", `${settings.blurHeader}px`)
    root.style.setProperty("--wp-blur-chat-card", `${settings.blurChatCard}px`)
    root.style.setProperty("--wp-blur-modal", `${settings.blurModal}px`)
    root.style.setProperty("--wp-surface-opacity", String(settings.surfaceOpacity))
    root.style.setProperty("--wp-dim-opacity", String(settings.dimOpacity))
  } else {
    root.removeAttribute("data-wallpaper-engine")
    root.removeAttribute("data-wallpaper-floating")
    root.removeAttribute("data-wp-unified")
    root.removeAttribute("data-wp-sidebar")
    root.removeAttribute("data-wp-header")
    root.removeAttribute("data-wp-chat")
  }
}

export function getClientWebToken(): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem("codeg_token")
  } catch {
    return null
  }
}

export function buildWallpaperStreamUrl(
  path: string,
  entry?: string | null,
  opts?: { raw?: boolean }
): string {
  const params = new URLSearchParams({ path })
  if (entry) params.set("entry", entry)
  if (opts?.raw) params.set("raw", "1")
  const token = getClientWebToken()
  if (token) params.set("token", token)
  return `/api/wallpaper/stream?${params.toString()}`
}

const RESOLVED_VIDEO_CACHE_KEY = "codeg.wp-resolved-video.v1"

function readResolvedCacheMap(): Record<string, string> {
  if (typeof window === "undefined") return {}
  try {
    const raw = window.localStorage.getItem(RESOLVED_VIDEO_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}

export function getCachedResolvedVideoPath(
  path: string,
  entry: string | null | undefined,
  resMax: number,
  fpsCap: number
): string | null {
  const key = `${path}|${entry ?? ""}|${resMax}|${fpsCap}`
  const map = readResolvedCacheMap()
  const val = map[key]
  return typeof val === "string" && val.length > 0 ? val : null
}

export function setCachedResolvedVideoPath(
  path: string,
  entry: string | null | undefined,
  resMax: number,
  fpsCap: number,
  cachedPath: string | null
): void {
  if (typeof window === "undefined") return
  try {
    const key = `${path}|${entry ?? ""}|${resMax}|${fpsCap}`
    const map = readResolvedCacheMap()
    if (!cachedPath) {
      delete map[key]
    } else {
      map[key] = cachedPath
      const keys = Object.keys(map)
      if (keys.length > 32) {
        for (const oldKey of keys.slice(0, keys.length - 32)) {
          delete map[oldKey]
        }
      }
    }
    window.localStorage.setItem(RESOLVED_VIDEO_CACHE_KEY, JSON.stringify(map))
  } catch {
    // ignore storage quota errors
  }
}

export interface WallpaperErrorReport {
  level?: "error" | "warn" | "info"
  source: "webloader" | "video" | "transcode" | "backdrop" | "scanner" | "manual"
  code: string
  message: string
  detail?: string
  wallpaperPath?: string | null
  wallpaperTitle?: string | null
  wallpaperKind?: string | null
}

export function reportWallpaperError(report: WallpaperErrorReport): void {
  if (typeof window === "undefined" || typeof fetch !== "function") return
  try {
    const payload = {
      level: report.level ?? "error",
      source: report.source,
      code: report.code,
      message: report.message,
      detail: report.detail,
      wallpaperPath: report.wallpaperPath ?? undefined,
      wallpaperTitle: report.wallpaperTitle ?? undefined,
      wallpaperKind: report.wallpaperKind ?? undefined,
      viewport: `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio || 1}`,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : undefined,
    }
    void fetch("/api/custom/wallpaper-logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => {})
  } catch {
    // never disrupt wallpaper playback on logging errors
  }
}

export function buildWallpaperThumbUrl(
  path: string,
  entry?: string | null
): string {
  const params = new URLSearchParams({ path })
  if (entry) params.set("entry", entry)
  const token = getClientWebToken()
  if (token) params.set("token", token)
  return `/api/wallpaper/thumb?${params.toString()}`
}

export function buildWallpaperWebUrl(webUrl: string): string {
  const token = getClientWebToken()
  if (!token) return webUrl
  const sep = webUrl.includes("?") ? "&" : "?"
  return `${webUrl}${sep}token=${encodeURIComponent(token)}`
}

export async function probeWallpaperMedia(
  path: string,
  entry?: string | null
): Promise<WallpaperProbeResult | null> {
  try {
    const params = new URLSearchParams({ path })
    if (entry) params.set("entry", entry)
    const token = getClientWebToken()
    const headers: Record<string, string> = {}
    if (token) {
      params.set("token", token)
      headers.Authorization = `Bearer ${token}`
    }
    const res = await fetch(`/api/wallpaper/probe?${params.toString()}`, {
      cache: "no-store",
      headers,
    })
    if (!res.ok) return null
    return (await res.json()) as WallpaperProbeResult
  } catch {
    return null
  }
}

export async function fetchWallpaperTranscodeStatus(
  key: string
): Promise<WallpaperTranscodeJob | null> {
  try {
    const params = new URLSearchParams({ key })
    const token = getClientWebToken()
    const headers: Record<string, string> = {}
    if (token) {
      params.set("token", token)
      headers.Authorization = `Bearer ${token}`
    }
    const res = await fetch(
      `/api/wallpaper/transcode_status?${params.toString()}`,
      { cache: "no-store", headers }
    )
    if (!res.ok) return null
    return (await res.json()) as WallpaperTranscodeJob
  } catch {
    return null
  }
}

/**
 * Keeps tablet / phone / desktop browsers strictly in sync with the server's
 * SQLite wallpaper state:
 * 1. Instant cross-device sync (<100ms) via WebSocket `wallpaper://settings-updated`.
 * 2. Focus / visibilitychange reconciliation + 60s safety fallback poll.
 */
function ensureCrossDeviceSyncWired() {
  if (crossDeviceSyncWired || typeof window === "undefined") return
  crossDeviceSyncWired = true
  const resync = () => {
    if (document.hidden || snapshot.saving || saveTimer) return
    void loadWallpaperSettings(true)
  }
  window.addEventListener("focus", resync)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) resync()
  })
  // Subscribe to real-time server WS broadcast when any device updates/clears wallpaper
  try {
    void getTransport()
      .subscribe<WallpaperSettings>(WALLPAPER_SETTINGS_UPDATED_EVENT, (remote) => {
        if (!remote || typeof remote !== "object" || snapshot.saving || saveTimer) {
          return
        }
        const merged: WallpaperSettings = {
          ...DEFAULT_WALLPAPER_SETTINGS,
          ...remote,
        }
        snapshot = {
          settings: merged,
          loaded: true,
          saving: false,
          error: null,
        }
        writeCachedSettings(merged)
        applyWallpaperCssVars(merged)
        notify()
      })
      .catch(() => {})
  } catch {
    // non-browser or transport unavailable
  }
  setInterval(resync, 60_000)
}

export async function loadWallpaperSettings(
  force = false
): Promise<WallpaperSettings> {
  ensureCrossDeviceSyncWired()
  if (snapshot.loaded && !force) {
    applyWallpaperCssVars(snapshot.settings)
    return snapshot.settings
  }
  if (loadPromise && !force) return loadPromise

  loadPromise = (async () => {
    try {
      const remote = await getWallpaperSettings()
      // Server SQLite is always authoritative (prevents stale per-device cache!)
      const merged: WallpaperSettings = {
        ...DEFAULT_WALLPAPER_SETTINGS,
        ...remote,
      }
      snapshot = {
        settings: merged,
        loaded: true,
        saving: false,
        error: null,
      }
      writeCachedSettings(merged)
      applyWallpaperCssVars(merged)
      notify()
      return merged
    } catch (err) {
      snapshot = {
        ...snapshot,
        loaded: true,
        error: err instanceof Error ? err.message : String(err),
      }
      applyWallpaperCssVars(snapshot.settings)
      notify()
      return snapshot.settings
    } finally {
      loadPromise = null
    }
  })()

  return loadPromise
}

export function updateWallpaperSettings(
  patch: Partial<WallpaperSettings>,
  opts?: { immediate?: boolean }
): WallpaperSettings {
  const next: WallpaperSettings = {
    ...snapshot.settings,
    ...patch,
  }
  snapshot = {
    ...snapshot,
    settings: next,
    saving: true,
    error: null,
  }
  writeCachedSettings(next)
  applyWallpaperCssVars(next)
  notify()

  const persist = async () => {
    try {
      const saved = await saveWallpaperSettings(snapshot.settings)
      const merged: WallpaperSettings = {
        ...DEFAULT_WALLPAPER_SETTINGS,
        ...saved,
      }
      snapshot = {
        settings: merged,
        loaded: true,
        saving: false,
        error: null,
      }
      writeCachedSettings(merged)
      applyWallpaperCssVars(merged)
      notify()
    } catch (err) {
      snapshot = {
        ...snapshot,
        saving: false,
        error: err instanceof Error ? err.message : String(err),
      }
      notify()
    }
  }

  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (opts?.immediate) {
    void persist()
  } else {
    saveTimer = setTimeout(() => {
      saveTimer = null
      void persist()
    }, 220)
  }

  return next
}
