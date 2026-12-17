import {
  namespacedToolName,
  type AdapterEvent,
  type OcxParsedRequest,
  type OcxProviderConfig,
  type OcxUsage,
  type TierDecision,
} from "../../types";
import { stripItemIdsWhenUnstored } from "./request-strips";
import { stabilizeClaudeInstructionsForPromptCache } from "../../claude/inbound-cache-stabilize";
import { isPlainObject } from "./internal";
import { stripPromptCacheBreakpoints } from "./prompt-cache";

/**
 * Remove `previous_response_id` before forwarding. Two triggers:
 * - the proxy expanded the request into a full input replay (the id is now redundant), or
 * - the target is the ChatGPT backend (`authMode: "forward"`), whose Codex REST endpoint
 *   categorically rejects the parameter with `{"detail":"Unsupported parameter:
 *   previous_response_id"}` (strict allowlist; it also rejects `metadata` and
 *   `max_output_tokens`). Codex only sends the id on WS turns, and ocx converts those to
 *   internal HTTP requests, so forwarding it upstream is a guaranteed 400 — stripping is
 *   strictly better even when the local replay state missed. API-key mode keeps the field on
 *   unexpanded requests: the platform `/v1/responses` supports real server-side storage.
 */
export function stripPreviousResponseId(body: unknown, strip: boolean): unknown {
  if (
    !strip ||
    !isPlainObject(body) ||
    !Object.prototype.hasOwnProperty.call(body, "previous_response_id")
  )
    return body;
  const { previous_response_id: _previousResponseId, ...rest } = body;
  return rest;
}

/** Apply the settled tier only to a fresh outbound object; `_rawBody` remains caller-owned. */
export function applyTierDecisionToResponsesBody(
  body: unknown,
  decision: TierDecision | undefined,
): unknown {
  if (!decision || decision.kind === "forward-caller" || !isPlainObject(body)) return body;
  const next: Record<string, unknown> = { ...body };
  if (decision.kind === "set") next.service_tier = decision.value;
  else delete next.service_tier;
  return next;
}

/**
 * Drop request parameters a stateless Responses upstream cannot implement, and pin
 * `store` false.
 *
 * `previous_response_id` is listed here as well as in `stripPreviousResponseId`
 * because that helper's strip is conditional on replay expansion, and it keeps the
 * field for API-key providers on the premise that the platform offers real
 * server-side storage. DeepSeek documents the opposite: "the API is stateless:
 * responses and conversations are not stored on the server", so the field can never
 * be honoured regardless of expansion state.
 *
 * `prompt` is a reference to a server-stored prompt template — the most stateful
 * field in the accepted schema.
 *
 * `service_tier` is deliberately NOT dropped: the final TierDecision is applied to a
 * detached outbound body before this sanitizer chain, and silently deleting a configured knob is
 * worse than forwarding a parameter the upstream ignores.
 *
 * MUST run before the composed sanitize chain below: `stripItemIdsWhenUnstored` keys
 * off `store === false`, and a stateless upstream cannot resolve a stored item id.
 * Returns a copy, so `parsed._rawBody` keeps the client's original `store` value and
 * the local replay cache still records the turn.
 */
export function stripStatefulResponsesParams(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  const drop = [
    "previous_response_id",
    "conversation",
    "background",
    "metadata",
    "prompt",
  ] as const;
  const present = drop.some((key) => Object.prototype.hasOwnProperty.call(body, key));
  if (!present && body.store === false) return body;
  const next: Record<string, unknown> = { ...body };
  for (const key of drop) delete next[key];
  next.store = false;
  return next;
}

/**
 * Remove top-level parameters a forward destination rejects with
 * `{"detail":"Unsupported parameter: …"}` (strict allowlist). Codex CLI never
 * sends these — it controls output length via `reasoning.effort` — but third-party
 * Responses API clients (GJC, SDK wrappers) include `max_output_tokens` per the
 * public spec. No-op when the body carries none of the dropped fields, keeping the
 * common Codex path allocation-free.
 *
 * The canonical ChatGPT backend rejects `metadata`, so the forwarding path removes it on every
 * forward route for compatibility.
 * `max_output_tokens` does not: it is the caller's cost cap on the turn, and a
 * self-hosted or third-party gateway may honour it — dropping it there silently
 * removes the cap. Only the canonical ChatGPT backend rejects it outright, so only
 * `canonical` callers strip it.
 *
 * `safety_identifier` is the third canonical-only drop: a public OpenAI-platform
 * parameter some BYOK clients (droid's registry-matched models) attach from the
 * model name alone. The official API-key surface accepts it, but the canonical
 * ChatGPT backend rejects it with the same strict-allowlist envelope, so only
 * `canonical` callers strip it.
 */
export function stripUnsupportedForwardParams(body: unknown, canonical: boolean): unknown {
  if (!isPlainObject(body)) return body;
  const drop = canonical
    ? (["metadata", "max_output_tokens", "safety_identifier"] as const)
    : (["metadata"] as const);
  if (!drop.some((key) => Object.hasOwn(body, key))) return body;
  const next: Record<string, unknown> = { ...body };
  for (const key of drop) delete next[key];
  return next;
}

/** Sampling controls the canonical ChatGPT backend rejects; other forward gateways accept them. */
const CANONICAL_FORWARD_UNSUPPORTED_SAMPLING = ["temperature", "top_p", "stop", "user"] as const;

/**
 * Remove sampling controls only the canonical ChatGPT backend rejects.
 *
 * A translated Chat turn used to lose these at the Chat ingress for every provider on
 * the `openai-responses` adapter, which silently discarded caller intent on generic
 * key gateways that accept them. Deciding at the ingress was also unsound for combo
 * and policy routes, whose concrete child is chosen later — so the decision belongs
 * here, on the provider that actually receives the body.
 *
 * Returns a copy and never mutates, so `parsed._rawBody` stays caller-owned, and
 * no-ops when the body carries none of these keys.
 */
export function stripCanonicalForwardSamplingParams(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  if (
    !CANONICAL_FORWARD_UNSUPPORTED_SAMPLING.some((key) =>
      Object.prototype.hasOwnProperty.call(body, key),
    )
  ) {
    return body;
  }
  const next: Record<string, unknown> = { ...body };
  for (const key of CANONICAL_FORWARD_UNSUPPORTED_SAMPLING) delete next[key];
  return next;
}

/** Return the lossless text represented by one system message, or null when it is multimodal. */
function canonicalForwardSystemText(item: Record<string, unknown>): string | null {
  const content = item.content;
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let text = "";
  for (const block of content) {
    if (!isPlainObject(block)) return null;
    if (block.type !== "input_text" && block.type !== "text") return null;
    if (typeof block.text !== "string") return null;
    text += block.text;
  }
  return text;
}

/** Only message items may carry privileged system instructions. */
function isCanonicalForwardSystemMessage(item: unknown): item is Record<string, unknown> {
  return (
    isPlainObject(item) &&
    (item.type === undefined || item.type === "message") &&
    item.role === "system"
  );
}

/** The public Responses API's plain-string `input`, as the one-message list it stands for. */
export function stringInputAsMessages(text: string): unknown[] {
  return [{ type: "message", role: "user", content: [{ type: "input_text", text }] }];
}

function isOpeningTurnRole(item: unknown, role: "developer" | "user"): boolean {
  return (
    isPlainObject(item)
    && (item.type === undefined || item.type === "message")
    && item.role === role
  );
}

/**
 * Keep opening `developer` messages before opening `user` messages within the initial turn
 * (everything before the first assistant, reasoning, tool, or later-turn item).
 *
 * The ChatGPT backend does not reuse KV cache across a trailing `role: "developer"` item at the
 * end of `input`: once turn 2 appends assistant/tool items after it, the entire trailing developer
 * block misses cache (~11.5k–18k tokens on Claude Code's turn-1 `role: "system"` environment/skills
 * message; measured live on gpt-6.2-astra: 4,010 uncached tokens trailing vs 3 when placed before
 * the user message). Stopping at the first non-opening item keeps later mid-conversation developer
 * reminders chronological so they never mutate the cached prefix.
 */
function partitionOpeningTurnMessages(input: unknown[], opening: number): {
  developers: unknown[];
  users: unknown[];
  restStart: number;
  reordered: boolean;
} {
  let restStart = opening;
  const developers: unknown[] = [];
  const users: unknown[] = [];
  let sawUser = false;
  let reordered = false;
  while (restStart < input.length) {
    const item = input[restStart];
    if (isOpeningTurnRole(item, "developer")) {
      if (sawUser) reordered = true;
      developers.push(item);
      restStart++;
    } else if (isOpeningTurnRole(item, "user")) {
      sawUser = true;
      users.push(item);
      restStart++;
    } else {
      break;
    }
  }
  return { developers, users, restStart, reordered };
}

/**
 * Send a translated request's top-level `instructions` as the leading `developer` message instead,
 * and place any opening-turn `developer` messages ahead of the opening `user` message.
 *
 * GPT-6.2 renders `instructions` after `input`, past every cache breakpoint, so the ChatGPT backend
 * bills that text uncached on every turn. Measured on gpt-6.2-sol with a 2.7K-token system text: a
 * growing conversation paid 2,681 uncached tokens per turn with `instructions` and 121 with the
 * leading developer message (2,685 and 125 behind an opening `additional_tools` bundle, where a
 * bundle loaded on a later turn still read the whole earlier prompt from cache); gpt-6.1-terra and
 * gpt-6-luna cache both layouts alike. Moving opening-turn `developer` messages before the opening
 * `user` message likewise avoids ending turn 1 on a `developer` item, which the ChatGPT backend
 * fails to cache into turn 2 (measured on gpt-6.2-astra: 4,010 uncached tokens vs 3).
 *
 * Only a request this proxy translated from Messages or Chat Completions is rewritten: the proxy
 * authored that layout. A native Responses caller keeps its envelope, because a native WebSocket
 * successor replaces `input` and must still carry the instructions the caller pinned.
 *
 * `normalize` (the envelope rewrites below) runs on the body without `instructions` first, so the
 * text it folds from system messages stays in `instructions` and a later turn cannot rewrite the
 * cached opening. The message is then placed after any opening `additional_tools` bundle that
 * survived, the order Codex itself sends.
 */
export function hoistCanonicalForwardInstructions(raw: unknown, normalize: (body: unknown) => unknown): unknown {
  if (!isPlainObject(raw)) return normalize(raw);
  const rawInstructions = typeof raw.instructions === "string" && raw.instructions !== "" ? raw.instructions : undefined;
  // Claude Code can end its system text with notices that change every turn (a token countdown, a
  // task nudge). Those stay in `instructions`, after `input`: at the head of the cached opening one
  // changed digit would make the upstream re-read the whole conversation.
  const instructions = rawInstructions !== undefined
    ? stabilizeClaudeInstructionsForPromptCache(rawInstructions).instructions
    : "";
  const changing = rawInstructions !== undefined ? rawInstructions.slice(instructions.length).trim() : "";
  const hasStableInstructions = instructions !== "";
  let source: unknown = raw;
  if (hasStableInstructions) {
    const { instructions: _moved, ...rest } = raw;
    source = changing === "" ? rest : { ...rest, instructions: changing };
  }
  const body = normalize(source);
  if (!isPlainObject(body) || !Array.isArray(body.input)) return hasStableInstructions ? normalize(raw) : body;
  const input: unknown[] = body.input;
  let opening = 0;
  while (opening < input.length) {
    const item = input[opening];
    if (!isPlainObject(item) || item.type !== "additional_tools") break;
    opening++;
  }
  const { developers, users, restStart, reordered } = partitionOpeningTurnMessages(input, opening);
  if (!hasStableInstructions && !reordered) return body;
  return {
    ...body,
    input: [
      ...input.slice(0, opening),
      ...(hasStableInstructions
        ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] }]
        : []),
      ...developers,
      ...users,
      ...input.slice(restStart),
    ],
  };
}

/**
 * The codex-lb relay forwards to the same ChatGPT backend, so a translated request needs the same
 * move there. codex-lb lifts a leading `developer` message back into `instructions` unless the
 * input carries an `additional_tools` bundle, so only a request that opens with one is rewritten
 * (measured through codex-lb on gpt-6.2-sol: 2,642 uncached tokens per warm turn with the text in
 * `instructions`, 82 behind the opening bundle). codex-lb requires the field, so it stays, empty.
 */
export function hoistRelayInstructionsBehindToolBundle(raw: unknown): unknown {
  if (!isPlainObject(raw) || !Array.isArray(raw.input)) return raw;
  const first: unknown = raw.input[0];
  let target: Record<string, unknown> = raw;
  if (!isPlainObject(first) || first.type !== "additional_tools") {
    if (!Array.isArray(raw.tools) || raw.tools.length === 0) return raw;
    if (typeof raw.instructions !== "string" || raw.instructions.trim() === "") return raw;
    target = { ...raw, input: [{ type: "additional_tools", role: "developer", tools: [] }, ...raw.input] };
  }
  const moved = hoistCanonicalForwardInstructions(target, body => body);
  if (moved === target && target !== raw) return raw;
  return isPlainObject(moved) && moved.instructions === undefined ? { ...moved, instructions: "" } : moved;
}

/**
 * The public Responses API accepts a plain-string `input`, input system messages, and
 * `truncation`, but the canonical ChatGPT Codex forward endpoint rejects all three (a string input
 * returns 400 "Input must be a list"). Wrap a string input as one user message, fold only fully
 * textual system messages into the existing top-level instructions, and remove the unsupported
 * flag at this destination boundary.
 *
 * The fold is atomic: if any system message contains a non-text block, keep every message in
 * place so the proxy never silently drops multimodal content. The backend may still reject that
 * unsupported shape, but it will not receive a partially rewritten prompt.
 */
export function normalizeCanonicalForwardPromptEnvelope(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const body = typeof raw.input === "string"
    ? { ...raw, input: stringInputAsMessages(raw.input) }
    : raw;
  const stripTruncation = Object.hasOwn(body, "truncation");
  const input = Array.isArray(body.input) ? body.input : undefined;
  if (!input) {
    if (!stripTruncation) return body;
    const { truncation: _truncation, ...rest } = body;
    return rest;
  }

  const foldedText: string[] = [];
  let sawSystemMessage = false;
  let canFoldAllSystemMessages = true;
  for (const item of input) {
    if (!isCanonicalForwardSystemMessage(item)) continue;
    sawSystemMessage = true;
    const text = canonicalForwardSystemText(item);
    if (text === null) {
      canFoldAllSystemMessages = false;
      break;
    }
    foldedText.push(text);
  }
  if (!stripTruncation && (!sawSystemMessage || !canFoldAllSystemMessages)) return body;

  const next: Record<string, unknown> = { ...body };
  if (stripTruncation) delete next.truncation;
  if (sawSystemMessage && canFoldAllSystemMessages) {
    next.input = input.filter((item) => !isCanonicalForwardSystemMessage(item));
    const folded = foldedText.join("\n\n");
    if (folded !== "") {
      const existing = typeof body.instructions === "string" ? body.instructions : "";
      next.instructions = existing !== "" ? `${existing}\n\n${folded}` : folded;
    }
  }
  return next;
}

/**
 * Posit Assistant can replay client-only cache markers and stored-item references on a
 * `store: false` continuation. The canonical ChatGPT Codex backend rejects both. Remove the
 * markers recursively and drop only `item_reference` rows that cannot name persisted state;
 * ordinary item ids are handled later by stripItemIdsWhenUnstored and tool call_id pairs remain.
 */
export function normalizeCanonicalForwardContinuationEnvelope(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  let input: unknown[] = body.input;
  let changed = false;
  if (body.store === false) {
    const withoutReferences = input.filter(
      (item) => !isPlainObject(item) || item.type !== "item_reference",
    );
    if (withoutReferences.length !== input.length) {
      input = withoutReferences;
      changed = true;
    }
  }

  const markerRewrite = stripPromptCacheBreakpoints(input, { nodes: 0 });
  if (markerRewrite.complete && markerRewrite.changed) {
    input = markerRewrite.value as unknown[];
    changed = true;
  }
  return changed ? { ...body, input } : body;
}
