import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", setTheme: vi.fn() }),
}))

const mountSpy = vi.hoisted(() => ({ mounts: 0 }))
vi.mock("./wallpaper-settings", () => {
  return {
    WallpaperEngineEmbedded: () => {
      mountSpy.mounts += 1
      return <div data-testid="wallpaper-embedded">embedded</div>
    },
  }
})
vi.mock("./font-settings-section", () => ({
  FontSettingsSection: () => <div data-testid="fonts-section">fonts</div>,
}))
vi.mock("./workspace-background-section", () => ({
  WorkspaceBackgroundSection: () => null,
}))
vi.mock("./island-gap-section", () => ({
  IslandGapSection: () => null,
}))
vi.mock("./custom-style-section", () => ({
  CustomStyleSection: () => null,
}))
vi.mock("./chat-html-settings", () => ({
  ChatHtmlSettingsSection: () => null,
}))
vi.mock("./pet-manager-section", () => ({
  PetManagerSection: () => null,
}))

import zhMessages from "@/i18n/messages/zh-CN.json"
import { AppearanceProvider } from "@/components/appearance-provider"
import {
  DEFAULT_WALLPAPER_SETTINGS,
  updateWallpaperSettings,
} from "@/lib/wallpaper-store"
import { AppearanceSettings } from "./appearance-settings"

describe("AppearanceSettings tab switching without highlight flicker", () => {
  it("uses transition-none on tab buttons and preserves mounted panels via hidden class", () => {
    mountSpy.mounts = 0
    updateWallpaperSettings(
      { ...DEFAULT_WALLPAPER_SETTINGS, enabled: true },
      { immediate: false }
    )
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <AppearanceProvider>
          <AppearanceSettings />
        </AppearanceProvider>
      </NextIntlClientProvider>
    )

    const themeTab = screen.getByRole("tab", { name: /主题与壁纸/ })
    const displayTab = screen.getByRole("tab", { name: /缩放、字体与聊天显示/ })

    expect(themeTab).toHaveAttribute("aria-selected", "true")
    expect(displayTab).toHaveAttribute("aria-selected", "false")
    expect(themeTab.className).not.toContain("transition-colors")
    expect(displayTab.className).not.toContain("transition-colors")

    fireEvent.click(displayTab)
    expect(displayTab).toHaveAttribute("aria-selected", "true")
    expect(themeTab).toHaveAttribute("aria-selected", "false")
    // Embedded wallpaper panel stays mounted in DOM (hidden), preventing heavy unmount/remount flicker
    expect(screen.getByTestId("wallpaper-embedded")).toBeInTheDocument()
  })
})
