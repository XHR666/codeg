/**
 * Pure Multi-Agent Group Collaboration Helpers.
 *
 * Ensures:
 * 1. Picking an existing conversation can bind the host agent directly to its
 *    original `folderConversationId` so its native multi-turn memory is preserved.
 * 2. Confirming collaboration prompt injection AFTER creating the room/inviting
 *    agents still delivers the collaboration protocol to every member (even if
 *    a member already holds an existing `conversationId`).
 */

export function bindSourceConversationMembers(
  members,
  sourceConversation,
  reuseSourceSession = true
) {
  const sc = sourceConversation && typeof sourceConversation === "object" ? sourceConversation : null;
  const sourceConvId =
    sc && typeof sc.folderConversationId === "number" ? sc.folderConversationId : null;
  const sourceAgent = sc && typeof sc.agentType === "string" ? sc.agentType : null;

  return (Array.isArray(members) ? members : []).map((m) => {
    const isSourceHost = Boolean(
      reuseSourceSession &&
        sourceConvId !== null &&
        sourceAgent &&
        m.agentType === sourceAgent
    );
    return {
      ...m,
      conversationId: isSourceHost ? sourceConvId : m.conversationId ?? null,
      isSourceHost,
      promptInjectedApplied: Boolean(m.promptInjectedApplied),
      seedContextApplied: isSourceHost ? true : Boolean(m.seedContextApplied),
    };
  });
}

export function buildMemberTurnPrompt({
  group,
  member,
  routing,
  recentTranscript,
  rosterLine,
  defaultCollabPrompt,
}) {
  const promptParts = [];
  let markPromptInjectedApplied = false;
  let markSeedContextApplied = false;

  const shouldInjectProtocol =
    group.promptInjected === true && !member.promptInjectedApplied;
  if (shouldInjectProtocol) {
    promptParts.push(
      `=== 多智能体群组协作协议 ===\n${group.collabPrompt || defaultCollabPrompt}`
    );
    promptParts.push(
      `=== 你的身份与房间成员 ===\n你是：${member.displayName} (${member.agentType})${
        member.rolePrompt ? `\n你的专属职责：${member.rolePrompt}` : ""
      }\n本群成员：\n${rosterLine}`
    );
    markPromptInjectedApplied = true;
  }

  // Host agent reusing its original conversation already holds native history;
  // invited peer agents receive imported seedContext once on their first turn.
  const shouldInjectSeed =
    Boolean(group.seedContext) &&
    !member.isSourceHost &&
    !member.seedContextApplied;
  if (shouldInjectSeed) {
    promptParts.push(`=== 从原会话导入的背景上下文 ===\n${group.seedContext}`);
    markSeedContextApplied = true;
  }

  promptParts.push(`=== 群组最近对话记录 ===\n${recentTranscript}`);
  promptParts.push(
    routing.isBroadcast
      ? `=== 当前指示 ===\n用户向全员（${
          routing.mentions?.length ? "@所有人" : "全体默认可见"
        }）发出了上述最新消息，请从「${member.displayName}」的视角简洁回复。`
      : `=== 当前指示 ===\n用户专门 @ 了 ${(routing.mentions || []).join(
          "、"
        )}（包含你），请重点针对上述最新消息回复。`
  );

  return {
    promptText: promptParts.join("\n\n"),
    markPromptInjectedApplied,
    markSeedContextApplied,
  };
}
