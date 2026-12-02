/**
 * The one answer to "may this Anthropic pool account serve a request now", so eligibility, the
 * cooldown error, the retry-alternate check and the resolver's pool-off and affinity checks read
 * the same verdict instead of re-deriving it clause by clause.
 */

import { routeCandidates, type AnthropicRouteDecision } from "./anthropic-model-routes";

/** The latest hold on one account and its known window reset; see `anthropicAccountHold`. */
export interface AnthropicAccountHold {
  until: number;
  quota: boolean;
  resetAt?: number;
}

/** What an own-audience re-check needs beyond the account: its model, route, and clock. */
export interface AnthropicAdmissionQuery {
  readonly model?: string;
  readonly decision: AnthropicRouteDecision | null;
  readonly now?: number;
}

export interface AnthropicAdmissionAccount {
  readonly paused?: boolean;
  readonly needsReauth?: boolean;
}

/** The instance's live readers, passed in so this file stays free of routing state. */
export interface AnthropicAdmissionProbes {
  cooled(accountId: string, now: number): boolean;
  ratePauseUntil(accountId: string, now: number): number | undefined;
  steerUntil(accountId: string, now: number): number | undefined;
  familyRejected(accountId: string, model: string | undefined, now: number): boolean;
  credentialUsable(accountId: string, now: number): boolean;
  hold(accountId: string, now: number, model: string | undefined): AnthropicAccountHold | null;
}

interface AnthropicAdmissionBase {
  /**
   * Present, not paused, not awaiting reauthentication, and holding a usable credential: the account
   * is only waiting out a hold or serving. Independent of holds because a cooldown error must skip an
   * account that also needs reauthentication, while the pool-off check must still see its cooldown.
   */
  readonly recoverable: boolean;
}

export type AnthropicAdmission =
  /** `steeredUntil`: admitted, but placement keeps new sessions off it until then; its own sessions still use it. */
  | (AnthropicAdmissionBase & { readonly kind: "ok"; readonly steeredUntil?: number })
  /** `hold` is null when the hold has no deadline to report (a family exclusion without a retry time). */
  | (AnthropicAdmissionBase & {
    readonly kind: "held";
    readonly reason: "cooled" | "rate-paused" | "family";
    readonly hold: AnthropicAccountHold | null;
  })
  | (AnthropicAdmissionBase & {
    readonly kind: "excluded";
    readonly reason: "missing" | "paused" | "reauth" | "credential";
  });

export function anthropicRecoverable(
  accountId: string,
  account: AnthropicAdmissionAccount | undefined,
  credentialUsable: (accountId: string, now: number) => boolean,
  now: number,
): boolean {
  return account !== undefined && account.paused !== true && account.needsReauth !== true
    && credentialUsable(accountId, now);
}

/**
 * Holds are tested before reauth, credential and missing so that a held account that is also
 * unusable still reports its hold to the pool-off active check; `recoverable` carries the
 * unusable facts for the readers that must skip such an account.
 */
export function anthropicAdmission(
  accountId: string,
  account: AnthropicAdmissionAccount | undefined,
  probes: AnthropicAdmissionProbes,
  now: number,
  model: string | undefined,
): AnthropicAdmission {
  const recoverable = anthropicRecoverable(accountId, account, probes.credentialUsable, now);
  if (account?.paused === true) return { kind: "excluded", reason: "paused", recoverable };
  const reason = probes.cooled(accountId, now) ? "cooled"
    : probes.ratePauseUntil(accountId, now) ? "rate-paused"
      : probes.familyRejected(accountId, model, now) ? "family" : null;
  if (reason) return { kind: "held", reason, hold: probes.hold(accountId, now, model), recoverable };
  if (account === undefined) return { kind: "excluded", reason: "missing", recoverable };
  if (account.needsReauth === true) return { kind: "excluded", reason: "reauth", recoverable };
  if (!recoverable) return { kind: "excluded", reason: "credential", recoverable };
  const steeredUntil = probes.steerUntil(accountId, now);
  return steeredUntil === undefined ? { kind: "ok", recoverable } : { kind: "ok", recoverable, steeredUntil };
}

export function anthropicSteeredUntil(admission: AnthropicAdmission): number | undefined {
  return admission.kind === "ok" ? admission.steeredUntil : undefined;
}

/**
 * Placement drops steered accounts before the route filter, so a `fallback` route can widen past a
 * steered declared account. With `widen`, a placement whose every candidate is steered uses them all;
 * an alternate never does. The `own` audience skips this filter in the caller.
 */
export function anthropicPlacementCandidates(
  eligible: readonly string[],
  isSteered: (accountId: string) => boolean,
  decision: AnthropicRouteDecision | null,
  widen: boolean,
): string[] {
  const open = routeCandidates(eligible.filter(id => !isSteered(id)), decision);
  return open.length === 0 && widen ? routeCandidates(eligible, decision) : open;
}

/**
 * Who is asking for candidates: `placement` chooses an account for a new session, a peek or an
 * alternate; `own` re-checks the account a session already holds, which placement-only exclusions
 * must never withdraw.
 */
export type AnthropicCandidateAudience = "placement" | "own";

export function anthropicCooled(admission: AnthropicAdmission): boolean {
  return admission.kind === "held" && admission.reason === "cooled";
}

/** A bound session keeps its account through a rate pause or family exclusion, but not a cooldown. */
export function anthropicBindingSurvives(admission: AnthropicAdmission): boolean {
  return admission.recoverable && !anthropicCooled(admission);
}

/**
 * With the pool off, the active account is not trusted while paused or held. Reauth and credential
 * exclusions are deliberately absent: they surface later as a login-required refusal.
 */
export function anthropicPausedOrHeld(admission: AnthropicAdmission): boolean {
  return admission.kind === "held" || (admission.kind === "excluded" && admission.reason === "paused");
}
