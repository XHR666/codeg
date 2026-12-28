import { beforeEach, describe, expect, it } from "vitest"
import type { UsageLimitsSnapshot, UsageReport } from "@/lib/types"
import { useUsageLimitsStore } from "./usage-limits-store"

function makeReport(partial: Partial<UsageReport> & { id: string }): UsageReport {
  return {
    source: "cursor",
    provider_name: null,
    account_label: null,
    plan_label: null,
    agents: [],
    state: { kind: "not_fetched" },
    checked_at: null,
    succeeded_at: null,
    live_at: null,
    refresh: "auto",
    retry_at: null,
    next_read_at: null,
    fetching: false,
    rejections: [],
    ...partial,
  }
}

describe("useUsageLimitsStore enriched report preservation across raw WS pushes", () => {
  beforeEach(() => {
    useUsageLimitsStore.setState({ snapshot: null })
  })

  it("keeps codebuddy cards and live cursor report when a raw WS snapshot omits or downgrades them", () => {
    const enriched: UsageLimitsSnapshot = {
      generation: "1",
      revision: 1,
      settings: {
        enabled: true,
        interval_mins: 15,
        disabled_agents: [],
        status_bar: true,
      },
      agents: [],
      reports: [
        makeReport({
          id: "cursor:default",
          source: "cursor",
          plan_label: "Free",
          state: {
            kind: "available",
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                scope_label: "Free Plan",
                used_percent: 0,
                resets_at: null,
                duration_mins: 10080,
                model_scope: [],
              },
            ],
            balances: [],
            reset_credits: null,
          },
        }),
        makeReport({
          id: "codebuddy:cn",
          source: "extension",
          provider_name: "CodeBuddy CN",
          plan_label: "已登录 · 官网查积分",
          agents: ["code_buddy"],
          state: {
            kind: "unavailable",
            problem: {
              kind: "no_subscription",
              message: "codebuddy_console_link:cn:signed_in",
            },
            last: null,
          },
        }),
      ],
    }

    const rawWsSnapshot: UsageLimitsSnapshot = {
      generation: "1",
      revision: 2,
      settings: {
        enabled: true,
        interval_mins: 15,
        disabled_agents: [],
        status_bar: true,
      },
      agents: [],
      reports: [
        makeReport({
          id: "cursor:default",
          source: "cursor",
          state: {
            kind: "unavailable",
            problem: {
              kind: "failed",
              message:
                "cursor-agent keeps its sign-in in the system secret store, which codeg does not read",
            },
            last: null,
          },
        }),
        makeReport({
          id: "antigravity:default",
          source: "antigravity",
          state: { kind: "not_fetched" },
        }),
      ],
    }

    useUsageLimitsStore.getState().offer(enriched)
    useUsageLimitsStore.getState().offer(rawWsSnapshot)

    const current = useUsageLimitsStore.getState().snapshot
    expect(current?.reports.some((r) => r.id === "codebuddy:cn")).toBe(true)
    const cursor = current?.reports.find((r) => r.id === "cursor:default")
    expect(cursor?.state.kind).toBe("available")
    expect(cursor?.plan_label).toBe("Free")
    expect(current?.reports.some((r) => r.id === "antigravity:default")).toBe(true)
  })
})
