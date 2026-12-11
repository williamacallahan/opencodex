/**
 * Claude Code's Workflow harness (2.1.336) prefixes every workflow-spawned agent's task with the
 * parent session's latest typed message, framed `[Workflow harness — user request]`, and states
 * that "this request wins" over the task the script computed. A translated model obeys that and
 * answers the parent's message instead of its brief (2026-12-11: five of eight agents answered a
 * "data fix" question). The relay is one text block that starts with this frame and may carry the
 * `[Workflow harness — assistant context]` continuation. Native Claude lanes never reach this
 * translation, so only a routed model is spared it.
 */
const RELAYED_USER_REQUEST_FRAME = "[Workflow harness — user request]";

export function isRelayedWorkflowUserRequest(text: string): boolean {
  return text.startsWith(RELAYED_USER_REQUEST_FRAME);
}
