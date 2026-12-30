import { act, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
}))

const mockApi = vi.hoisted(() => ({
  scanWallpapers: vi.fn().mockResolvedValue({ items: [] }),
  transcodeWallpaper: vi.fn(),
  getWallpaperSettings: vi.fn(),
  saveWallpaperSettings: vi.fn(),
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    scanWallpapers: mockApi.scanWallpapers,
    transcodeWallpaper: mockApi.transcodeWallpaper,
    getWallpaperSettings: mockApi.getWallpaperSettings,
    saveWallpaperSettings: mockApi.saveWallpaperSettings,
  }
})

import {
  buildWallpaperStreamUrl,
  DEFAULT_WALLPAPER_SETTINGS,
  updateWallpaperSettings,
} from "@/lib/wallpaper-store"
import { WallpaperBackdrop } from "./wallpaper-backdrop"

describe("WallpaperBackdrop & stream URL", () => {
  const origFetch = global.fetch

  beforeEach(() => {
    window.localStorage.clear()
    mockApi.saveWallpaperSettings.mockResolvedValue({
      ...DEFAULT_WALLPAPER_SETTINGS,
    })
    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/sidecar/health")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, builtinSceneRenderer: true, mpwLoaded: false }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
      }
      if (url.includes("/api/wallpaper/probe")) {
        // Simulate a slow ffprobe roundtrip (stays pending during frame 0!)
        return new Promise(() => {})
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    })
  })

  afterEach(() => {
    global.fetch = origFetch
    vi.clearAllMocks()
  })

  it("adds raw=1 when requested for client-side .mpkg scene streaming", () => {
    const rawUrl = buildWallpaperStreamUrl("/wallpapers/scene.mpkg", null, {
      raw: true,
    })
    expect(rawUrl).toContain("/api/wallpaper/stream?")
    expect(rawUrl).toContain("raw=1")
  })

  it("renders video wallpaper immediately on frame 0 with ZERO preview thumbnail flash", () => {
    updateWallpaperSettings(
      {
        enabled: true,
        engineMode: "native",
        selectedId: "/wallpapers/loop.mp4",
        selectedPath: "/wallpapers/loop.mp4",
        selectedKind: "video",
        selectedEntry: null,
        selectedPreviewEntry: "preview.jpg",
        selectedTitle: "Loop",
      },
      { immediate: false }
    )

    const { container } = render(<WallpaperBackdrop />)
    const video = container.querySelector("video")
    expect(video).not.toBeNull()
    expect(video?.getAttribute("src")).toContain("/api/wallpaper/stream?")
    expect(video?.getAttribute("poster")).toBeNull()
    // Zero <img> preview thumbnail rendered behind/before video
    expect(container.querySelector("img")).toBeNull()
  })

  it("renders .mpkg scene directly in /webloader/ with raw=1, zero preview img, and zero NP card", () => {
    updateWallpaperSettings(
      {
        enabled: true,
        engineMode: "native",
        selectedId: "/wallpapers/flat-scene.mpkg",
        selectedPath: "/wallpapers/flat-scene.mpkg",
        selectedKind: "scene",
        selectedEntry: "scene.json",
        selectedPreviewEntry: "preview.gif",
        selectedTitle: "Flat Scene",
      },
      { immediate: false }
    )

    const { container } = render(<WallpaperBackdrop />)
    const iframe = container.querySelector("iframe")
    expect(iframe).not.toBeNull()
    const src = iframe?.getAttribute("src") ?? ""
    expect(src).toContain("/webloader/?")
    expect(decodeURIComponent(src)).toContain("raw=1")
    // Zero preview thumbnail image flash
    expect(container.querySelector("img")).toBeNull()
    // NP card completely removed
    expect(container.querySelector("[data-codeg-mpw-np]")).toBeNull()
  })

  it("reports webloader mpw-cap fatal errors to bounded /api/custom/wallpaper-logs", async () => {
    updateWallpaperSettings(
      {
        enabled: true,
        engineMode: "native",
        selectedId: "/wallpapers/broken.mpkg",
        selectedPath: "/wallpapers/broken.mpkg",
        selectedKind: "scene",
        selectedEntry: "scene.json",
        selectedTitle: "Broken Scene",
      },
      { immediate: false }
    )

    render(<WallpaperBackdrop />)
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "mpw-cap",
            v: 1,
            ok: false,
            errs: ["Shader compile error: fragment main"],
          },
        })
      )
    })

    await waitFor(() => {
      const logCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
        ([url, init]) =>
          String(url) === "/api/custom/wallpaper-logs" &&
          (init as RequestInit | undefined)?.method === "POST"
      )
      expect(logCall).toBeDefined()
    })
  })
})
