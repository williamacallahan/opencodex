import { captureInboundPrefix, PrefixFieldCapture, type InboundPrefix } from "../usage/outbound-prefix";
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

/** True for placeholder markers (`absent`, `empty`, `invalid`) rather than a real digest. */
export function isClaudeRequestShapeMarker(value: string): boolean {
  return MARKERS.has(value);
}

function resolveToJson(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object") {
    const toJson = (value as { toJSON?: (k?: string) => unknown }).toJSON;
    if (typeof toJson === "function") return toJson.call(value, key);
  }
  return value;
}

type JsonWriter = (fragment: string, quoted?: boolean) => void;
const SOURCE_LIMIT = Symbol("inbound prefix budget");
const MAX_SOURCE_FRAGMENTS = 65_536;
const SOURCE_BATCH_BYTES = 16_384;

function writeResolvedJson(write: JsonWriter, value: unknown, stripCacheControl: boolean, depth = 0): boolean {
  if (!stripCacheControl && depth > 64) throw SOURCE_LIMIT;
  if (value === null) { write("null"); return true; }
  if (typeof value === "string") { write(value, true); return true; }
  if (typeof value === "number") { write(Number.isFinite(value) ? String(value) : "null"); return true; }
  if (typeof value === "boolean") { write(value ? "true" : "false"); return true; }
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) {
    write("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) write(",");
      if (!writeResolvedJson(write, resolveToJson(value[i], String(i)), stripCacheControl, depth + 1)) write("null");
    }
    write("]");
    return true;
  }
  write("{");
  let first = true;
  const fields = value as Record<string, unknown>;
  for (const key in fields) {
    if (!Object.hasOwn(fields, key) || (stripCacheControl && key === "cache_control")) continue;
    const field = fields[key];
    if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
    const resolved = resolveToJson(field, key);
    if (resolved === undefined || typeof resolved === "function" || typeof resolved === "symbol") continue;
    if (!first) write(",");
    first = false;
    write(key, true);
    write(":");
    writeResolvedJson(write, resolved, stripCacheControl, depth + 1);
  }
  write("}");
  return true;
}

/** Hash parsed Messages in order, including cache controls and content after the usual opening. */
export function captureClaudeInboundPrefix(transcript: string | undefined, messages: unknown): InboundPrefix | undefined {
  if (!transcript) return undefined;
  return captureInboundPrefix(transcript, (priorItems, limits) => {
    if (!Array.isArray(messages) || messages.length > limits.items) return {};
    const hasher = new Bun.CryptoHasher("sha256");
    let remaining = limits.bytes, fragments = MAX_SOURCE_FRAGMENTS, batchBytes = 0;
    const batch: string[] = [];
    const flush = (): void => {
      if (batch.length === 0) return;
      hasher.update(batch.join(""));
      batch.length = 0;
      batchBytes = 0;
    };
    const update = (fragment: string, bytes = Buffer.byteLength(fragment)): void => {
      remaining -= bytes;
      if (remaining < 0) throw SOURCE_LIMIT;
      if (batchBytes + bytes > SOURCE_BATCH_BYTES) flush();
      if (bytes >= SOURCE_BATCH_BYTES) hasher.update(fragment);
      else { batch.push(fragment); batchBytes += bytes; }
    };
    const write: JsonWriter = (fragment, quoted) => {
      // A shallow array of tiny values can exceed the work limit long before the byte limit.
      if (fragments-- === 0) throw SOURCE_LIMIT;
      if (!quoted) return update(fragment, fragment.length); // JSON punctuation and scalars are ASCII.
      if (fragment.length + 2 > remaining) throw SOURCE_LIMIT;
      const chunkSize = 16_384;
      if (fragment.length <= chunkSize) return update(JSON.stringify(fragment));
      update('"', 1);
      for (let start = 0; start < fragment.length;) {
        let end = Math.min(start + chunkSize, fragment.length);
        // Keep a surrogate pair in one fragment so escaping matches plain JSON.
        const last = fragment.charCodeAt(end - 1);
        if (end < fragment.length && last >= 0xd800 && last <= 0xdbff) end--;
        update(JSON.stringify(fragment.slice(start, end)).slice(1, -1));
        start = end;
      }
      update('"', 1);
    };
    let checkpoint: string | undefined;
    try {
      for (let i = 0; i < messages.length; i += 1) {
        if (i === priorItems && i > 0) { flush(); checkpoint = hasher.copy().digest("hex"); }
        if (i > 0) write(",");
        if (!writeResolvedJson(write, messages[i], false)) return {};
      }
    } catch (error) {
      if (error === SOURCE_LIMIT) return {};
      throw error;
    }
    flush();
    const fieldCapture = new PrefixFieldCapture();
    // Only inspect messages after the streaming pass verifies the request fits the work and byte limits.
    for (let i = 0; i < messages.length && !fieldCapture.full; i++) {
      const serialized = JSON.stringify(messages[i]);
      if (serialized === undefined) break;
      fieldCapture.add(serialized, 0, serialized.length);
    }
    return { current: { items: messages.length, digest: hasher.digest("hex"), fields: fieldCapture.retain() }, checkpoint };
  });
}

const DIGEST_BATCH_CHARS = 16_384;

function contentDigest(value: unknown): ClaudeRequestShapeDigest {
  if (value === undefined || value === null) return "absent";
  // Claude Code moves `cache_control` breakpoints between turns; stream-hash in batched chunks without allocating full JSON strings.
  const hasher = new Bun.CryptoHasher("sha256");
  let batch = "";
  const flush = () => {
    if (batch.length > 0) {
      hasher.update(batch);
      batch = "";
    }
  };
  const ok = writeResolvedJson((part, quoted) => {
    const piece = quoted ? JSON.stringify(part) : part;
    if (piece.length >= DIGEST_BATCH_CHARS) {
      flush();
      hasher.update(piece);
    } else {
      if (batch.length + piece.length >= DIGEST_BATCH_CHARS) flush();
      batch += piece;
    }
  }, resolveToJson(value, ""), true);
  if (!ok) return "absent";
  flush();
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

export function claudeRequestShapeFromParts(
  headers: Headers,
  parts: { system?: unknown; tools?: unknown; messagesPrefix?: unknown[]; messageCount: number },
): ClaudeRequestShape {
  const { system, tools, messageCount } = parts;
  const messagesPrefix = parts.messagesPrefix ?? [];
  const blocks: unknown[] = Array.isArray(system) ? system : typeof system === "string" ? [system] : [];
  return {
    agentId: headerDigest(headers, "x-claude-code-agent-id"),
    parentAgentId: headerDigest(headers, "x-claude-code-parent-agent-id"),
    system: contentDigest(system),
    tools: contentDigest(tools),
    messageCount,
    firstMessage: contentDigest(messagesPrefix[0]),
    systemBlockCount: blocks.length,
    systemBlocks: blocks.slice(0, MAX_SYSTEM_BLOCKS).map(systemBlockDigest),
    systemLastBlock: blocks.length > MAX_SYSTEM_BLOCKS ? systemBlockDigest(blocks[blocks.length - 1]) : "absent",
    messagesPrefix: messagesPrefix.slice(0, MESSAGES_PREFIX).map(message =>
      contentDigest(message && typeof message === "object" ? (message as { content?: unknown }).content : undefined)),
  };
}

export function claudeRequestShape(headers: Headers, body: Record<string, unknown>): ClaudeRequestShape {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return claudeRequestShapeFromParts(headers, {
    system: body.system,
    tools: body.tools,
    messagesPrefix: messages.slice(0, MESSAGES_PREFIX),
    messageCount: messages.length,
  });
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
