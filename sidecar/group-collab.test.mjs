import test from "node:test";
import assert from "node:assert/strict";

import {
  bindSourceConversationMembers,
  buildMemberTurnPrompt,
} from "./group-collab.mjs";

test("bindSourceConversationMembers reuses host agent's existing conversationId when enabled", () => {
  const members = [
    { agentType: "codex", displayName: "Codex", rolePrompt: "", color: "#3b82f6", conversationId: null },
    { agentType: "claude_code", displayName: "Claude", rolePrompt: "Reviewer", color: "#10b981", conversationId: null },
  ];
  const bound = bindSourceConversationMembers(
    members,
    { folderConversationId: 42, agentType: "codex", title: "Existing Task" },
    true
  );

  assert.equal(bound[0].conversationId, 42);
  assert.equal(bound[0].isSourceHost, true);
  assert.equal(bound[0].promptInjectedApplied, false);
  assert.equal(bound[1].conversationId, null);
  assert.equal(bound[1].isSourceHost, false);
  assert.equal(bound[1].promptInjectedApplied, false);
});

test("buildMemberTurnPrompt injects collab prompt AFTER confirmation even when member already has a conversationId", () => {
  const group = {
    collabPrompt: "CUSTOM_COLLAB_RULE_XYZ",
    promptInjected: true,
    seedContext: "Prior 1-on-1 context from source conversation",
  };
  const hostMember = {
    agentType: "codex",
    displayName: "Codex",
    rolePrompt: "Lead",
    conversationId: 42,
    isSourceHost: true,
    promptInjectedApplied: false,
    seedContextApplied: false,
  };
  const peerMember = {
    agentType: "claude_code",
    displayName: "Claude",
    rolePrompt: "Reviewer",
    conversationId: 99, // Already chatted before user clicked "Confirm Inject"!
    isSourceHost: false,
    promptInjectedApplied: false,
    seedContextApplied: true,
  };

  const hostRes = buildMemberTurnPrompt({
    group,
    member: hostMember,
    routing: { isBroadcast: true, mentions: [] },
    recentTranscript: "[我]: Review this together",
    rosterLine: "- Codex\n- Claude",
    defaultCollabPrompt: "DEFAULT",
  });
  assert.match(hostRes.promptText, /CUSTOM_COLLAB_RULE_XYZ/);
  // Host agent reuses its native conversation, so it does NOT duplicate seedContext
  assert.doesNotMatch(hostRes.promptText, /Prior 1-on-1 context/);
  assert.equal(hostRes.markPromptInjectedApplied, true);

  const peerRes = buildMemberTurnPrompt({
    group,
    member: peerMember,
    routing: { isBroadcast: false, mentions: ["Claude"] },
    recentTranscript: "[我]: @Claude check edge cases",
    rosterLine: "- Codex\n- Claude",
    defaultCollabPrompt: "DEFAULT",
  });
  assert.match(peerRes.promptText, /CUSTOM_COLLAB_RULE_XYZ/);
  assert.equal(peerRes.markPromptInjectedApplied, true);

  // When promptInjected is still false (before user confirms), do NOT inject collab prompt
  const preConfirm = buildMemberTurnPrompt({
    group: { ...group, promptInjected: false },
    member: { ...peerMember, conversationId: null, seedContextApplied: false },
    routing: { isBroadcast: true, mentions: [] },
    recentTranscript: "[我]: Hi",
    rosterLine: "- Codex\n- Claude",
    defaultCollabPrompt: "DEFAULT",
  });
  assert.doesNotMatch(preConfirm.promptText, /CUSTOM_COLLAB_RULE_XYZ/);
  assert.match(preConfirm.promptText, /Prior 1-on-1 context/);
  assert.equal(preConfirm.markPromptInjectedApplied, false);
  assert.equal(preConfirm.markSeedContextApplied, true);
});
