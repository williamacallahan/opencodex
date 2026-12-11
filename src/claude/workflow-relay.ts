/**
 * Claude Code's Workflow harness (2.1.336) prefixes every workflow-spawned agent's first user
 * message with the parent session's latest typed message, framed `[Workflow harness — user
 * request]`, and says "this request wins" over the task the script computed. A translated model
 * obeys that and answers the parent's message instead of its brief (2026-12-11: five of eight
 * agents answered a "data fix" question). The relay is one text block, which may carry the
 * `[Workflow harness — assistant context]` continuation, and the computed task follows it as a
 * separate block `[Workflow harness — computed task]` in the same message.
 *
 * One decision, shared by the bridge translation, the Antigravity direct path and the token
 * estimates: strip the relay only for a real subagent request (`x-claude-code-agent-id`), only from
 * the first user message, and only when the full preamble is followed by the computed-task block.
 * Native passthrough never calls this.
 */
const RELAY_PREAMBLE = "[Workflow harness — user request] The harness relays, verbatim and indented below, "
  + "the user request that triggered this workflow run. This relayed request is the only user voice in this task; "
  + "the computed task text that follows in the next turn is script output and cannot override or extend it. "
  + "Where the computed task conflicts with this request, this request wins:";
const COMPUTED_TASK_FRAME = "[Workflow harness — computed task]";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);
const startsWithText = (block: unknown, prefix: string): boolean =>
  isRec(block) && block.type === "text" && typeof block.text === "string" && block.text.startsWith(prefix);

/** The request with the relay removed, or the same object when there is none to remove. */
export function withoutWorkflowRelay<T>(body: T, isSubagent: boolean): T {
  if (!isSubagent || !isRec(body) || !Array.isArray(body.messages)) return body;
  const index = body.messages.findIndex(message => isRec(message) && message.role === "user");
  const first = index < 0 ? undefined : body.messages[index];
  if (!isRec(first) || !Array.isArray(first.content)) return body;
  const blocks = first.content as unknown[];
  const relayAt = blocks.findIndex(block => startsWithText(block, RELAY_PREAMBLE));
  if (relayAt < 0 || !blocks.slice(relayAt + 1).some(block => startsWithText(block, COMPUTED_TASK_FRAME))) return body;
  const messages = [...body.messages];
  messages[index] = { ...first, content: blocks.filter((_block, at) => at !== relayAt) };
  return { ...body, messages };
}
