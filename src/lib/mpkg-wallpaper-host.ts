"use client"

import * as React from "react"
import * as ReactDOM from "react-dom"
import * as ReactDOMClient from "react-dom/client"

export interface MpkgSlotRegistration {
  meta: {
    name?: string
    id?: string
    locale?: string
    inject?: () => Record<string, unknown>
  }
  Component: React.ComponentType<Record<string, unknown>>
}

export interface MpkgHostState {
  status: "idle" | "loading" | "ready" | "error"
  error: string | null
  section: MpkgSlotRegistration | null
  nowPlaying: MpkgSlotRegistration | null
  translate: (key: string, params?: Record<string, unknown>) => string
}

type TokenOverrideMap = Record<string, { light?: string; dark?: string } | string>

const STORE_KEY = "dsh.mpkg-wallpaper.v2"
const CLIENT_SCRIPT_URL = "/api/mpkg-wallpaper/client.js"

const dictionaries = new Map<string, { zh?: Record<string, string>; en?: Record<string, string> }>()
const activeTokenOverrides = new Map<string, TokenOverrideMap>()
const listeners = new Set<() => void>()

let currentLocale = "zh"
let loadPromise: Promise<MpkgHostState> | null = null
let themeObserverWired = false
let sectionSyncWired = false

const state: MpkgHostState = {
  status: "idle",
  error: null,
  section: null,
  nowPlaying: null,
  translate: (key: string) => key,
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

export function subscribeMpkgHost(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function getMpkgHostState(): MpkgHostState {
  return state
}

function lookupDict(ns: string, key: string, params?: Record<string, unknown>): string {
  const entry = dictionaries.get(ns)
  const isZh = currentLocale.toLowerCase().startsWith("zh")
  const primary = isZh ? entry?.zh : entry?.en
  const fallback = isZh ? entry?.en : entry?.zh
  let text = primary?.[key] ?? fallback?.[key] ?? key
  if (params && typeof text === "string") {
    for (const [k, v] of Object.entries(params)) {
      const val = String(v ?? "")
      text = text.split(`{{${k}}}`).join(val).split(`{${k}}`).join(val)
    }
  }
  return text
}

function isDarkMode(): boolean {
  if (typeof document === "undefined") return false
  return document.documentElement.classList.contains("dark")
}

function readMpwSection(): Record<string, unknown> | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(STORE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object") {
      return (parsed.section as Record<string, unknown>) ?? parsed
    }
  } catch {
    // ignore storage parse error
  }
  return null
}

/**
 * Returns whether Wallpaper Engine mode is currently enabled (mutually
 * exclusive with Codeg's default static Appearance mode).
 */
export function getMpkgWallpaperEnabled(): boolean {
  const sec = readMpwSection()
  if (!sec) return false
  return sec.enabled !== false && Boolean(sec.enabled || sec.image || sec.webUrl)
}

/**
 * Enables or disables Wallpaper Engine mode cleanly and synchronizes the live
 * backdrop (`#mpw-bg`) and `data-mpw-active` attributes immediately.
 */
export function setMpkgWallpaperEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return
  try {
    const raw = window.localStorage.getItem(STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    const rootObj =
      parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
    if (rootObj.section && typeof rootObj.section === "object") {
      ;(rootObj.section as Record<string, unknown>).enabled = enabled
    } else {
      rootObj.enabled = enabled
    }
    window.localStorage.setItem(STORE_KEY, JSON.stringify(rootObj))
  } catch {
    // ignore storage error
  }

  if (typeof document !== "undefined") {
    const bgEl =
      document.getElementById("mpw-bgWrap") ?? document.getElementById("mpw-bg")
    if (!enabled) {
      document.body?.setAttribute("data-mpw-no-wallpaper", "1")
      if (bgEl) bgEl.style.display = "none"
    } else {
      document.body?.removeAttribute("data-mpw-no-wallpaper")
      if (bgEl) bgEl.style.removeProperty("display")
    }
  }

  // Trigger external plugin commit if already mounted
  try {
    const injected = state.section?.meta?.inject?.()
    if (injected && typeof injected.commit === "function") {
      ;(injected.commit as (patch: Record<string, unknown>) => void)({ enabled })
    }
  } catch {
    // ignore
  }

  syncMpkgCodegBridge()
  notify()
}

/**
 * Syncs optional external wallpaper plugin settings + --dsw-* token overrides onto
 * Codeg's html attributes & CSS variables so blur, translucency, and floating
 * cards immediately drive Codeg's UI surfaces.
 */
export function syncMpkgCodegBridge(): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  const body = document.body
  const dark = isDarkMode()
  const sec = readMpwSection()

  const enabled = sec ? sec.enabled !== false : false
  const hasMedia = Boolean(sec && (sec.image || sec.webUrl))
  const active = Boolean(enabled && hasMedia && !body?.hasAttribute("data-mpw-no-wallpaper"))
  const floatOn = Boolean(sec && sec.float)

  if (active) {
    root.setAttribute("data-mpw-active", "1")
    body?.setAttribute("data-mpw-active", "1")
  } else {
    root.removeAttribute("data-mpw-active")
    body?.removeAttribute("data-mpw-active")
  }

  if (active && floatOn) {
    root.setAttribute("data-mpw-float", "1")
  } else {
    root.removeAttribute("data-mpw-float")
  }

  // Re-apply active --dsw-* token overrides for the current light/dark mode
  let bgBase = ""
  let bgOverlay = ""
  let bgCard = ""
  for (const overrides of activeTokenOverrides.values()) {
    for (const [varName, spec] of Object.entries(overrides)) {
      const val =
        typeof spec === "string"
          ? spec
          : dark
            ? (spec.dark ?? spec.light ?? "")
            : (spec.light ?? spec.dark ?? "")
      if (val) {
        root.style.setProperty(varName, val)
        if (varName === "--dsw-alias-bg-base") bgBase = val
        if (varName === "--dsw-alias-bg-overlay") bgOverlay = val
        if (varName === "--dsw-alias-bg-layer-1") bgCard = val
      }
    }
  }

  if (active) {
    if (bgBase) root.style.setProperty("--codeg-mpw-bg-base", bgBase)
    else root.style.removeProperty("--codeg-mpw-bg-base")
    if (bgOverlay) root.style.setProperty("--codeg-mpw-bg-overlay", bgOverlay)
    else root.style.removeProperty("--codeg-mpw-bg-overlay")
    if (bgCard) root.style.setProperty("--codeg-mpw-bg-card", bgCard)
    else root.style.removeProperty("--codeg-mpw-bg-card")

    const dialogAmt = Number(sec?.dialogAmount)
    const blurAmt = Number(sec?.blur)
    const surfBlur = Number.isFinite(blurAmt) ? Math.max(0, Math.min(40, blurAmt)) : 14
    const dlgBlur = Number.isFinite(dialogAmt) ? Math.max(0, Math.min(48, dialogAmt)) : 18
    root.style.setProperty("--codeg-mpw-surface-blur", `${surfBlur}px`)
    root.style.setProperty("--codeg-mpw-dialog-blur", `${dlgBlur}px`)
  } else {
    root.style.removeProperty("--codeg-mpw-bg-base")
    root.style.removeProperty("--codeg-mpw-bg-overlay")
    root.style.removeProperty("--codeg-mpw-bg-card")
    root.style.removeProperty("--codeg-mpw-surface-blur")
    root.style.removeProperty("--codeg-mpw-dialog-blur")
  }
}

function wireObservers() {
  if (typeof document === "undefined") return
  if (!themeObserverWired) {
    themeObserverWired = true
    const obs = new MutationObserver(() => syncMpkgCodegBridge())
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    })
    if (document.body) {
      obs.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-mpw-no-wallpaper"],
      })
    }
  }
  if (!sectionSyncWired && typeof window !== "undefined") {
    sectionSyncWired = true
    window.addEventListener("storage", (e) => {
      if (e.key === STORE_KEY) syncMpkgCodegBridge()
    })
  }
}

export function setMpkgLocale(locale: string): void {
  const next = locale || "zh"
  if (currentLocale !== next) {
    currentLocale = next
    notify()
  }
}

function buildCordisShimCtx() {
  const disposers: Array<() => void> = []
  return {
    locale: {
      register(ns: string, dicts: { zh?: Record<string, string>; en?: Record<string, string> }) {
        dictionaries.set(ns, dicts)
        state.translate = (key: string, params?: Record<string, unknown>) =>
          lookupDict(ns, key, params)
        notify()
        return () => {
          dictionaries.delete(ns)
        }
      },
      bind(ns: string) {
        return (key: string, params?: Record<string, unknown>) =>
          lookupDict(ns, key, params)
      },
    },
    slots: {
      inject(_name: string, cb: () => unknown) {
        try {
          return cb()
        } catch (err) {
          console.warn("[codeg-mpw-host] slot inject error:", err)
          return null
        }
      },
      register(
        meta: MpkgSlotRegistration["meta"],
        Component: MpkgSlotRegistration["Component"]
      ) {
        const reg: MpkgSlotRegistration = { meta: meta || {}, Component }
        if (meta?.name === "settings.section") {
          state.section = reg
        } else if (meta?.name === "sidebar.footer.action") {
          state.nowPlaying = reg
        }
        notify()
        return {
          dispose() {
            if (state.section === reg) state.section = null
            if (state.nowPlaying === reg) state.nowPlaying = null
            notify()
          },
        }
      },
    },
    effect(fn: () => (() => void) | void) {
      try {
        const d = fn()
        if (typeof d === "function") disposers.push(d)
      } catch (err) {
        console.warn("[codeg-mpw-host] effect error:", err)
      }
    },
    theme: {
      overrideTokens(id: string, overrides: TokenOverrideMap) {
        activeTokenOverrides.set(id, overrides)
        syncMpkgCodegBridge()
        return () => {
          const prev = activeTokenOverrides.get(id)
          activeTokenOverrides.delete(id)
          if (prev && typeof document !== "undefined") {
            for (const varName of Object.keys(prev)) {
              document.documentElement.style.removeProperty(varName)
            }
          }
          syncMpkgCodegBridge()
        }
      },
    },
    inject(_deps: string[], _cb: (services: Record<string, unknown>) => void) {
      // Optional external layout/market services are absent on Codeg — skipped.
    },
    get(_name: string) {
      return undefined
    },
  }
}

export async function ensureMpkgWallpaperLoaded(
  locale = "zh"
): Promise<MpkgHostState> {
  setMpkgLocale(locale)
  if (typeof window === "undefined") return state
  if (state.status === "ready") {
    syncMpkgCodegBridge()
    return state
  }
  if (loadPromise) return loadPromise

  state.status = "loading"
  state.error = null
  notify()

  loadPromise = (async () => {
    try {
      // Quick ping to confirm optional external wallpaper plugin backend is active
      const ping = await fetch("/api/mpkg-wallpaper/ping", {
        cache: "no-store",
      }).catch(() => null)
      if (!ping || !ping.ok) {
        throw new Error(
          "未检测到外部壁纸插件（需在环境配置中设置 CODEG_WALLPAPER_PLUGIN_DIR）。推荐直接使用内置 Rust 原生壁纸引擎。"
        )
      }

      wireObservers()

      const loadedModules: Record<string, unknown> = {}
      const win = window as unknown as Record<string, unknown>
      if (!win.__ModuleLoader__) {
        win.__ModuleLoader__ = {
          load(entry: { id: string; factory: (req: (name: string) => unknown) => unknown }) {
            if (!entry || typeof entry.factory !== "function") return
            if (loadedModules[entry.id]) return loadedModules[entry.id]
            const reqShim = (modName: string) => {
              if (modName === "react") return React
              if (modName === "react-dom") return ReactDOM
              if (modName === "react-dom/client") return ReactDOMClient
              return undefined
            }
            const exportsObj = entry.factory(reqShim)
            loadedModules[entry.id] = exportsObj
            return exportsObj
          },
        }
      }

      // Inject /api/mpkg-wallpaper/client.js once
      const existingScript = document.querySelector<HTMLScriptElement>(
        'script[data-codeg-mpw-client="1"]'
      )
      if (!existingScript) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement("script")
          script.src = CLIENT_SCRIPT_URL
          script.async = true
          script.dataset.codegMpwClient = "1"
          script.onload = () => resolve()
          script.onerror = () =>
            reject(new Error("无法加载 /api/mpkg-wallpaper/client.js"))
          document.head.appendChild(script)
        })
      }

      const clientExports = (win.__mpwClientLoaded ??
        Object.values(loadedModules).find(
          (m) => m && typeof (m as { apply?: unknown }).apply === "function"
        )) as
        | { apply?: (ctx: ReturnType<typeof buildCordisShimCtx>) => void }
        | undefined

      if (!clientExports || typeof clientExports.apply !== "function") {
        throw new Error("外部壁纸插件 client.js 未导出 apply(ctx)")
      }

      const ctx = buildCordisShimCtx()
      clientExports.apply(ctx)

      state.status = "ready"
      state.error = null
      syncMpkgCodegBridge()
      notify()
      return state
    } catch (err) {
      state.status = "error"
      state.error = err instanceof Error ? err.message : String(err)
      loadPromise = null
      notify()
      return state
    }
  })()

  return loadPromise
}
