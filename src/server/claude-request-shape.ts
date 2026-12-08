import { LOG_CONVERSATION_ID_LEN, normalizeLogConversationId } from "./request-log-conversation";

/**
 * What identifies a Claude Code Messages request's prefix, as hashes only, so a forked subagent's
 * first turn can be compared with its parent's previous turn: same system and tools bytes, same
 * first message, a message count that continues the parent's. Never a raw id or prompt text.
 *
 * Each hash field is a {@link LOG_CONVERSATION_ID_LEN}-char hex digest, or a marker saying why
 * there is none: `absent` (header or field missing), `empty` (header present, blank), `invalid`
 * (a header value the log hasher refuses: control characters or oversized).
 */
export type ClaudeRequestShapeDigest = string;

/** `true`: an agent-id request treated as its parent's fork; `false`: agent id, not a fork; `absent`: no valid agent id. */
export type ClaudeRequestShapeFork = "true" | "false" | "absent";

export interface ClaudeRequestShape {
  agentId: ClaudeRequestShapeDigest;
  parentAgentId: ClaudeRequestShapeDigest;
  system: ClaudeRequestShapeDigest;
  tools: ClaudeRequestShapeDigest;
  messageCount: number;
  firstMessage: ClaudeRequestShapeDigest;
  /**
   * System block structure, so where a fork's system differs from its parent's shows: 0 blocks when
   * system is absent, 1 for a plain string. The fields below are absent on rows stored before they existed.
   */
  systemBlockCount?: number;
  /** Hashes of the first {@link MAX_SYSTEM_BLOCKS} blocks' text, in order. */
  systemBlocks?: ClaudeRequestShapeDigest[];
  /** Hash of the last block when there are more than {@link MAX_SYSTEM_BLOCKS}, else `absent`. */
  systemLastBlock?: ClaudeRequestShapeDigest;
  /** Hashes of the first {@link MESSAGES_PREFIX} messages' content, in order. */
  messagesPrefix?: ClaudeRequestShapeDigest[];
  /** `true`: an agent-id request treated as its parent's fork; `false`: agent id, not a fork; `absent`: no agent id. */
  fork?: ClaudeRequestShapeFork;
}

const DIGEST = new RegExp(`^[0-9a-f]{${LOG_CONVERSATION_ID_LEN}}$`);
const MARKERS = new Set(["absent", "empty", "invalid"]);
const MAX_MESSAGE_COUNT = 1_000_000;
const MAX_SYSTEM_BLOCKS = 12;
const MESSAGES_PREFIX = 3;

function headerDigest(headers: Headers, name: string): ClaudeRequestShapeDigest {
  const value = headers.get(name);
  if (value === null) return "absent";
  if (value.trim() === "") return "empty";
  // The hub's log identifier hasher: sha256, refusing control characters and oversized input.
  return normalizeLogConversationId(value) ?? "invalid";
}

/** A real digest, not a marker: the only values the fork memory may remember or compare. */
export function isClaudeRequestShapeHash(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

function resolveToJson(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object") {
    const toJson = (value as { toJSON?: (k?: string) => unknown }).toJSON;
    if (typeof toJson === "function") return toJson.call(value, key);
  }
  return value;
}

function hashResolvedJsonWithoutCacheControl(hasher: Bun.CryptoHasher, value: unknown): boolean {
  if (value === null) {
    hasher.update("null");
    return true;
  }
  const kind = typeof value;
  if (kind === "string") {
    hasher.update(JSON.stringify(value));
    return true;
  }
  if (kind === "number") {
    hasher.update(Number.isFinite(value) ? String(value) : "null");
    return true;
  }
  if (kind === "boolean") {
    hasher.update(value ? "true" : "false");
    return true;
  }
  if (kind !== "object") return false;
  if (Array.isArray(value)) {
    hasher.update("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hasher.update(",");
      const resolved = resolveToJson(value[i], String(i));
      if (!hashResolvedJsonWithoutCacheControl(hasher, resolved)) hasher.update("null");
    }
    hasher.update("]");
    return true;
  }
  hasher.update("{");
  let first = true;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "cache_control" || item === undefined) continue;
    const itemType = typeof item;
    if (itemType === "function" || itemType === "symbol") continue;
    const resolved = resolveToJson(item, key);
    if (resolved === undefined || typeof resolved === "function" || typeof resolved === "symbol") continue;
    if (!first) hasher.update(",");
    first = false;
    hasher.update(JSON.stringify(key));
    hasher.update(":");
    hashResolvedJsonWithoutCacheControl(hasher, resolved);
  }
  hasher.update("}");
  return true;
}

function hashJsonWithoutCacheControl(hasher: Bun.CryptoHasher, value: unknown): boolean {
  return hashResolvedJsonWithoutCacheControl(hasher, resolveToJson(value, ""));
}

function contentDigest(value: unknown): ClaudeRequestShapeDigest {
  if (value === undefined || value === null) return "absent";
  // Claude Code moves `cache_control` breakpoints between turns; stream-hash without allocating full JSON strings.
  const hasher = new Bun.CryptoHasher("sha256");
  if (!hashJsonWithoutCacheControl(hasher, value)) return "absent";
  return hasher.digest("hex").slice(0, LOG_CONVERSATION_ID_LEN);
}

function textDigest(text: string): ClaudeRequestShapeDigest {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  return hasher.digest("hex").slice(0, LOG_CONVERSATION_ID_LEN);
}

/** A system block's text only; a block with no text hashes as its whole JSON, so it still differs by content. */
function systemBlockDigest(block: unknown): ClaudeRequestShapeDigest {
  if (typeof block === "string") return textDigest(block);
  if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
    return textDigest((block as { text: string }).text);
  }
  return contentDigest(block);
}

export function claudeRequestShape(headers: Headers, body: Record<string, unknown>): ClaudeRequestShape {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = body.system;
  const blocks: unknown[] = Array.isArray(system) ? system : typeof system === "string" ? [system] : [];
  return {
    agentId: headerDigest(headers, "x-claude-code-agent-id"),
    parentAgentId: headerDigest(headers, "x-claude-code-parent-agent-id"),
    system: contentDigest(body.system),
    tools: contentDigest(body.tools),
    messageCount: messages.length,
    firstMessage: contentDigest(messages[0]),
    systemBlockCount: blocks.length,
    systemBlocks: blocks.slice(0, MAX_SYSTEM_BLOCKS).map(systemBlockDigest),
    systemLastBlock: blocks.length > MAX_SYSTEM_BLOCKS ? systemBlockDigest(blocks[blocks.length - 1]) : "absent",
    messagesPrefix: messages.slice(0, MESSAGES_PREFIX).map(message =>
      contentDigest(message && typeof message === "object" ? (message as { content?: unknown }).content : undefined)),
  };
}

/** Accepts only the exact stored shape, so a persisted row can never smuggle free text into the record. */
export function parseClaudeRequestShape(value: unknown): ClaudeRequestShape | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const digest = (field: unknown): field is string => isClaudeRequestShapeHash(field) || (typeof field === "string" && MARKERS.has(field));
  const { agentId, parentAgentId, system, tools, messageCount, firstMessage } = row;
  if (!digest(agentId) || !digest(parentAgentId) || !digest(system) || !digest(tools) || !digest(firstMessage)) return undefined;
  if (typeof messageCount !== "number" || !Number.isInteger(messageCount) || messageCount < 0 || messageCount > MAX_MESSAGE_COUNT) return undefined;
  const base = { agentId, parentAgentId, system, tools, messageCount, firstMessage };
  const { systemBlockCount, systemBlocks, systemLastBlock, messagesPrefix, fork } = row;
  if (fork !== undefined && fork !== "true" && fork !== "false" && fork !== "absent") return undefined;
  const forkField: Pick<ClaudeRequestShape, "fork"> = fork === undefined ? {} : { fork };
  // A row stored before the block fields existed carries none of them.
  const withFork: ClaudeRequestShape = { ...base, ...forkField };
  if (systemBlockCount === undefined && systemBlocks === undefined && systemLastBlock === undefined && messagesPrefix === undefined) return withFork;
  const digests = (field: unknown, max: number): field is string[] =>
    Array.isArray(field) && field.length <= max && field.every(digest);
  if (typeof systemBlockCount !== "number" || !Number.isInteger(systemBlockCount) || systemBlockCount < 0 || systemBlockCount > MAX_MESSAGE_COUNT) return undefined;
  if (!digests(systemBlocks, MAX_SYSTEM_BLOCKS) || !digest(systemLastBlock) || !digests(messagesPrefix, MESSAGES_PREFIX)) return undefined;
  return { ...withFork, systemBlockCount, systemBlocks, systemLastBlock, messagesPrefix };
}
