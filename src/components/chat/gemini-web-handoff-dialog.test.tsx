import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import zhCN from "@/i18n/messages/zh-CN.json"
import { GeminiWebHandoffDialog } from "./gemini-web-handoff-dialog"

describe("GeminiWebHandoffDialog (minimal compliant handoff)", () => {
  it("renders a minimal prompt box, Neon-preferred model selector, copy/open button, and paste-back box", async () => {
    const onInsertBack = vi.fn()
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
        <GeminiWebHandoffDialog
          open
          onOpenChange={() => {}}
          initialContext="Draft context"
          onInsertBack={onInsertBack}
        />
      </NextIntlClientProvider>
    )

    const modelSelect = screen.getByLabelText("模型")
    expect((modelSelect as HTMLSelectElement).value).toBe("neon")
    expect(screen.getByRole("button", { name: /复制并打开 Gemini/ })).toBeTruthy()
    expect(screen.getByPlaceholderText(/粘贴 Gemini 网页端回复/)).toBeTruthy()

    await user.type(screen.getByPlaceholderText(/粘贴 Gemini 网页端回复/), "Answer from web")
    await user.click(screen.getByRole("button", { name: /插回对话/ }))
    expect(onInsertBack).toHaveBeenCalledWith("Answer from web", "neon")
  })
})
