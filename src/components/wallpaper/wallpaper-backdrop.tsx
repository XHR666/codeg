"use client"

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useLocale } from "next-intl"
import { Loader2 } from "lucide-react"
import { scanWallpapers, transcodeWallpaper } from "@/lib/api"
import {
  applyWallpaperCssVars,
  buildWallpaperStreamUrl,
  buildWallpaperWebUrl,
  fetchWallpaperTranscodeStatus,
  getCachedResolvedVideoPath,
  getWallpaperStoreSnapshot,
  loadWallpaperSettings,
  probeWallpaperMedia,
  reportWallpaperError,
  setCachedResolvedVideoPath,
  subscribeWallpaperStore,
  updateWallpaperSettings,
} from "@/lib/wallpaper-store"
import {
  ensureMpkgWallpaperLoaded,
  getMpkgHostState,
  setMpkgLocale,
  setMpkgWallpaperEnabled,
  subscribeMpkgHost,
} from "@/lib/mpkg-wallpaper-host"

interface TranscodeOverlayState {
  key: string
  progress: number
  reason: string
}

/**
 * Global Wallpaper Engine renderer & bootstrapper.
 *
 * - Default ("native"): renders directly from Codeg's Rust backend
 *   (`/api/wallpaper/stream` HTTP 206 Range, `/api/wallpaper/web` HTML scenes,
 *   built-in MIT `/webloader/` WebGL2 scene renderer via `&raw=1` verbatim
 *   container streaming, `ffprobe` + detached persistent 4K background
 *   transcoding cache that NEVER re-transcodes on refresh, zero preview-image
 *   flash on load/switch, and automatic bounded error reporting).
 * - Optional ("external"): lazily attaches an external plugin when explicitly
 *   selected by the user and configured via `CODEG_WALLPAPER_PLUGIN_DIR`.
 *   (Now Playing card has been removed from this Rust build.)
 */
export function WallpaperBackdrop() {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")
  const store = useSyncExternalStore(
    subscribeWallpaperStore,
    getWallpaperStoreSnapshot,
    getWallpaperStoreSnapshot
  )
  const host = useSyncExternalStore(
    subscribeMpkgHost,
    getMpkgHostState,
    getMpkgHostState
  )

  const settings = store.settings
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const sceneIframeRef = useRef<HTMLIFrameElement | null>(null)
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null)
  const [resolvedOverride, setResolvedOverride] = useState<{
    sourceKey: string
    url: string | null
    fromCache: boolean
  } | null>(null)
  const [transcodeOverlay, setTranscodeOverlay] =
    useState<TranscodeOverlayState | null>(null)
  const [builtinSceneAvailable, setBuiltinSceneAvailable] = useState(true)
  const [externalPluginMounted, setExternalPluginMounted] = useState(false)

  useEffect(() => {
    void loadWallpaperSettings()
  }, [])

  // Probe once whether built-in MIT WebGL scene renderer (/webloader/) or
  // optional external plugin is available on sidecar.
  useEffect(() => {
    let cancelled = false
    fetch("/sidecar/health", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          data: {
            mpwLoaded?: boolean
            builtinSceneRenderer?: boolean
          } | null
        ) => {
          if (cancelled) return
          if (typeof data?.builtinSceneRenderer === "boolean") {
            setBuiltinSceneAvailable(data.builtinSceneRenderer)
          }
          setExternalPluginMounted(Boolean(data?.mpwLoaded))
        }
      )
      .catch(() => {
        if (!cancelled) setExternalPluginMounted(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Keep CSS variables synced on every settings update
  useEffect(() => {
    applyWallpaperCssVars(settings)
  }, [settings])

  const useBuiltinSceneIframe =
    settings.enabled &&
    settings.engineMode === "native" &&
    settings.selectedKind === "scene" &&
    builtinSceneAvailable &&
    Boolean(settings.selectedPath) &&
    /\.(pkg|mpkg)$/i.test(settings.selectedPath || "")

  const autoRouteSceneToExternal =
    settings.enabled &&
    settings.engineMode === "native" &&
    settings.selectedKind === "scene" &&
    !useBuiltinSceneIframe &&
    externalPluginMounted

  const externalActive =
    settings.enabled &&
    (settings.engineMode === "external" || autoRouteSceneToExternal)

  // Synchronize optional external plugin mode
  useEffect(() => {
    setMpkgLocale(locale)
    if (externalActive) {
      setMpkgWallpaperEnabled(true)
      void ensureMpkgWallpaperLoaded(locale)
    } else if (host.status === "ready") {
      setMpkgWallpaperEnabled(false)
    }
  }, [locale, externalActive, host.status])

  const nativeActive =
    settings.enabled &&
    settings.engineMode === "native" &&
    !autoRouteSceneToExternal &&
    Boolean(settings.selectedPath || settings.selectedWebUrl)

  // Compute immediate frame-0 stream URL for video wallpapers (cached MP4 if
  // known, otherwise direct stream) so page refresh/switch NEVER flashes a
  // preview thumbnail while ffprobe completes.
  const mediaSourceKey = `${settings.selectedPath ?? ""}|${settings.selectedEntry ?? ""}|${settings.selectedKind ?? ""}|${settings.resMax}|${settings.fpsCap}`

  const immediateVideoUrl = useMemo(() => {
    if (
      !nativeActive ||
      useBuiltinSceneIframe ||
      !settings.selectedPath ||
      settings.selectedKind !== "video"
    ) {
      return null
    }
    const cachedPath = getCachedResolvedVideoPath(
      settings.selectedPath,
      settings.selectedEntry,
      settings.resMax,
      settings.fpsCap
    )
    if (cachedPath) {
      return {
        url: buildWallpaperStreamUrl(cachedPath, null),
        fromCache: true,
      }
    }
    return {
      url: buildWallpaperStreamUrl(settings.selectedPath, settings.selectedEntry),
      fromCache: false,
    }
  }, [
    nativeActive,
    useBuiltinSceneIframe,
    settings.selectedPath,
    settings.selectedEntry,
    settings.selectedKind,
    settings.resMax,
    settings.fpsCap,
  ])

  // Built-in MIT WebGL scene renderer URL — MUST stay above all early returns
  // (React Rules of Hooks) and MUST request &raw=1 so Rust streams the intact
  // PKGM/PKGV archive rather than carving an embedded .tex asset!
  const builtinSceneIframeUrl = useMemo(() => {
    if (!nativeActive || !useBuiltinSceneIframe || !settings.selectedPath) {
      return null
    }
    const rawPkgUrl = buildWallpaperStreamUrl(settings.selectedPath, null, {
      raw: true,
    })
    const params = new URLSearchParams({
      embed: "1",
      noui: "1",
      pkgurl: rawPkgUrl,
    })
    if (settings.muted) {
      params.set("audio", "0")
    }
    return `/webloader/?${params.toString()}`
  }, [nativeActive, useBuiltinSceneIframe, settings.selectedPath, settings.muted])

  // Capture runtime errors emitted by /webloader/ iframe (`mpw-cap`) and
  // report them to the strictly bounded sidecar error log ring buffer.
  useEffect(() => {
    if (!useBuiltinSceneIframe) return
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data
      if (!data || typeof data !== "object") return
      if (data.type === "mpw-cap") {
        const errs = Array.isArray(data.errs)
          ? data.errs.filter((x: unknown) => typeof x === "string" && x.trim())
          : []
        if (data.ok === false || errs.length > 0) {
          reportWallpaperError({
            level: data.ok === false ? "error" : "warn",
            source: "webloader",
            code: data.ok === false ? "WEBLOADER_FATAL" : "WEBLOADER_WARN",
            message: errs[0] || "WebGL scene renderer reported capability failure",
            detail: errs.length > 1 ? errs.join("\n") : JSON.stringify(data).slice(0, 1000),
            wallpaperPath: settings.selectedPath,
            wallpaperTitle: settings.selectedTitle,
            wallpaperKind: settings.selectedKind,
          })
        }
      }
    }
    window.addEventListener("message", onMessage)
    return () => {
      window.removeEventListener("message", onMessage)
    }
  }, [
    useBuiltinSceneIframe,
    settings.selectedPath,
    settings.selectedTitle,
    settings.selectedKind,
  ])

  // Proactively release previous WebGL2 GPU resources before unmounting or
  // switching scenes so mobile/tablet browsers never leak GPU contexts.
  useEffect(() => {
    if (!builtinSceneIframeUrl) return
    const iframeEl = sceneIframeRef.current
    return () => {
      try {
        iframeEl?.contentWindow?.postMessage({ type: "mpw-release" }, "*")
      } catch {
        // ignore cross-frame teardown race
      }
      try {
        if (iframeEl && iframeEl.src !== "about:blank") {
          iframeEl.src = "about:blank"
        }
      } catch {
        // ignore detached iframe
      }
    }
  }, [builtinSceneIframeUrl])

  // Smart 4K & codec-compatibility pipeline with persistent disk cache.
  // Runs in background without blanking/flashing a preview image on frame 0!
  useEffect(() => {
    let cancelled = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null

    if (
      !nativeActive ||
      useBuiltinSceneIframe ||
      !settings.selectedPath ||
      (settings.selectedKind !== "video" && settings.selectedKind !== "scene")
    ) {
      setResolvedOverride(null)
      setTranscodeOverlay(null)
      return
    }

    const selPath = settings.selectedPath
    const selEntry = settings.selectedEntry
    const selTitle = settings.selectedTitle
    const selKind = settings.selectedKind
    const directUrl = buildWallpaperStreamUrl(selPath, selEntry)

    const applyResolved = (url: string, fromCache: boolean, cachedDiskPath?: string | null) => {
      if (cancelled) return
      if (cachedDiskPath) {
        setCachedResolvedVideoPath(
          selPath,
          selEntry,
          settings.resMax,
          settings.fpsCap,
          cachedDiskPath
        )
      }
      setResolvedOverride({ sourceKey: mediaSourceKey, url, fromCache })
    }

    void (async () => {
      const probe = await probeWallpaperMedia(selPath, selEntry)
      if (cancelled) return
      if (!probe) {
        setTranscodeOverlay(null)
        if (selKind === "video") applyResolved(directUrl, false)
        return
      }
      if (selKind === "scene" && probe.width === 0) {
        return
      }
      if (probe.cachedReady && probe.cachedPath && (selKind === "scene" || probe.needsTranscode)) {
        setTranscodeOverlay(null)
        applyResolved(buildWallpaperStreamUrl(probe.cachedPath, null), true, probe.cachedPath)
        return
      }
      if (!probe.needsTranscode || !probe.ffmpegAvailable) {
        setTranscodeOverlay(null)
        setCachedResolvedVideoPath(selPath, selEntry, settings.resMax, settings.fpsCap, null)
        applyResolved(directUrl, false)
        return
      }

      // Start or reattach to single-flight detached background transcode job
      try {
        const job = await transcodeWallpaper({
          path: selPath,
          entry: selEntry,
          maxWidth: probe.recommendedMaxWidth,
          fpsCap: probe.recommendedFpsCap,
        })
        if (cancelled) return
        if (job.status === "ready" && job.path) {
          setTranscodeOverlay(null)
          applyResolved(buildWallpaperStreamUrl(job.path, null), true, job.path)
          return
        }
        if (job.status === "running") {
          setTranscodeOverlay({
            key: job.key,
            progress: job.progress,
            reason: probe.reason,
          })
          const poll = async () => {
            if (cancelled) return
            const st = await fetchWallpaperTranscodeStatus(job.key)
            if (cancelled || !st) return
            if (st.status === "ready" && st.path) {
              setTranscodeOverlay(null)
              applyResolved(buildWallpaperStreamUrl(st.path, null), true, st.path)
              return
            }
            if (st.status === "running") {
              setTranscodeOverlay({
                key: job.key,
                progress: st.progress,
                reason: probe.reason,
              })
              pollTimer = setTimeout(() => void poll(), 1200)
            } else {
              setTranscodeOverlay(null)
              if (st.error) {
                reportWallpaperError({
                  level: "error",
                  source: "transcode",
                  code: "TRANSCODE_FAILED",
                  message: st.error,
                  wallpaperPath: selPath,
                  wallpaperTitle: selTitle,
                  wallpaperKind: selKind,
                })
              }
              applyResolved(directUrl, false)
            }
          }
          pollTimer = setTimeout(() => void poll(), 1200)
          return
        }
      } catch (err) {
        reportWallpaperError({
          level: "warn",
          source: "transcode",
          code: "TRANSCODE_REQUEST_ERROR",
          message: err instanceof Error ? err.message : String(err),
          wallpaperPath: selPath,
          wallpaperTitle: selTitle,
          wallpaperKind: selKind,
        })
      }
      setTranscodeOverlay(null)
      applyResolved(directUrl, false)
    })()

    return () => {
      cancelled = true
      if (pollTimer) clearTimeout(pollTimer)
    }
  }, [
    nativeActive,
    useBuiltinSceneIframe,
    mediaSourceKey,
    settings.selectedPath,
    settings.selectedKind,
    settings.selectedEntry,
    settings.selectedTitle,
    settings.autoDownscale4k,
    settings.resMax,
    settings.fpsCap,
  ])

  const activeVideoState =
    resolvedOverride && resolvedOverride.sourceKey === mediaSourceKey
      ? { url: resolvedOverride.url, fromCache: resolvedOverride.fromCache }
      : immediateVideoUrl

  const resolvedVideoUrl = activeVideoState?.url ?? null

  // Forward audio mute/volume updates into built-in MIT WebGL scene renderer iframe
  useEffect(() => {
    if (!useBuiltinSceneIframe) return
    const win = sceneIframeRef.current?.contentWindow
    if (!win) return
    try {
      win.postMessage(
        {
          type: "mpw-audio-policy",
          muted: settings.muted,
          volume: Math.max(0, Math.min(1, settings.volume)),
        },
        "*"
      )
    } catch {
      // ignore cross-frame init race
    }
  }, [useBuiltinSceneIframe, settings.muted, settings.volume])

  // Sync video volume, muted state, and playback rate
  useEffect(() => {
    const vid = videoRef.current
    if (!vid) return
    vid.muted = settings.muted
    vid.volume = Math.max(0, Math.min(1, settings.volume))
    vid.playbackRate = Math.max(0.25, Math.min(2.5, settings.playbackRate))
  }, [
    settings.muted,
    settings.volume,
    settings.playbackRate,
    resolvedVideoUrl,
  ])

  // Sync companion audio track
  useEffect(() => {
    const aud = audioRef.current
    if (!aud) return
    aud.muted = settings.muted
    aud.volume = Math.max(0, Math.min(1, settings.volume))
  }, [settings.muted, settings.volume, settings.activeAudioEntry])

  // Power-save pause/resume when browser tab is hidden
  useEffect(() => {
    if (!nativeActive || !settings.pauseWhenHidden) return
    const handleVisibility = () => {
      const vid = videoRef.current
      const aud = audioRef.current
      if (document.hidden) {
        vid?.pause()
        aud?.pause()
      } else {
        void vid?.play().catch(() => {})
        void aud?.play().catch(() => {})
      }
    }
    document.addEventListener("visibilitychange", handleVisibility)
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility)
    }
  }, [nativeActive, settings.pauseWhenHidden])

  // Optional mouse radial glow layer
  useEffect(() => {
    if (!nativeActive || !settings.mouseGlow) {
      setPointer(null)
      return
    }
    let raf = 0
    const onMove = (e: PointerEvent) => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        setPointer({ x: e.clientX, y: e.clientY })
      })
    }
    window.addEventListener("pointermove", onMove, { passive: true })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener("pointermove", onMove)
    }
  }, [nativeActive, settings.mouseGlow])

  // Auto-rotation timer across playlist (or entire scanned library)
  useEffect(() => {
    if (!nativeActive || !settings.rotationEnabled) return
    const intervalMs = Math.max(1, settings.rotationMinutes) * 60_000
    const timer = setInterval(async () => {
      if (document.hidden && settings.pauseWhenHidden) return
      try {
        const res = await scanWallpapers(
          settings.directories.length ? settings.directories : undefined
        )
        const pool =
          settings.playlist.length > 0
            ? res.items.filter((it) => settings.playlist.includes(it.id))
            : res.items
        if (pool.length <= 1) return
        const idx = pool.findIndex((it) => it.id === settings.selectedId)
        const next = pool[(idx + 1) % pool.length]
        if (!next) return
        updateWallpaperSettings(
          {
            selectedId: next.id,
            selectedPath: next.path,
            selectedKind: next.kind,
            selectedEntry: next.mediaEntry ?? null,
            selectedPreviewEntry: next.previewEntry ?? null,
            selectedWebUrl: next.webUrl ?? null,
            selectedTitle: next.title,
            activeAudioEntry: next.audioEntries?.[0] ?? null,
          },
          { immediate: true }
        )
      } catch {
        // ignore transient rotation errors
      }
    }, intervalMs)
    return () => clearInterval(timer)
  }, [
    nativeActive,
    settings.rotationEnabled,
    settings.rotationMinutes,
    settings.pauseWhenHidden,
    settings.directories,
    settings.playlist,
    settings.selectedId,
  ])

  // External plugin mode: Now Playing card intentionally omitted in this build.
  if (externalActive || !nativeActive) return null

  const mediaTransform = [
    `scale(${settings.zoom})`,
    settings.flipX ? "scaleX(-1)" : "",
    settings.flipY ? "scaleY(-1)" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const mediaFilter = [
    settings.blurGlobal > 0 ? `blur(${settings.blurGlobal}px)` : "",
    settings.brightness !== 1 ? `brightness(${settings.brightness})` : "",
    settings.saturation !== 1 ? `saturate(${settings.saturation})` : "",
  ]
    .filter(Boolean)
    .join(" ")

  const mediaStyle: React.CSSProperties = {
    objectFit: settings.fitMode,
    objectPosition: `${settings.panX}% ${settings.panY}%`,
    transform: mediaTransform,
    filter: mediaFilter || undefined,
    transformOrigin: "center center",
  }

  // Only render <img> for actual image wallpapers (never flash preview thumbs for video/scene!)
  const imageStreamUrl =
    settings.selectedPath && settings.selectedKind === "image"
      ? buildWallpaperStreamUrl(settings.selectedPath, settings.selectedEntry)
      : null

  const audioUrl =
    settings.selectedPath && settings.activeAudioEntry
      ? buildWallpaperStreamUrl(settings.selectedPath, settings.activeAudioEntry)
      : null

  const webIframeUrl =
    settings.selectedKind === "web" && settings.selectedWebUrl
      ? buildWallpaperWebUrl(settings.selectedWebUrl)
      : null

  return (
    <>
      <div
        aria-hidden="true"
        data-codeg-native-wallpaper="1"
        className="pointer-events-none fixed inset-0 -z-10 overflow-hidden select-none bg-background"
      >
        {resolvedVideoUrl ? (
          <video
            ref={videoRef}
            key={resolvedVideoUrl}
            src={resolvedVideoUrl}
            autoPlay
            loop
            playsInline
            disablePictureInPicture
            muted={settings.muted}
            onError={(e) => {
              const directUrl = settings.selectedPath
                ? buildWallpaperStreamUrl(settings.selectedPath, settings.selectedEntry)
                : null
              if (activeVideoState?.fromCache && settings.selectedPath && directUrl && resolvedVideoUrl !== directUrl) {
                setCachedResolvedVideoPath(
                  settings.selectedPath,
                  settings.selectedEntry,
                  settings.resMax,
                  settings.fpsCap,
                  null
                )
                setResolvedOverride({
                  sourceKey: mediaSourceKey,
                  url: directUrl,
                  fromCache: false,
                })
                return
              }
              const mediaErr = (e.currentTarget as HTMLVideoElement).error
              reportWallpaperError({
                level: "error",
                source: "video",
                code: mediaErr ? `MEDIA_ERR_${mediaErr.code}` : "VIDEO_PLAYBACK_ERROR",
                message: mediaErr?.message || "Failed to decode or stream video wallpaper",
                wallpaperPath: settings.selectedPath,
                wallpaperTitle: settings.selectedTitle,
                wallpaperKind: settings.selectedKind,
              })
            }}
            className="h-full w-full transition-[filter,transform] duration-200"
            style={mediaStyle}
          />
        ) : null}

        {imageStreamUrl && !resolvedVideoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={imageStreamUrl}
            src={imageStreamUrl}
            alt=""
            draggable={false}
            onError={() => {
              reportWallpaperError({
                level: "error",
                source: "backdrop",
                code: "IMAGE_LOAD_ERROR",
                message: "Failed to load image wallpaper",
                wallpaperPath: settings.selectedPath,
                wallpaperTitle: settings.selectedTitle,
                wallpaperKind: settings.selectedKind,
              })
            }}
            className="h-full w-full transition-[filter,transform] duration-200"
            style={mediaStyle}
          />
        ) : null}

        {settings.selectedKind === "web" && webIframeUrl ? (
          <iframe
            key={webIframeUrl}
            src={webIframeUrl}
            title="Wallpaper Web Scene"
            sandbox="allow-scripts allow-same-origin"
            className="h-full w-full border-0 transition-[filter,transform] duration-200"
            style={{
              transform: mediaTransform,
              filter: mediaFilter || undefined,
              transformOrigin: "center center",
            }}
          />
        ) : null}

        {builtinSceneIframeUrl ? (
          <iframe
            ref={sceneIframeRef}
            key={builtinSceneIframeUrl}
            src={builtinSceneIframeUrl}
            title="Wallpaper Engine WebGL Scene"
            sandbox="allow-scripts allow-same-origin"
            className="absolute inset-0 h-full w-full border-0 transition-[filter,transform] duration-200"
            style={{
              transform: mediaTransform,
              filter: mediaFilter || undefined,
              transformOrigin: "center center",
            }}
          />
        ) : null}

        {audioUrl ? (
          <audio
            ref={audioRef}
            key={audioUrl}
            src={audioUrl}
            autoPlay
            loop
            muted={settings.muted}
          />
        ) : null}

        {/* Unified color fog veil */}
        {settings.fogEnabled && settings.fogOpacity > 0 ? (
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              backgroundColor: settings.fogColor || "#ffffff",
              opacity: settings.fogOpacity,
            }}
          />
        ) : null}

        {/* Readability dim scrim */}
        {settings.dimOpacity > 0 ? (
          <div
            className="pointer-events-none absolute inset-0"
            style={{ backgroundColor: `rgba(0, 0, 0, ${settings.dimOpacity})` }}
          />
        ) : null}

        {/* Optional mouse radial glow */}
        {settings.mouseGlow && pointer ? (
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background: `radial-gradient(420px circle at ${pointer.x}px ${pointer.y}px, rgba(255,255,255,0.12), transparent 70%)`,
            }}
          />
        ) : null}
      </div>

      {/* Subtle non-blocking 4K background transcode progress pill */}
      {transcodeOverlay ? (
        <div className="pointer-events-none fixed bottom-4 right-4 z-40 flex items-center gap-2 rounded-full border border-border bg-card/90 px-3 py-1.5 text-[11px] text-foreground shadow-lg backdrop-blur-md">
          <Loader2 className="size-3.5 animate-spin text-primary" />
          <span>
            {isZh
              ? `后台优化转码中 ${transcodeOverlay.progress}%（缓存后永久免重转）`
              : `Optimizing wallpaper ${transcodeOverlay.progress}% (cached on disk)`}
          </span>
        </div>
      ) : null}
    </>
  )
}
