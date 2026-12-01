/** Response-header policy for managed Anthropic sends; no account or request payload data. */
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { credentialGeneration, getAccountCredential } from "./store";
export type AnthropicRateLimitKind = "shared-quota" | "family-quota" | "transient-rate" | "request-scoped-unknown";
export type RateLimitHeaders = Pick<Headers, "get">;
export const ANTHROPIC_SHORT_RETRY_MS = 100;
export const ANTHROPIC_MAX_INLINE_THROTTLE_MS = 1_000;
/** Slack beyond an advertised client retry delay that a refused account's exclusion and an alternate's token must outlast. */
export const ANTHROPIC_RETRY_HINT_MARGIN_MS = 10_000;
/**
 * How long a transient pause keeps marking its account as only detoured from (#7813). A detour
 * awaits the alternate's credential and selection commit after the pause is set; a pause that
 * expires during those awaits must not turn the detour into a permanent rebinding.
 */
export const ANTHROPIC_DETOUR_GRACE_MS = 5 * 60_000;

export function anthropicRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text || text.length > 128) return undefined;
  const at = /^\d+(?:\.\d+)?$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
  return Number.isFinite(new Date(at).getTime()) && at > now ? Math.ceil(at - now) : undefined;
}

export function classifyAnthropic429(headers: RateLimitHeaders, now = Date.now()): AnthropicRateLimitKind {
  const rejected = (window: string) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected";
  if (rejected("5h") || rejected("7d")) return "shared-quota";
  if (rejected("7d_oi")) return "family-quota";
  if (headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected") return "shared-quota";
  // Retry-After is an account-local admission pause, not proof of spent subscription quota.
  if (anthropicRetryAfterMs(headers.get("retry-after"), now) !== undefined
    || headers.get("anthropic-ratelimit-unified-status")?.trim() === "allowed") return "transient-rate";
  return "request-scoped-unknown";
}

function createAnthropicRatePolicy(instance: AnthropicInstanceId) {
  let pauses: Map<string, { until: number; generation: string }> | undefined;
  // Accounts paused within the detour grace window, by credential generation. Bounded by the
  // stored account set (one row per account) and pruned with the pauses.
  let recent: Map<string, { at: number; generation: string }> | undefined;
  let strikes: Map<string, { count: number; lastAt: number; generation: string }> | undefined;
  let sessionRefusals: Map<string, { count: number; lastAt: number }> | undefined;
  function pauseAnthropicRateAdmission(accountId: string, until: number): void {
    const credential = getAccountCredential(instance, accountId);
    if (!credential) return;
    const now = Date.now();
    const generation = credentialGeneration(credential);
    const rows = pauses ??= new Map();
    for (const [id, pause] of rows) if (pause.until <= now) rows.delete(id);
    const previous = rows.get(accountId);
    rows.set(accountId, { until: Math.max(previous?.generation === generation ? previous.until : 0, until), generation });
    const marks = recent ??= new Map();
    for (const [id, mark] of marks) if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS) marks.delete(id);
    marks.set(accountId, { at: now, generation });
  }
  /** Record consecutive 429 refusal strikes (reset on 2xx) and escalate admission backoff across repeats. */
  function recordAnthropicRateRefusal(
    accountId: string,
    now: number,
    options?: { minPauseMs?: number },
  ): { strikes: number; pauseUntil: number | undefined } | undefined {
    const credential = getAccountCredential(instance, accountId);
    if (!credential) return undefined;
    const generation = credentialGeneration(credential);
    const table = strikes ??= new Map();
    for (const [id, row] of table) if (now - row.lastAt > ANTHROPIC_DETOUR_GRACE_MS) table.delete(id);
    const prev = table.get(accountId);
    const count = prev && prev.generation === generation && now - prev.lastAt <= ANTHROPIC_DETOUR_GRACE_MS ? prev.count + 1 : 1;
    table.set(accountId, { count, lastAt: now, generation });
    const baseMs = options?.minPauseMs ?? 0;
    // A repeat whose stated delay is already 15 s or more starts one doubling higher.
    const statedDelayEscalatedMs = baseMs >= 15_000 && count >= 2 ? Math.min(120_000, 15_000 * 2 ** (count - 1)) : 0;
    const repeatEscalatedMs = count >= 2 ? Math.min(120_000, 15_000 * 2 ** (count - 2)) : 0;
    const pauseMs = Math.max(baseMs, statedDelayEscalatedMs, repeatEscalatedMs);
    let pauseUntil: number | undefined;
    if (pauseMs > 0) {
      pauseUntil = now + pauseMs;
      pauseAnthropicRateAdmission(accountId, pauseUntil);
    }
    return { strikes: count, pauseUntil };
  }
  function noteAnthropicRateSuccess(accountId: string): void {
    strikes?.delete(accountId);
  }
  /**
   * Count one session's refused requests on one account inside the detour grace window. `count: false`
   * reads the tally for a request that was already counted. The row stays until the session's move is
   * applied (`forgetAnthropicSessionRefusals`) or the window lapses, so a move earned on a send that
   * could not act on it is still owed on the next one.
   * ponytail: counted by time alone, because a session's own success is not visible here; a session
   * refused twice in the window moves even if it succeeded in between. Reset on its 2xx if that matters.
   */
  function recordAnthropicSessionRefusal(accountId: string, sessionKey: string, now: number, count = true): number {
    const table = sessionRefusals ??= new Map();
    for (const [key, row] of table) if (now - row.lastAt > ANTHROPIC_DETOUR_GRACE_MS) table.delete(key);
    const key = `${accountId}\0${sessionKey}`;
    const seen = table.get(key)?.count ?? 0;
    if (!count) return seen;
    table.set(key, { count: seen + 1, lastAt: now });
    return seen + 1;
  }
  function forgetAnthropicSessionRefusals(accountId: string, sessionKey: string): void {
    sessionRefusals?.delete(`${accountId}\0${sessionKey}`);
  }
  function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
    const pause = pauses?.get(accountId);
    if (!pause) return undefined;
    const credential = getAccountCredential(instance, accountId);
    if (pause.until <= now || !credential || credentialGeneration(credential) !== pause.generation) {
      pauses!.delete(accountId); return undefined;
    }
    return pause.until;
  }
  /** True while the account's latest transient pause is younger than the detour grace window. */
  function anthropicRatePausedRecently(accountId: string, now = Date.now()): boolean {
    const mark = recent?.get(accountId);
    if (!mark) return false;
    const credential = getAccountCredential(instance, accountId);
    if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS || !credential || credentialGeneration(credential) !== mark.generation) {
      recent!.delete(accountId); return false;
    }
    return true;
  }
  function clearAnthropicRatePauses(): void { pauses = undefined; recent = undefined; strikes = undefined; sessionRefusals = undefined; }
  function reconcileAnthropicRatePauses(context: GenerationContext): number {
    let removed = 0;
    for (const id of pauses?.keys() ?? []) {
      if (context.oauthAccountKeys.has(`${instance}\0${id}`)) continue;
      pauses!.delete(id); removed++;
    }
    for (const id of recent?.keys() ?? []) if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) recent!.delete(id);
    for (const id of strikes?.keys() ?? []) if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) strikes!.delete(id);
    return removed;
  }
  function sweepExpiredAnthropicRatePauses(now = Date.now()): number {
    let removed = 0;
    for (const [id, pause] of pauses ?? []) if (pause.until <= now) { pauses!.delete(id); removed++; }
    for (const [id, mark] of recent ?? []) if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS) recent!.delete(id);
    for (const [id, row] of strikes ?? []) if (now - row.lastAt > ANTHROPIC_DETOUR_GRACE_MS) strikes!.delete(id);
    return removed;
  }
  return Object.freeze({ instance, pauseAnthropicRateAdmission, recordAnthropicRateRefusal, noteAnthropicRateSuccess,
    recordAnthropicSessionRefusal, forgetAnthropicSessionRefusals,
    anthropicRatePauseUntil, anthropicRatePausedRecently,
    clearAnthropicRatePauses, reconcileAnthropicRatePauses, sweepExpiredAnthropicRatePauses });
}
export type AnthropicRatePolicy = ReturnType<typeof createAnthropicRatePolicy>;
const instances = new Map<AnthropicInstanceId, AnthropicRatePolicy>();
export function anthropicRatePolicyFor(instance: AnthropicInstanceId): AnthropicRatePolicy {
  let facade = instances.get(instance);
  if (!facade) { facade = createAnthropicRatePolicy(instance); instances.set(instance, facade); }
  return facade;
}
export function reconcileAllAnthropicRatePauses(context: GenerationContext): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.reconcileAnthropicRatePauses(context);
  return removed;
}
export function sweepExpiredAllAnthropicRatePauses(now = Date.now()): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.sweepExpiredAnthropicRatePauses(now);
  return removed;
}
export function clearAllAnthropicRatePauses(): void {
  for (const facade of instances.values()) facade.clearAnthropicRatePauses();
}
export function pauseAnthropicRateAdmission(accountId: string, until: number): void {
  anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(accountId, until);
}
export function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
  return anthropicRatePolicyFor("anthropic").anthropicRatePauseUntil(accountId, now);
}
export function clearAnthropicRatePauses(): void { anthropicRatePolicyFor("anthropic").clearAnthropicRatePauses(); }
