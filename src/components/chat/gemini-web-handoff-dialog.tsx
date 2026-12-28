"use client"

import { useEffect, useState } from "react"
import { Check, Copy, CornerDownLeft, ExternalLink } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"

const GEMINI_WEB_URL = "https://gemini.google.com/app"

export const GEMINI_WEB_MODELS = [
  { id: "neon", label: "Neon（优先）" },
  { id: "carbon", label: "Carbon" },
  { id: "flash", label: "Flash" },
  { id: "pro", label: "Pro" },
] as const

export type GeminiWebModelId = (typeof GEMINI_WEB_MODELS)[number]["id"]

interface GeminiWebHandoffDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialContext?: string
  onInsertBack?: (replyText: string, model: GeminiWebModelId) => void
}

/**
 * Minimal, ToS-compliant Gemini Web handoff dialog:
 * - Zero cookie scraping, zero reverse proxying.
 * - Keeps ONLY: model selector (default Neon), prompt textarea, copy-and-open
 *   Gemini button, and paste-back box.
 */
export function GeminiWebHandoffDialog({
  open,
  onOpenChange,
  initialContext = "",
  onInsertBack,
}: GeminiWebHandoffDialogProps) {
  const [model, setModel] = useState<GeminiWebModelId>("neon")
  const [promptText, setPromptText] = useState(initialContext)
  const [replyText, setReplyText] = useState("")
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (open) {
      setPromptText(initialContext)
      setReplyText("")
      setCopied(false)
    }
  }, [open, initialContext])

  const handleCopyAndOpen = async () => {
    const body = promptText.trim()
    const payload = body
      ? `[Preferred Model: ${model.toUpperCase()}]\n\n${body}`
      : ""
    if (payload && typeof navigator !== "undefined" && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(payload)
        setCopied(true)
        toast.success(`已复制内容（建议在 Gemini 网页端选择 ${model.toUpperCase()}）`)
        setTimeout(() => setCopied(false), 1800)
      } catch {
        // clipboard may be blocked in insecure HTTP contexts
      }
    }
    if (typeof window !== "undefined") {
      window.open(GEMINI_WEB_URL, "_blank", "noopener,noreferrer")
    }
  }

  const handleInsert = () => {
    const clean = replyText.trim()
    if (!clean) return
    onInsertBack?.(clean, model)
    setReplyText("")
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(94vw,520px)] max-w-[520px] gap-3 rounded-2xl p-4">
        <DialogTitle className="flex items-center justify-between gap-3 pr-7 text-sm font-semibold">
          <span>Gemini 网页端协作</span>
          <label className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
            <span>模型</span>
            <select
              aria-label="模型"
              value={model}
              onChange={(e) => setModel(e.target.value as GeminiWebModelId)}
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
            >
              {GEMINI_WEB_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
        </DialogTitle>

        <Textarea
          value={promptText}
          onChange={(e) => setPromptText(e.target.value)}
          placeholder="输入或编辑要发送到 Gemini 网页端的对话内容…"
          className="min-h-[120px] resize-y text-xs leading-relaxed"
        />

        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            onClick={() => void handleCopyAndOpen()}
            className="gap-1.5"
          >
            {copied ? (
              <Check className="size-3.5" />
            ) : (
              <Copy className="size-3.5" />
            )}
            <span>复制并打开 Gemini</span>
            <ExternalLink className="size-3 opacity-80" />
          </Button>
        </div>

        <Textarea
          value={replyText}
          onChange={(e) => setReplyText(e.target.value)}
          placeholder="粘贴 Gemini 网页端回复…"
          className="min-h-[96px] resize-y text-xs leading-relaxed"
        />

        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!replyText.trim()}
            onClick={handleInsert}
            className="gap-1.5"
          >
            <CornerDownLeft className="size-3.5" />
            <span>插回对话</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
