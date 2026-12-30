"use client"

import { CheckCircle2, ExternalLink, Pencil, Puzzle, Wallet } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { useCallback, useEffect, useState } from "react"

import { AgentIcon } from "@/components/agent-icon"
import { ExtensionIcon } from "@/components/extensions/extension-icon"
import {
  useEnabledExtensions,
  useExtensionName,
} from "@/components/extensions/use-extension-ui"
import { getAgentLabel } from "@/lib/custom-agents"
import { useExtensionText } from "@/lib/extensions/text"
import type {
  ExtensionContributions,
  MountDeclarations,
  UsageSourceContribution,
} from "@/lib/extensions/types.gen"
import type {
  AgentType,
  UsageBalance,
  UsageFigures,
  UsageProblem,
  UsageReport,
  UsageSource,
  UsageWindow,
} from "@/lib/types"
import {
  figuresOf,
  formatMoney,
  maskAccount,
  orderWindows,
  resetPhrase,
  shownPercent,
  timeAgo,
  usageTone,
  type UsageTone,
} from "@/lib/usage-limits/format"
import type { LimitsReadout } from "@/lib/usage-limits/view-prefs"
import { cn } from "@/lib/utils"
import { UsageReportRefreshButton } from "./usage-refresh"

const SOURCE_AGENT: Partial<Record<UsageSource, AgentType>> = {
  claude: "claude_code",
  codex: "codex",
  antigravity: "antigravity",
  kimi: "kimi_code",
  grok: "grok",
  cursor: "cursor",
  gemini: "gemini",
  opencode: "open_code",
  pi: "pi",
}

const SOURCE_NAME: Record<UsageSource, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  deep_seek: "DeepSeek",
  zhipu: "GLM",
  mini_max: "MiniMax",
  open_router: "OpenRouter",
  kimi: "Kimi Code",
  grok: "Grok",
  cursor: "Cursor",
  gemini: "Gemini",
  opencode: "OpenCode Go",
  pi: "Pi",
  muse: "Muse Code",
  // Only when nothing names the source: the backend always sends its
  // English title as `provider_name`, and `useReportTitle` names it first.
  extension: "Extension",
}

/** The agent whose icon stands for a subscription; `null` for a provider. */
export function reportIconAgent(report: UsageReport): AgentType | null {
  if (report.source === "muse") {
    return report.agents[0] ?? ("custom:muse-code" as AgentType)
  }
  if (report.id.startsWith("codebuddy:")) {
    return "code_buddy"
  }
  return SOURCE_AGENT[report.source] ?? null
}

/** A report's name: the provider as the user named it, else the vendor. */
export function reportTitle(report: UsageReport): string {
  return reportIconAgent(report)
    ? SOURCE_NAME[report.source]
    : (report.provider_name ?? SOURCE_NAME[report.source])
}

/** An extension's report as the extensions store lists it: the extension,
 *  and its source's declaration (`null` if the extension no longer
 *  declares it). */
export interface ExtensionReportSource {
  extension: ExtensionContributions
  declaration: UsageSourceContribution | null
}

/** The contributions snapshot with its phase-two declarations
 *  (`ExtensionContributions.mounts`, until `types.gen.ts` has it). */
type ContributionsWithMounts = ExtensionContributions & {
  mounts?: MountDeclarations | null
}

/**
 * The resolver of an extension's report to its extension and source, while
 * extensions are on and the store lists it; `null` for every other report.
 */
export function useExtensionReportSource(): (
  report: UsageReport
) => ExtensionReportSource | null {
  const extensions = useEnabledExtensions()
  return useCallback(
    (report: UsageReport) => {
      const origin = report.extension
      if (report.source !== "extension" || !origin || !extensions) return null
      const extension = extensions.get(origin.instance)
      if (!extension) return null
      const declaration =
        (extension as ContributionsWithMounts).mounts?.usageSources?.find(
          (source) => source.id === origin.source
        ) ?? null
      return { extension, declaration }
    },
    [extensions]
  )
}

/**
 * The resolver of a report's name: {@link reportTitle}, but an extension's
 * source by its title in the current language (the store's), else the
 * English title the backend sent. Extension text: render as text only.
 */
export function useReportTitle(): (report: UsageReport) => string {
  const sourceOf = useExtensionReportSource()
  const text = useExtensionText()
  const t = useTranslations("extensions.B7")
  return useCallback(
    (report: UsageReport) => {
      if (report.source !== "extension") return reportTitle(report)
      const declared = sourceOf(report)?.declaration
      return (
        (declared ? text(declared.title).trim() : "") ||
        report.provider_name?.trim() ||
        t("unnamedSource")
      )
    },
    [sourceOf, text, t]
  )
}

/** A report's icon: its agent's; an extension's source's own (a puzzle
 *  piece when it has none or the store does not list it); else a wallet,
 *  for a provider. */
export function UsageReportIcon({
  report,
  className,
}: {
  report: UsageReport
  className?: string
}) {
  const sourceOf = useExtensionReportSource()
  const agent = reportIconAgent(report)
  if (agent) {
    return <AgentIcon agentType={agent} className={cn("shrink-0", className)} />
  }
  const muted = cn("shrink-0 text-muted-foreground", className)
  if (report.source === "extension") {
    const origin = sourceOf(report)
    return origin ? (
      <ExtensionIcon
        icon={origin.declaration?.icon}
        extension={origin.extension}
        fallback={Puzzle}
        className={muted}
      />
    ) : (
      <Puzzle aria-hidden="true" className={muted} />
    )
  }
  return <Wallet className={muted} />
}

/** Session figures fresher than this mark the card "live". */
const LIVE_FOR_MS = 15 * 60_000

export const TONE_TEXT: Record<UsageTone, string> = {
  ok: "text-foreground",
  warn: "text-amber-600 dark:text-amber-400",
  danger: "text-destructive",
}

export const TONE_BAR: Record<UsageTone, string> = {
  ok: "bg-primary",
  warn: "bg-amber-500",
  danger: "bg-destructive",
}

/** A window's name: its period, then what it is about. */
export function useWindowLabel() {
  const t = useTranslations("UsageLimits")
  return (window: UsageWindow) => {
    let base: string
    if (window.id === "monthly_spend") base = t("window.monthlySpend")
    else if (window.kind === "session")
      base =
        window.duration_mins === 300
          ? t("window.session")
          : t("window.interval")
    else if (window.kind === "weekly") base = t("window.weekly")
    else if (window.kind === "monthly") base = t("window.monthly")
    else base = window.label
    return window.scope_label ? `${base} · ${window.scope_label}` : base
  }
}

export function useResetText() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  return (resetsAt: string | null, now: number) => {
    if (!resetsAt) return null
    const phrase = resetPhrase(resetsAt, now, locale)
    if (!phrase) return null
    if (phrase.kind === "at") return t("resetAt", { time: phrase.text })
    if (phrase.hours === 0 && phrase.minutes === 0) return t("resetSoon")
    return phrase.hours > 0
      ? t("resetInHours", { hours: phrase.hours, minutes: phrase.minutes })
      : t("resetInMinutes", { minutes: phrase.minutes })
  }
}

export function WindowBar({
  window,
  readout,
  now,
  meta,
}: {
  window: UsageWindow
  readout: LimitsReadout
  now: number
  /** Replaces the reset time (a spend window shows its money instead). */
  meta?: string | null
}) {
  const t = useTranslations("UsageLimits")
  const label = useWindowLabel()
  const resetText = useResetText()
  const tone = usageTone(window.used_percent)
  const pct = shownPercent(window.used_percent, readout)
  const trailing = meta ?? resetText(window.resets_at, now)
  return (
    <div data-testid="usage-window">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-muted-foreground">
          {label(window)}
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          <span className={cn("font-medium", TONE_TEXT[tone])}>
            {t(readout === "used" ? "percentUsed" : "percentLeft", { pct })}
          </span>
          {trailing ? <span> · {trailing}</span> : null}
        </span>
      </div>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-4xl bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={label(window)}
      >
        <div
          className={cn(
            "h-full rounded-4xl transition-[width]",
            TONE_BAR[tone]
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

function money(balance: UsageBalance, amount: number, locale: string) {
  return balance.unit.kind === "currency"
    ? formatMoney(amount, balance.unit.code, locale)
    : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(amount)
}

/** One line for a report's money, where a popover has room for no more:
 *  what is left, else what was spent this month, else the first other. */
export function useHeadlineBalance() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  return (figures: UsageFigures): string | null => {
    const balances = figures.balances
    const left = balances.find(
      (b) => b.id.startsWith("balance:") && b.remaining != null
    )
    if (left?.remaining != null) return money(left, left.remaining, locale)
    const month = balances.find((b) => b.id === "spend_monthly")
    if (month?.used != null)
      return `${t("spendMonth")} ${money(month, month.used, locale)}`
    for (const balance of balances) {
      const amount = balance.remaining ?? balance.used
      if (amount == null) continue
      const label =
        balance.id === "extra_usage"
          ? t("extraUsage")
          : balance.id === "credits"
            ? t("credits")
            : balance.label
      return `${label} ${money(balance, amount, locale)}`
    }
    return null
  }
}

function Balances({ figures }: { figures: UsageFigures }) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const balances = figures.balances
  if (balances.length === 0) return null
  const byId = (id: string) => balances.find((b) => b.id === id)
  const rows: React.ReactNode[] = []

  // DeepSeek: what is left, per currency, and how it splits.
  for (const balance of balances.filter((b) => b.id.startsWith("balance:"))) {
    if (balance.remaining == null) continue
    rows.push(
      <div key={balance.id}>
        <div className="flex items-baseline gap-2">
          <span className="text-xl font-semibold tabular-nums">
            {money(balance, balance.remaining, locale)}
          </span>
          <span className="text-xs text-muted-foreground">{t("balance")}</span>
        </div>
        {balance.topped_up != null || balance.granted != null ? (
          <div className="mt-0.5 flex gap-3 text-xs text-muted-foreground tabular-nums">
            {balance.topped_up != null ? (
              <span>
                {t("toppedUp")}{" "}
                <b className="font-medium text-foreground">
                  {money(balance, balance.topped_up, locale)}
                </b>
              </span>
            ) : null}
            {balance.granted != null ? (
              <span>
                {t("granted")}{" "}
                <b className="font-medium text-foreground">
                  {money(balance, balance.granted, locale)}
                </b>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  // OpenRouter: what the key spent.
  const month = byId("spend_monthly")
  const day = byId("spend_daily")
  const week = byId("spend_weekly")
  if (month?.used != null || day?.used != null || week?.used != null) {
    rows.push(
      <div key="spend">
        {month?.used != null ? (
          <div className="flex items-baseline gap-2">
            <span className="text-xl font-semibold tabular-nums">
              {money(month, month.used, locale)}
            </span>
            <span className="text-xs text-muted-foreground">
              {t("spendMonth")}
            </span>
          </div>
        ) : null}
        <div className="mt-0.5 flex gap-3 text-xs text-muted-foreground tabular-nums">
          {day?.used != null ? (
            <span>
              {t("spendToday")}{" "}
              <b className="font-medium text-foreground">
                {money(day, day.used, locale)}
              </b>
            </span>
          ) : null}
          {week?.used != null ? (
            <span>
              {t("spendWeek")}{" "}
              <b className="font-medium text-foreground">
                {money(week, week.used, locale)}
              </b>
            </span>
          ) : null}
        </div>
      </div>
    )
  }

  // Claude extra usage and Codex credits: one line each.
  for (const balance of balances) {
    if (balance.id.startsWith("balance:") || balance.id.startsWith("spend_"))
      continue
    const label =
      balance.id === "extra_usage"
        ? t("extraUsage")
        : balance.id === "credits"
          ? t("credits")
          : balance.label
    const value =
      balance.used != null && balance.limit != null
        ? `${money(balance, balance.used, locale)} / ${money(balance, balance.limit, locale)}`
        : balance.remaining != null
          ? money(balance, balance.remaining, locale)
          : balance.used != null
            ? money(balance, balance.used, locale)
            : null
    if (!value) continue
    rows.push(
      <div
        key={balance.id}
        className="flex items-baseline justify-between gap-2 text-xs"
      >
        <span className="text-muted-foreground">{label}</span>
        <span className="font-medium tabular-nums">{value}</span>
      </div>
    )
  }
  return rows.length ? <div className="space-y-2">{rows}</div> : null
}

export function useProblemText() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  return (problem: UsageProblem, now: number) => {
    switch (problem.kind) {
      case "not_signed_in":
        return t("problem.notSignedIn")
      case "expired":
        return t("problem.expired", {
          agent: getAgentLabel(problem.refreshed_by),
        })
      case "rejected":
        return t("problem.rejected", { status: problem.status })
      case "rate_limited": {
        const at = Date.parse(problem.until)
        const time = Number.isNaN(at)
          ? ""
          : new Date(at).toLocaleTimeString(locale, {
              hour: "2-digit",
              minute: "2-digit",
            })
        return at > now
          ? t("problem.rateLimited", { time })
          : t("problem.rateLimitedOver")
      }
      case "no_subscription":
        return problem.message
          ? t("problem.noSubscriptionWith", { message: problem.message })
          : t("problem.noSubscription")
      case "outdated":
        return t("problem.outdated", { version: problem.min_version })
      case "failed":
        return t("problem.failed", { message: problem.message })
    }
  }
}

const BIGMODEL_CONSOLE_URL =
  "https://open.bigmodel.cn/finance-center/finance/overview"
const CODEBUDDY_GLOBAL_CONSOLE_URL = "https://www.codebuddy.ai"
const CODEBUDDY_CN_CONSOLE_URL = "https://copilot.tencent.com"

export function parseBigModelPaygConnected(report: UsageReport): number | null {
  if (report.source !== "zhipu") return null
  if (report.state.kind !== "unavailable") return null
  const prob = report.state.problem
  if (prob.kind !== "no_subscription") return null
  const msg = "message" in prob && typeof prob.message === "string" ? prob.message : ""
  if (!msg.startsWith("bigmodel_payg_connected:")) return null
  const count = Number(msg.slice("bigmodel_payg_connected:".length))
  return Number.isFinite(count) ? count : 0
}

export function parseCodeBuddyConsoleLink(
  report: UsageReport
): { variant: "global" | "cn"; signedIn: boolean; url: string } | null {
  if (report.state.kind !== "unavailable") return null
  const prob = report.state.problem
  if (prob.kind !== "no_subscription") return null
  const msg = "message" in prob && typeof prob.message === "string" ? prob.message : ""
  if (!msg.startsWith("codebuddy_console_link:")) return null
  const parts = msg.split(":")
  const variant = parts[1] === "cn" ? "cn" : "global"
  const signedIn = parts[2] !== "signed_out"
  return {
    variant,
    signedIn,
    url: variant === "cn" ? CODEBUDDY_CN_CONSOLE_URL : CODEBUDDY_GLOBAL_CONSOLE_URL,
  }
}

interface LocalTokenSpendSnapshot {
  ok: boolean
  month: string
  byAgent: Record<
    string,
    {
      turns: number
      conversations: number
      inputTokens: number
      outputTokens: number
      totalTokens: number
    }
  >
}

let cachedLocalSpend: { fetchedAt: number; data: LocalTokenSpendSnapshot } | null = null

function useLocalMonthlyTokenSpend(enabled: boolean): LocalTokenSpendSnapshot | null {
  const [data, setData] = useState<LocalTokenSpendSnapshot | null>(() =>
    cachedLocalSpend && Date.now() - cachedLocalSpend.fetchedAt < 60_000
      ? cachedLocalSpend.data
      : null
  )
  useEffect(() => {
    if (!enabled) return
    if (cachedLocalSpend && Date.now() - cachedLocalSpend.fetchedAt < 60_000) {
      setData(cachedLocalSpend.data)
      return
    }
    if (typeof fetch !== "function") return
    let cancelled = false
    fetch("/api/custom/local-token-spend", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (cancelled || !res?.ok) return
        cachedLocalSpend = { fetchedAt: Date.now(), data: res }
        setData(res)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [enabled])
  return enabled ? data : null
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function isUnsupportedConsoleReport(report: UsageReport): boolean {
  return (
    parseBigModelPaygConnected(report) !== null ||
    parseCodeBuddyConsoleLink(report) !== null
  )
}

export function UsageLimitCard({
  report,
  readout,
  now,
  pending = false,
  onRefresh,
}: {
  report: UsageReport
  readout: LimitsReadout
  now: number
  pending?: boolean
  onRefresh: (id: string) => void
}) {
  const t = useTranslations("UsageLimits")
  const tExt = useTranslations("extensions.B7")
  const locale = useLocale()
  const problemText = useProblemText()
  const titleOf = useReportTitle()
  const sourceOf = useExtensionReportSource()
  const extensionName = useExtensionName()
  const figures = figuresOf(report.state)
  const stale = report.state.kind === "unavailable" && figures !== null
  const iconAgent = reportIconAgent(report)
  const fromExtension = report.source === "extension"
  const isProvider = !iconAgent && !fromExtension
  const title = titleOf(report)
  const origin = fromExtension ? sourceOf(report) : null
  const live =
    report.live_at !== null && now - Date.parse(report.live_at) < LIVE_FOR_MS
  const agentNames = report.agents.map(getAgentLabel).join(t("agentSeparator"))
  const checkedAt = report.live_at ?? report.succeeded_at ?? report.checked_at
  const windows = figures ? orderWindows(figures.windows) : []
  const extra = figures?.balances.find((b) => b.id === "extra_usage")
  const busy = report.fetching || pending

  const bigModelPaygModels = parseBigModelPaygConnected(report)
  const codeBuddyInfo = parseCodeBuddyConsoleLink(report)
  const isZh = locale.startsWith("zh")
  const localSpend = useLocalMonthlyTokenSpend(
    bigModelPaygModels !== null || codeBuddyInfo !== null
  )
  const localSpendEntry = (() => {
    if (!localSpend?.byAgent) return null
    if (codeBuddyInfo?.variant === "cn") {
      return localSpend.byAgent["custom:codebuddy-cn"] ?? null
    }
    if (codeBuddyInfo?.variant === "global") {
      return localSpend.byAgent["codebuddy"] ?? localSpend.byAgent["code_buddy"] ?? null
    }
    if (bigModelPaygModels !== null) {
      return localSpend.byAgent["z_code"] ?? localSpend.byAgent["bigmodel"] ?? null
    }
    return null
  })()

  // Optional inline manual plan badge editor (for providers like Antigravity whose CLI does not report plan tier)
  const allowManualPlanEdit = report.source === "antigravity"
  const [editingPlan, setEditingPlan] = useState(false)
  const [planDraft, setPlanDraft] = useState(report.plan_label ?? "")
  const [localPlanOverride, setLocalPlanOverride] = useState<string | null>(null)
  const [savingPlan, setSavingPlan] = useState(false)
  const effectivePlanLabel = localPlanOverride ?? report.plan_label

  const saveManualPlan = async (val: string) => {
    const trimmed = val.trim()
    setSavingPlan(true)
    try {
      const res = await fetch("/api/custom/usage-overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: report.source, planLabel: trimmed }),
      })
      if (res.ok) {
        setLocalPlanOverride(trimmed || null)
        setEditingPlan(false)
        onRefresh(report.id)
      }
    } catch {
      // ignore offline
    } finally {
      setSavingPlan(false)
    }
  }

  let note: { text: string; tone: "amber" | "gray" } | null = null
  if (bigModelPaygModels !== null || codeBuddyInfo !== null) {
    note = null
  } else if (report.state.kind === "unavailable") {
    const base = problemText(report.state.problem, now)
    const lastAt = report.succeeded_at ?? report.live_at
    note = {
      text:
        stale && lastAt
          ? `${base} ${t("staleSince", { ago: timeAgo(lastAt, now, locale) })}`
          : base,
      tone:
        report.state.problem.kind === "failed" ||
        report.state.problem.kind === "rate_limited"
          ? "gray"
          : "amber",
    }
  } else if (report.state.kind === "not_fetched") {
    note = {
      text: busy
        ? t("fetching")
        : report.refresh === "manual"
          ? t("notFetchedManual")
          : t("notFetched"),
      tone: "gray",
    }
  }

  return (
    <article
      data-testid="usage-limit-card"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <header className="flex flex-col gap-1.5">
        <div className="flex items-start gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center">
            <UsageReportIcon
              report={report}
              className={iconAgent ? "size-6.5" : "size-5.5"}
            />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[0.875rem] leading-snug font-semibold">
              {title}
            </h3>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {[
                report.account_label ? maskAccount(report.account_label) : null,
                agentNames
                  ? t(isProvider ? "boundBy" : "usedBy", { agents: agentNames })
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1 pt-0.5">
            {checkedAt ? (
              <span className="whitespace-nowrap text-[0.6875rem] text-muted-foreground">
                {timeAgo(checkedAt, now, locale)}
              </span>
            ) : null}
            <UsageReportRefreshButton
              report={report}
              onRefresh={onRefresh}
              pending={pending}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {isProvider ? <Badge>{t("badgeProvider")}</Badge> : null}
          {origin ? (
            <Badge className="max-w-full min-w-0">
              <span className="truncate">
                {tExt("fromExtension", {
                  name: extensionName(origin.extension),
                })}
              </span>
            </Badge>
          ) : null}
          {effectivePlanLabel ? (
            <Badge
              className={cn(
                report.source === "cursor" || report.source === "antigravity"
                  ? "bg-primary/10 text-primary"
                  : undefined
              )}
            >
              {effectivePlanLabel}
            </Badge>
          ) : null}
          {allowManualPlanEdit ? (
            <button
              type="button"
              onClick={() => {
                setPlanDraft(effectivePlanLabel ?? "Pro")
                setEditingPlan((v) => !v)
              }}
              className="inline-flex min-h-5 shrink-0 items-center gap-0.5 rounded-4xl border border-border/70 px-1.5 py-0.5 text-[0.625rem] whitespace-nowrap leading-none text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
              title={isZh ? "标注当前订阅套餐（官方接口返回后会自动覆盖）" : "Set plan badge"}
            >
              <Pencil className="size-2.5 shrink-0" />
              <span>
                {effectivePlanLabel
                  ? isZh
                    ? "改套餐"
                    : "Plan"
                  : isZh
                    ? "标套餐"
                    : "Set Plan"}
              </span>
            </button>
          ) : null}
          {live ? (
            <Badge className="text-emerald-700 dark:text-emerald-400">
              <span className="size-1.5 shrink-0 rounded-full bg-current" />
              {t("badgeLive")}
            </Badge>
          ) : null}
          {report.refresh === "manual" ? (
            <Badge>{t("badgeManual")}</Badge>
          ) : null}
        </div>
      </header>

      {editingPlan ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-2 text-xs">
          {["Pro", "Free", "Ultra", "Team"].map((preset) => (
            <button
              key={preset}
              type="button"
              disabled={savingPlan}
              onClick={() => void saveManualPlan(preset)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                effectivePlanLabel === preset
                  ? "border-primary bg-primary/10 font-medium text-primary"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              )}
            >
              {preset}
            </button>
          ))}
          <input
            type="text"
            value={planDraft}
            onChange={(e) => setPlanDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void saveManualPlan(planDraft)
            }}
            placeholder={isZh ? "自定义套餐名" : "Custom plan"}
            className="h-6 w-24 rounded-md border border-border bg-background px-2 text-[11px] outline-none focus:border-primary"
          />
          <button
            type="button"
            disabled={savingPlan}
            onClick={() => void saveManualPlan(planDraft)}
            className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:opacity-90"
          >
            {isZh ? "保存" : "Save"}
          </button>
        </div>
      ) : null}

      {codeBuddyInfo !== null ? (
        <div
          role="status"
          className={cn(
            "flex flex-col gap-2 rounded-md border px-2.5 py-2 text-xs leading-relaxed",
            codeBuddyInfo.signedIn
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
              : "border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-300"
          )}
        >
          <div className="flex items-start gap-1.5">
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {codeBuddyInfo.signedIn
                ? isZh
                  ? `已检测到本机 ${codeBuddyInfo.variant === "cn" ? "CodeBuddy CN" : "CodeBuddy (国际版)"} 登录态。官方 ACP 协议暂未开放剩余积分查询接口。`
                  : `${codeBuddyInfo.variant === "cn" ? "CodeBuddy CN" : "CodeBuddy (Global)"} local sign-in detected. Its ACP protocol does not expose a credits balance endpoint yet.`
                : isZh
                  ? `尚未登录，请在终端运行隔离命令 ${codeBuddyInfo.variant === "cn" ? "codebuddy-cn" : "codebuddy-global"} 完成授权（避免国内外账号串号）。`
                  : `Not signed in. Run isolated CLI ${codeBuddyInfo.variant === "cn" ? "codebuddy-cn" : "codebuddy-global"} in terminal.`}
            </span>
          </div>
          {localSpendEntry && localSpendEntry.totalTokens > 0 ? (
            <div className="rounded bg-background/60 px-2 py-1 text-[11px] text-foreground/80">
              {isZh
                ? `本月本机统计 (${localSpend?.month})：${formatCompactTokens(localSpendEntry.totalTokens)} tokens · ${localSpendEntry.turns} 轮 / ${localSpendEntry.conversations} 会话`
                : `Local ${localSpend?.month}: ${formatCompactTokens(localSpendEntry.totalTokens)} tokens · ${localSpendEntry.turns} turns`}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <a
              href={codeBuddyInfo.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:opacity-80"
            >
              <span>
                {isZh ? "前往官网控制台查看剩余积分" : "Open Console to Check Credits"}
              </span>
              <ExternalLink className="size-3" />
            </a>
            <code className="rounded bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {codeBuddyInfo.variant === "cn" ? "codebuddy-cn" : "codebuddy-global"}
            </code>
          </div>
        </div>
      ) : null}

      {bigModelPaygModels !== null ? (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-2 text-xs leading-relaxed text-emerald-800 dark:text-emerald-300"
        >
          <div className="flex items-start gap-1.5">
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {isZh
                ? `按量 API Key 已连通${bigModelPaygModels > 0 ? `（可用 ${bigModelPaygModels} 个模型）` : ""}。智谱开放平台暂未对外开放普通 API 钱包余额查询接口。`
                : `Pay-as-you-go API key verified${bigModelPaygModels > 0 ? ` (${bigModelPaygModels} models available)` : ""}. BigModel does not expose a public wallet balance API for standard API keys.`}
            </span>
          </div>
          {localSpendEntry && localSpendEntry.totalTokens > 0 ? (
            <div className="rounded bg-background/60 px-2 py-1 text-[11px] text-foreground/80">
              {isZh
                ? `本月本机统计 (${localSpend?.month})：${formatCompactTokens(localSpendEntry.totalTokens)} tokens · ${localSpendEntry.turns} 轮 / ${localSpendEntry.conversations} 会话`
                : `Local ${localSpend?.month}: ${formatCompactTokens(localSpendEntry.totalTokens)} tokens · ${localSpendEntry.turns} turns`}
            </div>
          ) : null}
          <div>
            <a
              href={BIGMODEL_CONSOLE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:opacity-80"
            >
              <span>
                {isZh ? "前往智谱控制台查看余额" : "Open BigModel Billing Console"}
              </span>
              <ExternalLink className="size-3" />
            </a>
          </div>
        </div>
      ) : null}

      {note ? (
        <p
          role="status"
          className={cn(
            "rounded-md px-2.5 py-1.5 text-xs leading-relaxed",
            note.tone === "amber"
              ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
              : "bg-muted text-muted-foreground"
          )}
        >
          {note.text}
        </p>
      ) : null}

      {windows.length > 0 ? (
        <div className={cn("space-y-3", stale && "opacity-60")}>
          {windows.map((window) => (
            <WindowBar
              key={window.id}
              window={window}
              readout={readout}
              now={now}
              meta={
                window.id === "monthly_spend" &&
                extra?.used != null &&
                extra.limit != null &&
                extra.unit.kind === "currency"
                  ? `${formatMoney(extra.used, extra.unit.code, locale)} / ${formatMoney(extra.limit, extra.unit.code, locale)}`
                  : undefined
              }
            />
          ))}
        </div>
      ) : null}

      {figures ? (
        <div className={cn(stale && "opacity-60")}>
          <Balances
            figures={
              // The spend window already says what extra usage cost.
              windows.some((w) => w.id === "monthly_spend")
                ? {
                    ...figures,
                    balances: figures.balances.filter(
                      (b) => b.id !== "extra_usage"
                    ),
                  }
                : figures
            }
          />
        </div>
      ) : null}

      {figures?.reset_credits ? (
        <p className="text-xs text-muted-foreground">
          {t("resetCredits", { count: figures.reset_credits })}
        </p>
      ) : null}
    </article>
  )
}

function Badge({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <span
      className={cn(
        "inline-flex min-h-5 max-w-full shrink-0 items-center gap-1 rounded-4xl bg-muted px-2 py-0.5 text-[0.6875rem] leading-tight font-medium whitespace-nowrap text-muted-foreground",
        className
      )}
    >
      {children}
    </span>
  )
}
