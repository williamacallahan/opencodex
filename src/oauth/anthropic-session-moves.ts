/**
 * A chat's move off the account that refused it twice. The refusal only proposes the move; it is
 * applied when the sibling answers the chat with a 2xx and the chat is still bound to the refused
 * account. Binding a chat on a refusal re-read its whole prompt cache on an account that then
 * refused it too, so the binding moves on evidence that the sibling can serve it.
 */
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { ANTHROPIC_DETOUR_GRACE_MS } from "./anthropic-rate-limit-policy";

/** How long a proposal stays live without a newer refusal of the same chat. */
export const ANTHROPIC_MOVE_PROPOSAL_TTL_MS = 60_000;
const DETOUR_HISTORY_TTL_MS = 24 * 60 * 60_000;
const EVICTION_HINT_TTL_MS = 30_000;
const MAX_ROWS = 512;

export type AnthropicSessionMove = Readonly<{ from: string; to: string; resetGeneration: number }>;
export type AnthropicEvictionCause = "pool_usage_limit" | "credential_changed";
export type AnthropicEvictionHint = Readonly<{ fromAccountId: string; cause: AnthropicEvictionCause; resetGeneration: number; now: number }>;
type Proposal = AnthropicSessionMove & { lastAt: number };
type DetourRow = { boundAccountId: string; detourAccountId: string; resetGeneration: number; at: number };
type EvictionRow = { fromAccountId: string; cause: AnthropicEvictionCause; resetGeneration: number; at: number };

/** Insert as newest and drop the oldest rows past the cap. */
function remember<V>(rows: Map<string, V>, key: string, row: V): void {
  rows.delete(key);
  rows.set(key, row);
  for (const oldest of rows.keys()) {
    if (rows.size <= MAX_ROWS) break;
    rows.delete(oldest);
  }
}

function createAnthropicSessionMoves(instance: AnthropicInstanceId) {
  let tally: Map<string, { count: number; lastAt: number }> | undefined;
  let proposals: Map<string, Proposal> | undefined;
  let detours: Map<string, DetourRow> | undefined;
  let evictions: Map<string, EvictionRow> | undefined;

  /**
   * Count one chat's refused request on `accountId` inside the detour grace window (`counted: false` reads
   * the tally of a request already counted) and return whether a move off it is owed: its second refused
   * request. With `to`, an owed move is proposed. A session's own 2xx elsewhere is not tracked in the tally:
   * a chat refused twice in the window is owed a move even if it succeeded in between.
   */
  function refused(args: { sessionKey: string; accountId: string; now: number; counted: boolean; to?: string; resetGeneration: number }): boolean {
    const { sessionKey, accountId, now, counted, to } = args;
    const rows = tally ??= new Map();
    for (const [key, row] of rows) if (now - row.lastAt > ANTHROPIC_DETOUR_GRACE_MS) rows.delete(key);
    const key = `${accountId}\0${sessionKey}`;
    const count = (rows.get(key)?.count ?? 0) + (counted ? 1 : 0);
    if (counted) remember(rows, key, { count, lastAt: now });
    const owed = count >= 2;
    if (owed && to !== undefined && to !== accountId) {
      remember(proposals ??= new Map(), sessionKey, { from: accountId, to, resetGeneration: args.resetGeneration, lastAt: now });
    }
    return owed;
  }

  /** Drop a proposal that will not be applied, with the refusals that raised it: a fresh move needs two new refusals. */
  function drop(sessionKey: string, proposal: Proposal): void {
    proposals?.delete(sessionKey);
    tally?.delete(`${proposal.from}\0${sessionKey}`);
  }

  /** A 2xx for the chat settles its proposal: it is returned for the caller to apply when `accountId` is the proposed sibling, and voided otherwise unless the send started before the proposal. */
  function served(sessionKey: string, accountId: string, now: number, startedAt?: number): AnthropicSessionMove | undefined {
    const proposal = proposals?.get(sessionKey);
    if (!proposal) return undefined;
    if (now - proposal.lastAt > ANTHROPIC_MOVE_PROPOSAL_TTL_MS) { drop(sessionKey, proposal); return undefined; }
    if (proposal.to !== accountId) {
      if (startedAt !== undefined && startedAt < proposal.lastAt) return undefined;
      proposals!.delete(sessionKey);
      return undefined;
    }
    drop(sessionKey, proposal);
    return proposal;
  }

  /** The sibling failed the chat (a 429, or a 5xx response): nothing is owed to it and the refusals that proposed it are spent. */
  function cancel(sessionKey: string, accountId: string): void {
    const proposal = proposals?.get(sessionKey);
    if (proposal?.to === accountId) drop(sessionKey, proposal);
  }

  /** Where the chat's next request goes while it is still bound to `from`, or undefined. A lapsed proposal is dropped here. */
  function proposedTarget(sessionKey: string, from: string, now: number, resetGeneration: number): string | undefined {
    const proposal = proposals?.get(sessionKey);
    if (!proposal) return undefined;
    if (now - proposal.lastAt > ANTHROPIC_MOVE_PROPOSAL_TTL_MS) { drop(sessionKey, proposal); return undefined; }
    return proposal.from === from && proposal.resetGeneration === resetGeneration ? proposal.to : undefined;
  }

  /** Remember the detour account that just served a bound chat on 2xx so returning home reports `pool_transient_detour`. */
  function noteDetour(args: { sessionKey: string; boundAccountId: string; detourAccountId: string; resetGeneration: number; now: number }): void {
    if (args.boundAccountId === args.detourAccountId) return;
    remember(detours ??= new Map(), args.sessionKey, {
      boundAccountId: args.boundAccountId, detourAccountId: args.detourAccountId,
      resetGeneration: args.resetGeneration, at: args.now,
    });
  }

  /** Read the last detour account that served this bound chat without consuming it during retries. */
  function detourSource(sessionKey: string, boundAccountId: string, resetGeneration: number, now: number): string | undefined {
    const row = detours?.get(sessionKey);
    if (!row) return undefined;
    if (row.resetGeneration !== resetGeneration || now - row.at > DETOUR_HISTORY_TTL_MS) {
      detours!.delete(sessionKey);
      return undefined;
    }
    return row.boundAccountId === boundAccountId ? row.detourAccountId : undefined;
  }

  function clearDetour(sessionKey: string): void { detours?.delete(sessionKey); }

  /** Preserve an eviction cause briefly across commit retries after `sessionAffinity.delete(key)` already ran. */
  function noteEviction(sessionKey: string, hint: AnthropicEvictionHint): void {
    remember(evictions ??= new Map(), sessionKey, {
      fromAccountId: hint.fromAccountId, cause: hint.cause, resetGeneration: hint.resetGeneration, at: hint.now,
    });
  }

  function pendingEviction(sessionKey: string, resetGeneration: number, now: number): { readonly fromAccountId: string; readonly cause: AnthropicEvictionCause } | undefined {
    const row = evictions?.get(sessionKey);
    if (!row) return undefined;
    if (row.resetGeneration !== resetGeneration || now - row.at > EVICTION_HINT_TTL_MS) {
      evictions!.delete(sessionKey);
      return undefined;
    }
    return { fromAccountId: row.fromAccountId, cause: row.cause };
  }

  function clearEviction(sessionKey: string): void { evictions?.delete(sessionKey); }

  function handleBoundAccountCleared(accountId: string, cause: AnthropicEvictionCause | undefined, resetGeneration: number, now: number): void {
    if (evictions) for (const [k, row] of evictions) if (row.fromAccountId === accountId) evictions.delete(k);
    if (!detours) return;
    for (const [key, row] of detours) {
      if (row.boundAccountId === accountId) {
        detours.delete(key);
        if (cause === "pool_usage_limit") {
          noteEviction(key, { fromAccountId: row.detourAccountId, cause, resetGeneration, now });
        }
      } else if (row.detourAccountId === accountId) {
        detours.delete(key);
      }
    }
  }

  function clear(): void { tally = undefined; proposals = undefined; detours = undefined; evictions = undefined; }
  return Object.freeze({
    instance, refused, served, cancel, proposedTarget,
    noteDetour, detourSource, clearDetour, noteEviction, pendingEviction, clearEviction, handleBoundAccountCleared, clear,
  });
}
export type AnthropicSessionMoves = ReturnType<typeof createAnthropicSessionMoves>;
const instances = new Map<AnthropicInstanceId, AnthropicSessionMoves>();
export function anthropicSessionMovesFor(instance: AnthropicInstanceId): AnthropicSessionMoves {
  let moves = instances.get(instance);
  if (!moves) { moves = createAnthropicSessionMoves(instance); instances.set(instance, moves); }
  return moves;
}
