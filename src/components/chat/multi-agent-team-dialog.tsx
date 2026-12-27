"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Check,
  CheckCircle2,
  Copy,
  GitBranch,
  Layers,
  Loader2,
  Rocket,
  Terminal,
  Users,
  XCircle,
} from "lucide-react"
import { useLocale } from "next-intl"
import { toast } from "sonner"

import { AgentIcon } from "@/components/agent-icon"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import {
  acpConnect,
  acpPrompt,
  createChatConversation,
  createConversation,
  getDelegationSettings,
  setDelegationSettings,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import type { AgentType } from "@/lib/types"
import { cn } from "@/lib/utils"

type TeamMode = "delegate" | "parallel"

interface DispatchProgress {
  agentType: AgentType
  status: "pending" | "running" | "done" | "error"
  conversationId?: number
  folderId?: number
  message?: string
}

interface MultiAgentTeamDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  folderId: number
  workingDir?: string
  defaultCoordinator: AgentType
  /** Called in Coordinator + Delegate mode to populate & send the structured delegation brief. */
  onInjectDelegationPrompt?: (prompt: string) => void
  /** Called after Parallel dispatch creates & launches conversations so workspace can refresh/focus. */
  onParallelDispatched?: (
    created: Array<{
      agentType: AgentType
      conversationId: number
      folderId: number
    }>
  ) => void
}

export function MultiAgentTeamDialog({
  open,
  onOpenChange,
  folderId,
  workingDir,
  defaultCoordinator,
  onInjectDelegationPrompt,
  onParallelDispatched,
}: MultiAgentTeamDialogProps) {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")
  const { agents } = useAcpAgents()

  const enabledAgents = useMemo(
    () => agents.filter((a) => a.enabled && a.available),
    [agents]
  )

  const [mode, setMode] = useState<TeamMode>("delegate")
  const [coordinator, setCoordinator] = useState<AgentType>(defaultCoordinator)
  const [selectedAgents, setSelectedAgents] = useState<AgentType[]>([])
  const [taskPrompt, setTaskPrompt] = useState("")
  const [dispatching, setDispatching] = useState(false)
  const [progress, setProgress] = useState<DispatchProgress[]>([])

  useEffect(() => {
    if (!open) return
    setCoordinator(defaultCoordinator)
    setProgress([])
    // Pre-select up to 2 complementary specialists when empty.
    setSelectedAgents((prev) => {
      if (prev.length > 0) return prev
      const others = enabledAgents
        .map((a) => a.agent_type)
        .filter((t) => t !== defaultCoordinator)
        .slice(0, 2)
      return others.length > 0 ? [defaultCoordinator, ...others] : [defaultCoordinator]
    })
  }, [defaultCoordinator, enabledAgents, open])

  const toggleAgent = useCallback((agentType: AgentType) => {
    setSelectedAgents((prev) =>
      prev.includes(agentType)
        ? prev.filter((a) => a !== agentType)
        : [...prev, agentType]
    )
  }, [])

  const specialistAgents = useMemo(
    () => selectedAgents.filter((a) => a !== coordinator),
    [coordinator, selectedAgents]
  )

  const handleDispatch = useCallback(async () => {
    const trimmed = taskPrompt.trim()
    if (!trimmed) {
      toast.warning(isZh ? "请先输入协同任务描述" : "Please enter a task prompt")
      return
    }

    if (mode === "delegate") {
      const workers =
        specialistAgents.length > 0
          ? specialistAgents
          : enabledAgents
              .map((a) => a.agent_type)
              .filter((t) => t !== coordinator)
              .slice(0, 2)
      if (workers.length === 0) {
        toast.warning(
          isZh
            ? "请至少选择 1 个协助执行的专家智能体"
            : "Select at least 1 specialist agent"
        )
        return
      }
      setDispatching(true)
      try {
        // Ensure Codeg's built-in multi-agent delegation tool is active.
        const current = await getDelegationSettings().catch(() => null)
        if (current && !current.enabled) {
          await setDelegationSettings({ ...current, enabled: true })
        }
        const workerList = workers
          .map((w) => `- ${getAgentLabel(w)} (\`${w}\`)`)
          .join("\n")
        const brief = isZh
          ? [
              `【多智能体主从协同任务】`,
              `请你作为主协调者（${getAgentLabel(coordinator)}），将以下工作拆分并委派给选定的专家智能体并行推进，最后汇总验证输出统一结果：`,
              ``,
              `可用专家成员：`,
              workerList,
              ``,
              `核心任务目标：`,
              trimmed,
            ].join("\n")
          : [
              `[Multi-Agent Team Delegation]`,
              `Act as Coordinator (${getAgentLabel(coordinator)}). Decompose the task below and delegate sub-tasks to the selected specialist agents in parallel, then synthesize and verify the final result:`,
              ``,
              `Selected Specialists:`,
              workerList,
              ``,
              `Task Objective:`,
              trimmed,
            ].join("\n")

        onInjectDelegationPrompt?.(brief)
        toast.success(
          isZh
            ? `已启用委派并生成 ${workers.length + 1} 智能体协同指令`
            : `Delegation enabled & brief ready for ${workers.length + 1} agents`
        )
        onOpenChange(false)
      } catch (err) {
        toast.error(toErrorMessage(err))
      } finally {
        setDispatching(false)
      }
      return
    }

    // Parallel Multi-Agent Dispatch mode
    const targets = selectedAgents
    if (targets.length < 2) {
      toast.warning(
        isZh
          ? "并行对比模式请至少选择 2 个智能体"
          : "Select at least 2 agents for parallel dispatch"
      )
      return
    }

    setDispatching(true)
    setProgress(
      targets.map((agentType) => ({ agentType, status: "running" }))
    )

    const shortTitle = trimmed.replace(/\s+/g, " ").slice(0, 42)
    const created: Array<{
      agentType: AgentType
      conversationId: number
      folderId: number
    }> = []

    await Promise.all(
      targets.map(async (agentType) => {
        try {
          let convId: number
          let targetFolderId: number
          let cwd: string | undefined = workingDir

          if (folderId > 0) {
            convId = await createConversation(
              folderId,
              agentType,
              `[${getAgentLabel(agentType)}] ${shortTitle}`
            )
            targetFolderId = folderId
          } else {
            const res = await createChatConversation(
              agentType,
              `[${getAgentLabel(agentType)}] ${shortTitle}`
            )
            convId = res.conversationId
            targetFolderId = res.folderId
            cwd = res.folder.path
          }

          const connId = await acpConnect(
            agentType,
            cwd,
            undefined,
            null,
            null,
            convId
          )
          await acpPrompt(
            connId,
            [{ type: "text", text: trimmed }],
            targetFolderId,
            convId
          )

          created.push({
            agentType,
            conversationId: convId,
            folderId: targetFolderId,
          })
          setProgress((prev) =>
            prev.map((p) =>
              p.agentType === agentType
                ? {
                    ...p,
                    status: "done",
                    conversationId: convId,
                    folderId: targetFolderId,
                  }
                : p
            )
          )
        } catch (err) {
          const msg = toErrorMessage(err)
          setProgress((prev) =>
            prev.map((p) =>
              p.agentType === agentType
                ? { ...p, status: "error", message: msg }
                : p
            )
          )
        }
      })
    )

    setDispatching(false)
    if (created.length > 0) {
      onParallelDispatched?.(created)
      toast.success(
        isZh
          ? `已向 ${created.length}/${targets.length} 个智能体同步派发任务，请在左侧会话列表查看并行进度`
          : `Dispatched to ${created.length}/${targets.length} agents in parallel`
      )
    } else {
      toast.error(
        isZh
          ? "未能成功派发任何智能体，请检查登录状态或错误信息"
          : "Failed to dispatch to selected agents"
      )
    }
  }, [
    coordinator,
    enabledAgents,
    folderId,
    isZh,
    mode,
    onInjectDelegationPrompt,
    onOpenChange,
    onParallelDispatched,
    selectedAgents,
    specialistAgents,
    taskPrompt,
    workingDir,
  ])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4 text-primary" />
            {isZh ? "多智能体协同派发" : "Multi-Agent Team Dispatch"}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {isZh
              ? "让多个已启用的智能体共同负责同一项任务：支持主从分工委派，或同时创建多路并行会话实时对比。"
              : "Assign multiple enabled agents to the same job via Coordinator delegation or simultaneous parallel dispatch."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Mode Switch */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setMode("delegate")}
              className={cn(
                "flex flex-col gap-1 rounded-xl border p-3 text-left transition-all",
                mode === "delegate"
                  ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                  : "border-border hover:bg-muted/40"
              )}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <GitBranch className="h-3.5 w-3.5 text-primary" />
                {isZh ? "主从分工协同" : "Coordinator + Delegate"}
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground">
                {isZh
                  ? "自动开启委派能力，由主智能体拆解子任务并调用其他专家共同完成"
                  : "Enables delegation and sends a structured brief to delegate sub-tasks"}
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMode("parallel")}
              className={cn(
                "flex flex-col gap-1 rounded-xl border p-3 text-left transition-all",
                mode === "parallel"
                  ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                  : "border-border hover:bg-muted/40"
              )}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <Layers className="h-3.5 w-3.5 text-primary" />
                {isZh ? "多路并行同步执行" : "Parallel Multi-Agent"}
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground">
                {isZh
                  ? "同时向所有勾选智能体创建独立会话并立刻派发同一任务，实时对比结果"
                  : "Spawns independent sessions for all selected agents simultaneously"}
              </p>
            </button>
          </div>

          {/* Agent Picker Grid */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium">
                {mode === "delegate"
                  ? isZh
                    ? `选择参与成员（当前主协调：${getAgentLabel(coordinator)}）`
                    : `Select Team (Coordinator: ${getAgentLabel(coordinator)})`
                  : isZh
                    ? `勾选并行执行的智能体（已选 ${selectedAgents.length}）`
                    : `Select Parallel Agents (${selectedAgents.length})`}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {workingDir
                  ? workingDir.split("/").filter(Boolean).pop()
                  : isZh
                    ? "纯聊天模式"
                    : "Chat mode"}
              </span>
            </div>

            <div className="grid max-h-48 grid-cols-2 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-3">
              {enabledAgents.map((agent) => {
                const isSelected = selectedAgents.includes(agent.agent_type)
                const isCoord =
                  mode === "delegate" && coordinator === agent.agent_type
                return (
                  <button
                    key={agent.agent_type}
                    type="button"
                    onClick={() => toggleAgent(agent.agent_type)}
                    onDoubleClick={() => {
                      if (mode === "delegate") setCoordinator(agent.agent_type)
                    }}
                    className={cn(
                      "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-all",
                      isSelected
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/70 bg-muted/20 text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <AgentIcon
                      agentType={agent.agent_type}
                      className="size-4 shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {getAgentLabel(agent.agent_type)}
                    </span>
                    {isCoord && (
                      <Badge
                        variant="secondary"
                        className="px-1 py-0 text-[9px]"
                      >
                        {isZh ? "主" : "Lead"}
                      </Badge>
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Task Input */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium">
              {isZh ? "协同任务内容" : "Shared Task Prompt"}
            </label>
            <Textarea
              value={taskPrompt}
              onChange={(e) => setTaskPrompt(e.target.value)}
              rows={4}
              placeholder={
                isZh
                  ? "描述你想让这些智能体共同完成的目标、交付物与验收要求..."
                  : "Describe the goal, deliverables, and acceptance criteria..."
              }
              className="resize-none text-xs"
            />
          </div>

          {/* Live Parallel Progress */}
          {progress.length > 0 && (
            <div className="space-y-1.5 rounded-lg border bg-muted/20 p-2.5 text-xs">
              {progress.map((item) => (
                <div
                  key={item.agentType}
                  className="flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <AgentIcon
                      agentType={item.agentType}
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate font-medium">
                      {getAgentLabel(item.agentType)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 text-[11px]">
                    {item.status === "running" && (
                      <>
                        <Loader2 className="h-3 w-3 animate-spin text-primary" />
                        <span className="text-muted-foreground">
                          {isZh ? "连接派发中..." : "Dispatching..."}
                        </span>
                      </>
                    )}
                    {item.status === "done" && (
                      <>
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                        <span className="text-emerald-600 dark:text-emerald-400">
                          {isZh ? "已派发" : "Dispatched"}
                        </span>
                      </>
                    )}
                    {item.status === "error" && (
                      <>
                        <XCircle className="h-3.5 w-3.5 text-destructive" />
                        <span
                          className="max-w-[200px] truncate text-destructive"
                          title={item.message}
                        >
                          {item.message || (isZh ? "失败" : "Failed")}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={dispatching}
            >
              {isZh ? "关闭" : "Close"}
            </Button>
            <Button
              size="sm"
              onClick={() => void handleDispatch()}
              disabled={dispatching || !taskPrompt.trim()}
            >
              {dispatching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Rocket className="h-3.5 w-3.5" />
              )}
              {mode === "delegate"
                ? isZh
                  ? "注入主从协同指令"
                  : "Insert Delegation Brief"
                : isZh
                  ? `并行派发 (${selectedAgents.length})`
                  : `Dispatch Parallel (${selectedAgents.length})`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

const CLI_LOGIN_GUIDES = [
  { name: "Trae CLI (个人版)", cmd: "trae-cli login --personal", hint: "扫码或浏览器授权" },
  { name: "Trae CLI (从应用同步)", cmd: "trae-cli login --from-app", hint: "读取本机 Trae 登录态" },
  { name: "Google Antigravity (agy)", cmd: "agy login --no-browser", hint: "终端粘贴授权链接" },
  { name: "Cursor CLI", cmd: "cursor-agent login", hint: "系统密钥环自动同步额度" },
  { name: "Codex CLI", cmd: "codex login", hint: "OpenAI OAuth 授权" },
  { name: "Claude Code", cmd: "claude login", hint: "Anthropic 账号登录" },
  { name: "OpenCode", cmd: "opencode auth login", hint: "多供应商凭据" },
  { name: "CodeBuddy (国际版)", cmd: "codebuddy", hint: "首次运行按提示登录" },
  { name: "CodeBuddy CN (国内版)", cmd: "codebuddy-cn", hint: "微信/QQ 登录" },
  { name: "Qoder / CN", cmd: "qodercli", hint: "首次运行完成登录" },
  { name: "Muse Code (主号)", cmd: "muse login", hint: "主账号凭据" },
  { name: "GitHub CLI (gh)", cmd: "gh auth login", hint: "仓库/PR/Actions 授权" },
]

export function QuickLoginGuideDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)

  const handleCopy = (cmd: string) => {
    void navigator.clipboard?.writeText(cmd).then(() => {
      setCopiedCmd(cmd)
      toast.success(isZh ? `已复制命令：${cmd}` : `Copied: ${cmd}`)
      setTimeout(() => setCopiedCmd(null), 1800)
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[84dvh] max-w-lg flex-col overflow-hidden">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2 text-base">
            <Terminal className="h-4 w-4 text-primary" />
            {isZh ? "智能体 CLI 登录指引" : "Agent CLI Login Guide"}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {isZh
              ? "在终端运行对应命令完成一次授权登录，Codeg 将自动识别凭据与订阅额度（支持上下滚动查看全部 CLI）。"
              : "Run the corresponding CLI login command once in terminal; Codeg will automatically detect credentials and usage."}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain pr-1">
          {CLI_LOGIN_GUIDES.map((item) => (
            <div
              key={item.cmd}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-foreground">{item.name}</div>
                {item.hint ? (
                  <div className="text-[11px] text-muted-foreground">
                    {item.hint}
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {item.cmd}
                </code>
                <Button
                  size="xs"
                  variant="ghost"
                  className="h-6 w-6 p-0"
                  onClick={() => handleCopy(item.cmd)}
                  aria-label={`Copy ${item.cmd}`}
                >
                  {copiedCmd === item.cmd ? (
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
