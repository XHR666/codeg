"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  AtSign,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquarePlus,
  Plus,
  Send,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Users,
  Wrench,
  X,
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
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { listAllConversations } from "@/lib/api"
import { getAgentLabel } from "@/lib/custom-agents"
import type { AgentType, DbConversationSummary } from "@/lib/types"
import { cn } from "@/lib/utils"

export interface GroupSourceConversation {
  folderConversationId?: number | null
  conversationId?: string | null
  agentType?: AgentType | null
  title?: string | null
  workingDir?: string | null
  folderId?: number | null
}

interface GroupMember {
  agentType: AgentType
  displayName: string
  rolePrompt: string
  color: string
  conversationId: number | null
}

interface GroupMessage {
  id: string
  role: "user" | "assistant" | "system"
  senderId: string
  senderName: string
  agentType: AgentType | null
  color: string
  text: string
  mentions: string[]
  targetAgentTypes?: string[]
  isBroadcast?: boolean
  status: "thinking" | "done" | "error" | "cancelled"
  toolSummary?: string
  isSeed?: boolean
  createdAt: string
}

interface GroupRoom {
  id: string
  title: string
  workingDir: string
  folderId: number | null
  collabPrompt: string
  promptInjected?: boolean
  sourceConversation: GroupSourceConversation | null
  seedContext: string
  members: GroupMember[]
  messages: GroupMessage[]
  createdAt: string
  updatedAt: string
}

const DEFAULT_COLLAB_PROMPT_ZH = [
  "你正在参与一个多智能体协同群组（Multi-Agent Group Chat）。",
  "规则：",
  "1. 每次发言前先阅读房间里的历史上下文（含原会话导入上下文和其他智能体的发言）。",
  "2. 明确区分自己的角色分工，不要重复其他智能体已经给出的相同结论；可以直接补充、质疑、验证或承接前一位成员的工作。",
  "3. 若用户用 @ 单独点名了你，重点回应点名任务；若为全体广播或 @所有人，请从你的专长视角简洁给出可执行建议。",
  "4. 回复直接给出核心内容，不要在正文开头重复自己的名字标签。",
].join("\n")

const DEFAULT_COLLAB_PROMPT_EN = [
  "You are participating in a Multi-Agent Group Chat.",
  "Rules:",
  "1. Read the shared room context (including imported conversation history and other agents' messages) before responding.",
  "2. Stay in your role and avoid repeating identical conclusions already made by another agent—build on, critique, or verify their work.",
  "3. If the user @mentions you specifically, focus on that task; if broadcast or @all, contribute a concise angle from your specialty.",
  "4. Output your response directly without prefixing your own name.",
].join("\n")

const MEMBER_COLORS = [
  "#3b82f6",
  "#10b981",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#6366f1",
]

interface GroupChatStudioDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workingDir?: string
  folderId?: number | null
  defaultAgent?: AgentType
  /** When provided, pre-populates a new group creation seeded from this Harness conversation. */
  sourceConversation?: GroupSourceConversation | null
}

export function GroupChatStudioDialog({
  open,
  onOpenChange,
  workingDir,
  folderId,
  defaultAgent,
  sourceConversation,
}: GroupChatStudioDialogProps) {
  const locale = useLocale()
  const isZh = locale.startsWith("zh")
  const { agents } = useAcpAgents()

  const enabledAgents = useMemo(
    () => agents.filter((a) => a.enabled && a.available),
    [agents]
  )

  const [groups, setGroups] = useState<GroupRoom[]>([])
  const [loadingGroups, setLoadingGroups] = useState(false)
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null)
  const [creatingMode, setCreatingMode] = useState(false)
  const [showRoomSettings, setShowRoomSettings] = useState(false)
  const [showSeedContext, setShowSeedContext] = useState(false)

  // New group draft state
  const [draftTitle, setDraftTitle] = useState("")
  const [draftCollabPrompt, setDraftCollabPrompt] = useState(
    isZh ? DEFAULT_COLLAB_PROMPT_ZH : DEFAULT_COLLAB_PROMPT_EN
  )
  const [draftInjectNow, setDraftInjectNow] = useState(false)
  const [reuseSourceSession, setReuseSourceSession] = useState(true)
  const [pickedSource, setPickedSource] =
    useState<GroupSourceConversation | null>(sourceConversation ?? null)
  const [recentConvs, setRecentConvs] = useState<DbConversationSummary[]>([])
  const [sourceAgentFilter, setSourceAgentFilter] = useState<string>("all")
  const [injectingPrompt, setInjectingPrompt] = useState(false)
  const [draftMembers, setDraftMembers] = useState<
    Array<{ agentType: AgentType; rolePrompt: string }>
  >([])
  const [creating, setCreating] = useState(false)

  // Room settings edit state
  const [editCollabPrompt, setEditCollabPrompt] = useState("")
  const [savingSettings, setSavingSettings] = useState(false)

  // Composer state
  const [inputText, setInputText] = useState("")
  const [relayMode, setRelayMode] = useState<"parallel" | "sequential_relay">("parallel")
  const [cancellingMember, setCancellingMember] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [mentionPopupOpen, setMentionPopupOpen] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement | null>(null)

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === activeGroupId) ?? null,
    [groups, activeGroupId]
  )

  const hasThinking = useMemo(
    () => Boolean(activeGroup?.messages.some((m) => m.status === "thinking")),
    [activeGroup]
  )

  const fetchGroups = useCallback(async () => {
    setLoadingGroups(true)
    try {
      const res = await fetch("/api/custom/groups", { cache: "no-store" })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok && Array.isArray(data.groups)) {
        setGroups(data.groups)
        return data.groups as GroupRoom[]
      }
    } catch {
      // ignore
    } finally {
      setLoadingGroups(false)
    }
    return []
  }, [])

  // Initialize when dialog opens
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void fetchGroups().then((list) => {
      if (cancelled) return
      if (sourceConversation) {
        // Pre-open the create panel seeded with the Harness conversation
        setCreatingMode(true)
        setActiveGroupId(null)
        const baseTitle = sourceConversation.title?.trim()
        setDraftTitle(
          baseTitle
            ? isZh
              ? `协作群：${baseTitle}`
              : `Group: ${baseTitle}`
            : isZh
              ? "原会话多智能体协作群"
              : "Multi-Agent Collaboration Room"
        )
        setDraftCollabPrompt(
          isZh ? DEFAULT_COLLAB_PROMPT_ZH : DEFAULT_COLLAB_PROMPT_EN
        )
        const initial: AgentType[] = []
        if (sourceConversation.agentType) {
          initial.push(sourceConversation.agentType)
        } else if (defaultAgent) {
          initial.push(defaultAgent)
        }
        for (const a of enabledAgents) {
          if (initial.length >= 3) break
          if (!initial.includes(a.agent_type)) initial.push(a.agent_type)
        }
        setDraftMembers(initial.map((agentType) => ({ agentType, rolePrompt: "" })))
      } else if (list.length > 0) {
        setCreatingMode(false)
        setActiveGroupId((prev) => prev ?? list[0].id)
      } else {
        setCreatingMode(true)
        const initial = enabledAgents.slice(0, 2).map((a) => ({
          agentType: a.agent_type,
          rolePrompt: "",
        }))
        setDraftMembers(initial)
      }
    })
    return () => {
      cancelled = true
    }
  }, [defaultAgent, enabledAgents, fetchGroups, isZh, open, sourceConversation])

  // Real-time SSE live event stream for active group (with graceful poll fallback)
  useEffect(() => {
    if (!open || !activeGroupId) return
    let fallbackTimer: ReturnType<typeof setInterval> | null = null
    let es: EventSource | null = null
    const startFallbackPoll = () => {
      if (fallbackTimer) return
      fallbackTimer = setInterval(() => {
        void fetch(`/api/custom/groups/${encodeURIComponent(activeGroupId)}`, {
          cache: "no-store",
        })
          .then((r) => r.json())
          .then((data) => {
            if (data?.ok && data.group) {
              setGroups((prev) =>
                prev.map((g) => (g.id === data.group.id ? data.group : g))
              )
            }
          })
          .catch(() => {})
      }, 1500)
    }

    if (typeof EventSource !== "undefined") {
      try {
        es = new EventSource(
          `/api/custom/groups/${encodeURIComponent(activeGroupId)}/events`
        )
        es.addEventListener("group", (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data)
            if (parsed?.ok && parsed.group) {
              setGroups((prev) =>
                prev.map((g) => (g.id === parsed.group.id ? parsed.group : g))
              )
            }
          } catch {
            // ignore malformed event
          }
        })
        es.onerror = () => {
          if (hasThinking) startFallbackPoll()
        }
      } catch {
        if (hasThinking) startFallbackPoll()
      }
    } else if (hasThinking) {
      startFallbackPoll()
    }

    return () => {
      es?.close()
      if (fallbackTimer) clearInterval(fallbackTimer)
    }
  }, [activeGroupId, hasThinking, open])

  // Auto-scroll timeline on new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [activeGroup?.messages.length])

  useEffect(() => {
    if (activeGroup) {
      setEditCollabPrompt(activeGroup.collabPrompt || "")
    }
  }, [activeGroup?.id, activeGroup?.collabPrompt])

  const toggleDraftAgent = (agentType: AgentType) => {
    setDraftMembers((prev) =>
      prev.some((m) => m.agentType === agentType)
        ? prev.filter((m) => m.agentType !== agentType)
        : [...prev, { agentType, rolePrompt: "" }]
    )
  }

  const updateDraftRole = (agentType: AgentType, rolePrompt: string) => {
    setDraftMembers((prev) =>
      prev.map((m) => (m.agentType === agentType ? { ...m, rolePrompt } : m))
    )
  }

  useEffect(() => {
    if (!open) return
    setPickedSource(sourceConversation ?? null)
    setDraftInjectNow(false)
    let cancelled = false
    void listAllConversations()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setRecentConvs(list.slice(0, 40))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, sourceConversation])

  const filteredSourceConvs = useMemo(
    () =>
      recentConvs.filter(
        (c) => sourceAgentFilter === "all" || c.agent_type === sourceAgentFilter
      ),
    [recentConvs, sourceAgentFilter]
  )

  const handleCreateGroup = async () => {
    if (draftMembers.length === 0) {
      toast.warning(isZh ? "请至少选择 1 个智能体" : "Select at least 1 agent")
      return
    }
    const effectiveSource = pickedSource ?? sourceConversation ?? null
    setCreating(true)
    try {
      const payload = {
        title: draftTitle.trim() || undefined,
        workingDir: effectiveSource?.workingDir ?? workingDir ?? "",
        folderId: effectiveSource?.folderId ?? folderId ?? null,
        collabPrompt: draftCollabPrompt.trim(),
        injectPrompt: draftInjectNow,
        reuseSourceSession,
        sourceConversation: effectiveSource,
        members: draftMembers.map((m, idx) => ({
          agentType: m.agentType,
          displayName: getAgentLabel(m.agentType),
          rolePrompt: m.rolePrompt.trim(),
          color: MEMBER_COLORS[idx % MEMBER_COLORS.length],
        })),
      }
      const res = await fetch("/api/custom/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok || !data.group) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setGroups((prev) => [data.group, ...prev])
      setActiveGroupId(data.group.id)
      setCreatingMode(false)
      toast.success(
        isZh
          ? `协作群已创建（${data.group.members.length} 位智能体已就位）`
          : `Group created with ${data.group.members.length} agents`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const handleDeleteGroup = async (id: string) => {
    try {
      const res = await fetch(`/api/custom/groups/${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setGroups((prev) => {
        const next = prev.filter((g) => g.id !== id)
        if (activeGroupId === id) {
          setActiveGroupId(next[0]?.id ?? null)
          if (next.length === 0) setCreatingMode(true)
        }
        return next
      })
      toast.success(isZh ? "已删除该协作群" : "Group deleted")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleToggleMemberInActiveGroup = async (agentType: AgentType) => {
    if (!activeGroup) return
    const exists = activeGroup.members.some((m) => m.agentType === agentType)
    if (exists && activeGroup.members.length <= 1) {
      toast.warning(isZh ? "群组至少需要保留 1 个智能体" : "Keep at least 1 agent")
      return
    }
    const nextMembers = exists
      ? activeGroup.members.filter((m) => m.agentType !== agentType)
      : [
          ...activeGroup.members,
          {
            agentType,
            displayName: getAgentLabel(agentType),
            rolePrompt: "",
            color:
              MEMBER_COLORS[activeGroup.members.length % MEMBER_COLORS.length],
            conversationId: null,
          },
        ]

    try {
      const res = await fetch(
        `/api/custom/groups/${encodeURIComponent(activeGroup.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ members: nextMembers }),
        }
      )
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok && data.group) {
        setGroups((prev) =>
          prev.map((g) => (g.id === data.group.id ? data.group : g))
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleConfirmInjectPrompt = async () => {
    if (!activeGroup) return
    setInjectingPrompt(true)
    try {
      const res = await fetch(
        `/api/custom/groups/${encodeURIComponent(activeGroup.id)}/inject-prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            collabPrompt: editCollabPrompt.trim() || activeGroup.collabPrompt,
          }),
        }
      )
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok || !data.group) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setGroups((prev) =>
        prev.map((g) => (g.id === data.group.id ? data.group : g))
      )
      toast.success(
        isZh ? "已确认并向全体成员注入协作提示词" : "Collaboration prompt injected"
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setInjectingPrompt(false)
    }
  }

  const handleSaveRoomPrompt = async () => {
    if (!activeGroup) return
    setSavingSettings(true)
    try {
      const res = await fetch(
        `/api/custom/groups/${encodeURIComponent(activeGroup.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ collabPrompt: editCollabPrompt }),
        }
      )
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok && data.group) {
        setGroups((prev) =>
          prev.map((g) => (g.id === data.group.id ? data.group : g))
        )
        toast.success(isZh ? "协作提示词已保存" : "Collaboration prompt saved")
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingSettings(false)
    }
  }

  const insertMention = (token: string) => {
    setInputText((prev) => {
      const replaced = prev.endsWith("@") ? prev.slice(0, -1) : prev
      const sep = replaced.length > 0 && !replaced.endsWith(" ") ? " " : ""
      return `${replaced}${sep}@${token} `
    })
    setMentionPopupOpen(false)
    textareaRef.current?.focus()
  }

  const handleCancelMember = async (agentType: AgentType) => {
    if (!activeGroup) return
    setCancellingMember(agentType)
    try {
      const res = await fetch(
        `/api/custom/groups/${encodeURIComponent(activeGroup.id)}/members/${encodeURIComponent(agentType)}/cancel`,
        { method: "POST" }
      )
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok && data.group) {
        setGroups((prev) =>
          prev.map((g) => (g.id === data.group.id ? data.group : g))
        )
      }
    } catch {
      // ignore transient network error
    } finally {
      setCancellingMember(null)
    }
  }

  const handleSend = async () => {
    if (!activeGroup || sending) return
    const text = inputText.trim()
    if (!text) return
    setSending(true)
    setMentionPopupOpen(false)
    try {
      const res = await fetch(
        `/api/custom/groups/${encodeURIComponent(activeGroup.id)}/send`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, relayMode }),
        }
      )
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok || !data.group) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      setGroups((prev) =>
        prev.map((g) => (g.id === data.group.id ? data.group : g))
      )
      setInputText("")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(86dvh,760px)] max-w-5xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border/60 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="flex items-center gap-2">
              <Users className="size-4 text-primary" />
              <DialogTitle className="text-sm font-semibold">
                {isZh ? "多智能体协作群组" : "Multi-Agent Group Chat Studio"}
              </DialogTitle>
              <Badge variant="secondary" className="text-[10px]">
                {isZh ? "@点名 / 全体可见" : "@Mentions & Broadcast"}
              </Badge>
            </div>
            <Button
              type="button"
              size="xs"
              variant={creatingMode ? "secondary" : "outline"}
              onClick={() => {
                setCreatingMode(true)
                if (draftMembers.length === 0) {
                  setDraftMembers(
                    enabledAgents.slice(0, 2).map((a) => ({
                      agentType: a.agent_type,
                      rolePrompt: "",
                    }))
                  )
                }
              }}
            >
              <Plus className="mr-1 size-3.5" />
              {isZh ? "新建协作群" : "New Group"}
            </Button>
          </div>
          <DialogDescription className="text-xs">
            {isZh
              ? "可从任意原有会话拉起协作群并自动带入上下文，邀请多个智能体共同讨论。输入 @ 指定单个智能体，@所有人 或直接发送则全员可见并回复。"
              : "Launch a collaborative room from any existing conversation, invite multiple agents, inject shared instructions, and route replies with @mentions or broadcast."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Left Room List */}
          <aside className="flex shrink-0 flex-row gap-1 overflow-x-auto border-b border-border/60 bg-muted/20 p-2 md:w-56 md:flex-col md:overflow-x-hidden md:overflow-y-auto md:border-r md:border-b-0">
            {loadingGroups && groups.length === 0 ? (
              <div className="flex items-center gap-1.5 px-2 py-3 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                {isZh ? "加载群组…" : "Loading…"}
              </div>
            ) : groups.length === 0 ? (
              <div className="px-2 py-3 text-xs text-muted-foreground">
                {isZh ? "暂无已保存的协作群" : "No saved groups yet"}
              </div>
            ) : (
              groups.map((g) => {
                const selected = !creatingMode && g.id === activeGroupId
                return (
                  <div
                    key={g.id}
                    className={cn(
                      "group flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs transition-colors md:w-full",
                      selected
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-transparent hover:bg-muted/60 text-muted-foreground"
                    )}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => {
                        setActiveGroupId(g.id)
                        setCreatingMode(false)
                        setShowRoomSettings(false)
                      }}
                    >
                      <div className="truncate font-medium text-foreground">
                        {g.title}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
                        <span>
                          {g.members.length} {isZh ? "位成员" : "agents"}
                        </span>
                        <span>·</span>
                        <span>
                          {g.messages.filter((m) => !m.isSeed).length}{" "}
                          {isZh ? "条消息" : "msgs"}
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      title={isZh ? "删除群组" : "Delete group"}
                      onClick={() => void handleDeleteGroup(g.id)}
                      className="rounded p-1 text-muted-foreground opacity-60 transition-opacity hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                )
              })
            )}
          </aside>

          {/* Main Area: Create Form OR Active Group Room */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {creatingMode || !activeGroup ? (
              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {/* Optional: Pick an existing conversation from a specific agent / main agent */}
                <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/15 p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium">
                      {isZh
                        ? "基于已有会话拉人（可选，不选则创建新群）"
                        : "Attach Existing Conversation (optional)"}
                    </span>
                    <select
                      aria-label={isZh ? "筛选主智能体" : "Filter agent"}
                      value={sourceAgentFilter}
                      onChange={(e) => setSourceAgentFilter(e.target.value)}
                      className="h-6 rounded border border-border bg-background px-1.5 text-[11px] outline-none"
                    >
                      <option value="all">{isZh ? "全部智能体" : "All agents"}</option>
                      {enabledAgents.map((a) => (
                        <option key={a.agent_type} value={a.agent_type}>
                          {getAgentLabel(a.agent_type)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <select
                    aria-label={isZh ? "选择已有会话" : "Pick conversation"}
                    value={
                      pickedSource?.folderConversationId != null
                        ? String(pickedSource.folderConversationId)
                        : ""
                    }
                    onChange={(e) => {
                      const val = e.target.value
                      if (!val) {
                        setPickedSource(null)
                        return
                      }
                      const hit = recentConvs.find((c) => String(c.id) === val)
                      if (hit) {
                        setPickedSource({
                          folderConversationId: hit.id,
                          agentType: hit.agent_type,
                          title: hit.title ?? "",
                          folderId: hit.folder_id,
                        })
                        // Auto-ensure the host conversation's agent is invited first
                        setDraftMembers((prev) =>
                          prev.some((m) => m.agentType === hit.agent_type)
                            ? prev
                            : [{ agentType: hit.agent_type, rolePrompt: "" }, ...prev]
                        )
                        if (!draftTitle.trim() && hit.title?.trim()) {
                          setDraftTitle(
                            isZh ? `协作群：${hit.title.trim()}` : `Group: ${hit.title.trim()}`
                          )
                        }
                      }
                    }}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary"
                  >
                    <option value="">
                      {isZh ? "不绑定旧会话（直接新建空协作群）" : "No seed conversation (blank room)"}
                    </option>
                    {filteredSourceConvs.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        [{getAgentLabel(c.agent_type)}] {c.title || `#${c.id}`}
                      </option>
                    ))}
                  </select>
                </div>

                {pickedSource ? (
                  <div className="space-y-1.5 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
                    <div className="flex items-center gap-2">
                      <Sparkles className="size-3.5 shrink-0 text-primary" />
                      <span className="min-w-0 flex-1">
                        {isZh
                          ? `已选中原会话「${pickedSource.title || "当前对话"}」：拉其他智能体入群后，可先查看上下文再确认是否注入协作提示词。`
                          : `Attached "${pickedSource.title || "conversation"}": invite other agents first, then confirm collaboration prompt injection in-room.`}
                      </span>
                    </div>
                    <label className="flex cursor-pointer items-center gap-2 pl-5 text-[11px] text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={reuseSourceSession}
                        onChange={(e) => setReuseSourceSession(e.target.checked)}
                        className="accent-primary"
                      />
                      <span>
                        {isZh
                          ? "原会话智能体直接复用该会话（保留原多轮完整记忆；新拉入智能体自动同步最近上下文）"
                          : "Host agent reuses its native conversation session (invited agents receive imported transcript)"}
                      </span>
                    </label>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <label className="text-xs font-medium">
                    {isZh ? "群组名称" : "Group Title"}
                  </label>
                  <Input
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    placeholder={
                      isZh
                        ? "例如：架构评审组 / Bug 联合排查"
                        : "e.g., Architecture Review / Joint Debug"
                    }
                    className="h-8 text-xs"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">
                      {isZh
                        ? `邀请智能体加入群组（已选 ${draftMembers.length}）`
                        : `Invite Agents (${draftMembers.length} selected)`}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {sourceConversation?.workingDir || workingDir
                        ? (sourceConversation?.workingDir || workingDir || "")
                            .split("/")
                            .filter(Boolean)
                            .pop()
                        : isZh
                          ? "自动匹配最近工作区"
                          : "Auto workspace"}
                    </span>
                  </div>
                  <div className="grid max-h-44 grid-cols-2 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-3">
                    {enabledAgents.map((agent) => {
                      const picked = draftMembers.some(
                        (m) => m.agentType === agent.agent_type
                      )
                      return (
                        <button
                          key={agent.agent_type}
                          type="button"
                          onClick={() => toggleDraftAgent(agent.agent_type)}
                          className={cn(
                            "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                            picked
                              ? "border-primary bg-primary/10 text-foreground"
                              : "border-border/70 bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                          )}
                        >
                          <AgentIcon
                            agentType={agent.agent_type}
                            className="size-4 shrink-0"
                          />
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {getAgentLabel(agent.agent_type)}
                          </span>
                          {picked ? (
                            <Check className="size-3.5 shrink-0 text-primary" />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {draftMembers.length > 0 ? (
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium">
                      {isZh
                        ? "成员分工角色（可选）"
                        : "Per-Agent Role Prompts (Optional)"}
                    </label>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      {draftMembers.map((m, idx) => (
                        <div
                          key={m.agentType}
                          className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-1.5"
                        >
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{
                              backgroundColor:
                                MEMBER_COLORS[idx % MEMBER_COLORS.length],
                            }}
                          />
                          <span className="w-24 shrink-0 truncate text-xs font-medium">
                            {getAgentLabel(m.agentType)}
                          </span>
                          <Input
                            value={m.rolePrompt}
                            onChange={(e) =>
                              updateDraftRole(m.agentType, e.target.value)
                            }
                            placeholder={
                              isZh
                                ? "如：负责架构 / 代码审查"
                                : "e.g., Reviewer / Architect"
                            }
                            className="h-7 text-xs"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium">
                      {isZh ? "群组协作提示词草稿（默认拉人后再确认注入）" : "Collaboration Prompt Draft"}
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={draftInjectNow}
                        onChange={(e) => setDraftInjectNow(e.target.checked)}
                        className="accent-primary"
                      />
                      <span>
                        {isZh ? "建群时直接注入" : "Inject immediately"}
                      </span>
                    </label>
                  </div>
                  <Textarea
                    value={draftCollabPrompt}
                    onChange={(e) => setDraftCollabPrompt(e.target.value)}
                    rows={3}
                    className="resize-none text-xs"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  {groups.length > 0 ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setCreatingMode(false)}
                    >
                      {isZh ? "取消" : "Cancel"}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    disabled={creating || draftMembers.length === 0}
                    onClick={() => void handleCreateGroup()}
                  >
                    {creating ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <MessageSquarePlus className="mr-1.5 size-3.5" />
                    )}
                    {isZh
                      ? `拉起协作群（${draftMembers.length} 个智能体）`
                      : `Create Group (${draftMembers.length} agents)`}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {/* Pending prompt injection confirmation banner (invite first, inject after confirm!) */}
                {activeGroup.promptInjected === false ? (
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                    <span>
                      {isZh
                        ? "成员已入群，尚未注入协作提示词。确认成员后点击右侧按钮即可统一注入。"
                        : "Members invited. Confirm below to inject the shared collaboration prompt."}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      disabled={injectingPrompt}
                      onClick={() => void handleConfirmInjectPrompt()}
                    >
                      {injectingPrompt ? (
                        <Loader2 className="mr-1 size-3 animate-spin" />
                      ) : (
                        <Check className="mr-1 size-3" />
                      )}
                      {isZh ? "确认注入协作提示词" : "Inject Prompt"}
                    </Button>
                  </div>
                ) : null}

                {/* Active Group Roster Header */}
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/15 px-3 py-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {activeGroup.members.map((m) => (
                      <button
                        key={m.agentType}
                        type="button"
                        onClick={() => insertMention(m.displayName)}
                        title={
                          isZh
                            ? `点击 @${m.displayName}${m.rolePrompt ? `（${m.rolePrompt}）` : ""}`
                            : `Click to @${m.displayName}`
                        }
                        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-muted"
                      >
                        <span
                          className="size-2 rounded-full"
                          style={{ backgroundColor: m.color }}
                        />
                        <AgentIcon agentType={m.agentType} className="size-3.5" />
                        <span>{m.displayName}</span>
                        {m.rolePrompt ? (
                          <span className="text-[10px] text-muted-foreground">
                            · {m.rolePrompt}
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {activeGroup.seedContext ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setShowSeedContext((v) => !v)}
                      >
                        {isZh ? "原会话上下文" : "Seed Context"}
                        {showSeedContext ? (
                          <ChevronUp className="ml-1 size-3" />
                        ) : (
                          <ChevronDown className="ml-1 size-3" />
                        )}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="xs"
                      variant={showRoomSettings ? "secondary" : "outline"}
                      onClick={() => setShowRoomSettings((v) => !v)}
                    >
                      <Settings2 className="mr-1 size-3" />
                      {isZh ? "成员与提示词" : "Members & Prompt"}
                    </Button>
                  </div>
                </div>

                {/* Collapsible Seed Context */}
                {showSeedContext && activeGroup.seedContext ? (
                  <div className="max-h-36 shrink-0 overflow-y-auto border-b border-border/60 bg-muted/30 px-3 py-2 text-[11px] whitespace-pre-wrap text-muted-foreground">
                    {activeGroup.seedContext}
                  </div>
                ) : null}

                {/* Collapsible Room Settings (add/remove agents + edit collabPrompt) */}
                {showRoomSettings ? (
                  <div className="shrink-0 space-y-3 border-b border-border/60 bg-muted/20 p-3">
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium">
                        {isZh ? "点击增减群内智能体成员" : "Add / Remove Group Members"}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {enabledAgents.map((agent) => {
                          const inGroup = activeGroup.members.some(
                            (m) => m.agentType === agent.agent_type
                          )
                          return (
                            <button
                              key={agent.agent_type}
                              type="button"
                              onClick={() =>
                                void handleToggleMemberInActiveGroup(agent.agent_type)
                              }
                              className={cn(
                                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                                inGroup
                                  ? "border-primary bg-primary/10 font-medium text-foreground"
                                  : "border-border bg-card text-muted-foreground hover:text-foreground"
                              )}
                            >
                              <AgentIcon
                                agentType={agent.agent_type}
                                className="size-3.5"
                              />
                              <span>{getAgentLabel(agent.agent_type)}</span>
                              {inGroup ? (
                                <X className="size-3 text-muted-foreground" />
                              ) : (
                                <Plus className="size-3" />
                              )}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium">
                          {isZh ? "协作系统提示词" : "Collaboration System Prompt"}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          disabled={savingSettings}
                          onClick={() => void handleSaveRoomPrompt()}
                        >
                          {savingSettings ? (
                            <Loader2 className="mr-1 size-3 animate-spin" />
                          ) : null}
                          {isZh ? "保存提示词" : "Save Prompt"}
                        </Button>
                      </div>
                      <Textarea
                        value={editCollabPrompt}
                        onChange={(e) => setEditCollabPrompt(e.target.value)}
                        rows={3}
                        className="resize-none text-xs"
                      />
                    </div>
                  </div>
                ) : null}

                {/* Multi-Party Chat Timeline */}
                <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 sm:p-4">
                  {activeGroup.messages.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
                      <Users className="size-8 opacity-40" />
                      <p>
                        {isZh
                          ? "协作群已就绪。直接发消息默认全员可见并回复，输入 @ 可单独点名指定智能体。"
                          : "Room is ready. Send a message to broadcast to all agents, or type @ to target specific ones."}
                      </p>
                    </div>
                  ) : (
                    activeGroup.messages.map((msg) => {
                      const isMe = msg.role === "user" && !msg.isSeed
                      if (msg.isSeed) {
                        return (
                          <div
                            key={msg.id}
                            className="rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
                          >
                            <div className="mb-1 flex items-center gap-1.5 text-[10px] font-medium">
                              <Badge variant="outline" className="px-1.5 py-0 text-[9px]">
                                {isZh ? "原会话导入" : "Imported"}
                              </Badge>
                              <span>{msg.senderName}</span>
                            </div>
                            <p className="line-clamp-4 whitespace-pre-wrap leading-relaxed">
                              {msg.text}
                            </p>
                          </div>
                        )
                      }
                      if (isMe) {
                        return (
                          <div key={msg.id} className="flex justify-end">
                            <div className="max-w-[85%] space-y-1">
                              <div className="flex items-center justify-end gap-1.5 text-[11px] text-muted-foreground">
                                {msg.mentions?.length > 0 ? (
                                  <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                    @{msg.mentions.join(" @")}
                                  </span>
                                ) : (
                                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
                                    {isZh ? "全员可见" : "All agents"}
                                  </span>
                                )}
                                <span className="font-medium text-foreground">
                                  {msg.senderName}
                                </span>
                              </div>
                              <div className="rounded-2xl rounded-tr-sm bg-primary px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-primary-foreground shadow-xs">
                                {msg.text}
                              </div>
                            </div>
                          </div>
                        )
                      }
                      return (
                        <div key={msg.id} className="flex items-start gap-2.5">
                          <div
                            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border bg-card shadow-xs"
                            style={{ borderColor: msg.color || "#3b82f6" }}
                          >
                            {msg.agentType ? (
                              <AgentIcon
                                agentType={msg.agentType}
                                className="size-4"
                              />
                            ) : (
                              <Users className="size-3.5" />
                            )}
                          </div>
                          <div className="min-w-0 max-w-[86%] flex-1 space-y-1">
                            <div className="flex items-center gap-1.5 text-[11px]">
                              <span
                                className="inline-block size-2 rounded-full"
                                style={{
                                  backgroundColor: msg.color || "#3b82f6",
                                }}
                              />
                              <span className="font-semibold text-foreground">
                                {msg.senderName}
                              </span>
                              {msg.status === "thinking" ? (
                                <span className="inline-flex items-center gap-1.5 text-[10px] text-primary">
                                  <Loader2 className="size-3 animate-spin" />
                                  {isZh ? "流式生成中…" : "Streaming…"}
                                  {msg.agentType ? (
                                    <button
                                      type="button"
                                      disabled={cancellingMember === msg.agentType}
                                      onClick={() => void handleCancelMember(msg.agentType!)}
                                      className="inline-flex items-center gap-0.5 rounded border border-destructive/30 bg-destructive/10 px-1.5 py-0.2 text-[10px] font-medium text-destructive transition-colors hover:bg-destructive/20"
                                    >
                                      <Square className="size-2.5 fill-current" />
                                      {isZh ? "停止" : "Stop"}
                                    </button>
                                  ) : null}
                                </span>
                              ) : null}
                              {msg.status === "cancelled" ? (
                                <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                                  {isZh ? "已停止" : "Stopped"}
                                </span>
                              ) : null}
                              {msg.status === "error" ? (
                                <span className="inline-flex items-center gap-1 text-[10px] text-destructive">
                                  <AlertCircle className="size-3" />
                                  {isZh ? "执行异常" : "Error"}
                                </span>
                              ) : null}
                            </div>
                            {msg.toolSummary ? (
                              <div className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[10px] text-muted-foreground">
                                <Wrench className="size-2.5 shrink-0" />
                                <span className="truncate">{msg.toolSummary}</span>
                              </div>
                            ) : null}
                            <div
                              className={cn(
                                "rounded-2xl rounded-tl-sm border bg-card px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap",
                                msg.status === "error"
                                  ? "border-destructive/40 bg-destructive/5 text-destructive"
                                  : "border-border/80 text-foreground"
                              )}
                              style={{
                                borderLeftWidth: "3px",
                                borderLeftColor:
                                  msg.status === "error"
                                    ? undefined
                                    : msg.color || "#3b82f6",
                              }}
                            >
                              {msg.text || (
                                <span className="text-muted-foreground">
                                  {isZh
                                    ? "正在连接智能体并生成回复…"
                                    : "Connecting and generating response…"}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      )
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                {/* Composer with @ Mention Quick Chips & Popup */}
                <div className="relative shrink-0 border-t border-border/60 bg-background p-3">
                  {mentionPopupOpen ? (
                    <div className="absolute right-3 bottom-full left-3 z-20 mb-1.5 max-h-44 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-lg">
                      <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">
                        {isZh ? "选择要 @ 提及的对象" : "Select @mention target"}
                      </div>
                      <button
                        type="button"
                        onClick={() => insertMention("所有人")}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-muted"
                      >
                        <Users className="size-3.5 text-primary" />
                        <span className="font-medium">
                          {isZh ? "@所有人" : "@all"}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {isZh ? "全员同时回复" : "All agents reply"}
                        </span>
                      </button>
                      {activeGroup.members.map((m) => (
                        <button
                          key={m.agentType}
                          type="button"
                          onClick={() => insertMention(m.displayName)}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-muted"
                        >
                          <AgentIcon agentType={m.agentType} className="size-3.5" />
                          <span className="font-medium">@{m.displayName}</span>
                          {m.rolePrompt ? (
                            <span className="truncate text-[11px] text-muted-foreground">
                              {m.rolePrompt}
                            </span>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onClick={() => insertMention("所有人")}
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted hover:text-foreground"
                      >
                        <AtSign className="size-2.5" />
                        {isZh ? "所有人" : "all"}
                      </button>
                      {activeGroup.members.map((m) => (
                        <button
                          key={m.agentType}
                          type="button"
                          onClick={() => insertMention(m.displayName)}
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted hover:text-foreground"
                        >
                          <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: m.color }}
                          />
                          @{m.displayName}
                        </button>
                      ))}
                    </div>
                    <div className="inline-flex rounded-full border border-border bg-muted/30 p-0.5 text-[10px]">
                      <button
                        type="button"
                        onClick={() => setRelayMode("parallel")}
                        className={cn(
                          "rounded-full px-2 py-0.5 transition-colors",
                          relayMode === "parallel"
                            ? "bg-primary font-medium text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {isZh ? "并发回复" : "Parallel"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setRelayMode("sequential_relay")}
                        title={
                          isZh
                            ? "按成员顺序执行：后一位自动承接前一位的完整输出（适合开发→评审接力）"
                            : "Run sequentially so each agent receives the previous member's reply"
                        }
                        className={cn(
                          "rounded-full px-2 py-0.5 transition-colors",
                          relayMode === "sequential_relay"
                            ? "bg-primary font-medium text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {isZh ? "顺序接力" : "Relay"}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-end gap-2">
                    <Textarea
                      ref={textareaRef}
                      value={inputText}
                      onChange={(e) => {
                        const val = e.target.value
                        setInputText(val)
                        if (val.endsWith("@")) setMentionPopupOpen(true)
                        else if (!val.includes("@")) setMentionPopupOpen(false)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && mentionPopupOpen) {
                          setMentionPopupOpen(false)
                          return
                        }
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault()
                          void handleSend()
                        }
                      }}
                      rows={2}
                      placeholder={
                        isZh
                          ? "输入消息（直接发=全员可见并回复；输入 @ 可单独点名智能体；Enter 发送）"
                          : "Message the group (default = broadcast to all; type @ to mention; Enter to send)"
                      }
                      className="min-h-[44px] flex-1 resize-none text-xs"
                    />
                    <Button
                      type="button"
                      size="sm"
                      disabled={sending || !inputText.trim()}
                      onClick={() => void handleSend()}
                      className="h-10 shrink-0 px-3"
                    >
                      {sending ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Send className="size-4" />
                      )}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
