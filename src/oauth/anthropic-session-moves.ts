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
const MAX_ROWS = 512;

export type AnthropicSessionMove = Readonly<{ from: string; to: string; resetGeneration: number }>;
type Proposal = AnthropicSessionMove & { lastAt: number };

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

  /** A 2xx for the chat settles its proposal: it is returned for the caller to apply when `accountId` is the proposed sibling, and voided otherwise. */
  function served(sessionKey: string, accountId: string, now: number): AnthropicSessionMove | undefined {
    const proposal = proposals?.get(sessionKey);
    if (!proposal) return undefined;
    proposals!.delete(sessionKey);
    if (proposal.to !== accountId || now - proposal.lastAt > ANTHROPIC_MOVE_PROPOSAL_TTL_MS) return undefined;
    tally?.delete(`${proposal.from}\0${sessionKey}`);
    return proposal;
  }

  /** The sibling refused the chat too: nothing is owed to it. */
  function cancel(sessionKey: string, accountId: string): void {
    if (proposals?.get(sessionKey)?.to === accountId) proposals.delete(sessionKey);
  }

  /** Where the chat's next request goes while it is still bound to `from`, or undefined. */
  function proposedTarget(sessionKey: string, from: string, now: number, resetGeneration: number): string | undefined {
    const proposal = proposals?.get(sessionKey);
    return proposal && proposal.from === from && proposal.resetGeneration === resetGeneration
      && now - proposal.lastAt <= ANTHROPIC_MOVE_PROPOSAL_TTL_MS ? proposal.to : undefined;
  }

  function clear(): void { tally = undefined; proposals = undefined; }
  return Object.freeze({ instance, refused, served, cancel, proposedTarget, clear });
}
export type AnthropicSessionMoves = ReturnType<typeof createAnthropicSessionMoves>;
const instances = new Map<AnthropicInstanceId, AnthropicSessionMoves>();
export function anthropicSessionMovesFor(instance: AnthropicInstanceId): AnthropicSessionMoves {
  let moves = instances.get(instance);
  if (!moves) { moves = createAnthropicSessionMoves(instance); instances.set(instance, moves); }
  return moves;
}
