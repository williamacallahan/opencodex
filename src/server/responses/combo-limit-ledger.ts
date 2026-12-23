/**
 * What one combo request learned about its targets' limits, and the answer that follows from it.
 *
 * The cooldown table alone would mislead: a pooled target whose accounts are all spent is never cooled, so
 * it looks servable, and a short cooldown can lapse while a later target is tried, so it looks untried.
 */
import { comboTargetHold } from "../../combos/failover";
import { describeComboExclusions } from "../../combos/resolve";
import { targetKey, type NormalizedComboConfig, type NormalizedComboTarget } from "../../combos/types";
import { isReplayRefusalResponse, markResponseNonReplayable } from "../../lib/upstream-retry";
import { isUsageLimited, modelHoldsOf, type ModelHold } from "../../lib/usage-limit";
import type { OcxConfig } from "../../types";
import type { consumeComboFailure } from "./core-combo-failure";
import { accountUsageLimitResponse, comboUnavailable, usageLimitResponse } from "./core-errors";
import { providerUsageHolds } from "./provider-usage-limit";

type ConsumedComboFailure = Awaited<ReturnType<typeof consumeComboFailure>>;

export class ComboLimitLedger {
  private readonly spent = new Map<string, ModelHold>();
  private readonly waits = new Map<string, "rate_limit" | "failing">();

  /** `accountOnly`: one account refused and another can serve, so the target is worth trying again. */
  note(key: string, status: number, usageLimit: ModelHold | undefined, accountOnly: boolean): void {
    if (usageLimit) this.spent.set(key, usageLimit);
    else if (accountOnly || status === 429 || status >= 500) this.waits.set(key, status === 429 ? "rate_limit" : "failing");
  }

  /**
   * The ladder ended on a 429 or a spent allowance. Answer for the whole combo: every provider with its
   * return date, or, when one of them is only cooling down, a limit that a retry can outlast.
   */
  answer(
    failure: Response, config: OcxConfig, combo: NormalizedComboConfig, comboId: string,
    selection: { eligible: (target: NormalizedComboTarget) => boolean; meteredAllowed: boolean },
  ): Response {
    const own = modelHoldsOf(failure);
    // A last target without credit or without the model does not erase the date an earlier one gave.
    const refused = this.spent.size > 0 && (failure.status === 402 || failure.status === 404);
    if ((!isUsageLimited(own) && failure.status !== 429 && !refused) || isReplayRefusalResponse(failure)) return failure;
    const now = Date.now();
    const alone = () => isUsageLimited(own) ? usageLimitResponse(own, now) : own ? accountUsageLimitResponse() : failure;
    const { reasons, evidence } = describeComboExclusions(config, comboId, selection.eligible, now, undefined,
      { meteredAllowed: selection.meteredAllowed, checkCooled: true });
    const holds = [...evidence.holds, ...evidence.selectable.flatMap(key => this.spent.get(key) ?? [])];
    if (!holds.some(hold => hold.kind === "usage_limit")) return alone();
    const servable = combo.targets.filter(target => evidence.selectable.includes(targetKey(target)) && !this.spent.has(targetKey(target)));
    const lapsed = servable.filter(target => this.waits.has(targetKey(target)));
    // Only a target never tried here is left, such as a Reserve lane this request may not use.
    if (servable.length > lapsed.length) return alone();
    const waiting = [...holds, ...lapsed.map((target): ModelHold => ({ provider: target.provider, model: target.model, kind: this.waits.get(targetKey(target))!, until: now + 1000 }))];
    const retryAt = waiting.flatMap(hold => (hold.kind === "rate_limit" || hold.kind === "failing") && hold.until !== null ? [hold.until] : []);
    return comboUnavailable(comboId, now, reasons,
      { noRetry: false, cooldownUntil: retryAt.length > 0 ? Math.min(...retryAt) : undefined, holds: waiting, dispatched: true });
  }
}

/** A conversation bound to one target gets that target's allowance as the whole answer; no other may serve it. */
export function ownerUsageLimitAnswer(
  config: OcxConfig, target: Pick<NormalizedComboTarget, "provider" | "model">,
  failure: Pick<ConsumedComboFailure, "response" | "usageLimit" | "nonReplayable">, pinnedAccountId?: string,
): Response | undefined {
  if (isReplayRefusalResponse(failure.response)) return undefined;
  const holds = providerUsageHolds(config, target.provider, target.model, failure.usageLimit, Date.now(), pinnedAccountId);
  if (!isUsageLimited(holds)) return undefined;
  const answer = usageLimitResponse(holds);
  if (failure.nonReplayable) markResponseNonReplayable(answer);
  return answer;
}

/** The same owner while it is still cooling from a spent allowance and nothing is sent. */
export function cooledOwnerUsageLimit(comboId: string, target: Pick<NormalizedComboTarget, "provider" | "model">, now: number): Response | undefined {
  const hold = comboTargetHold(comboId, target, now);
  return hold?.kind === "usage_limit" ? usageLimitResponse([hold], now) : undefined;
}

/** The last target refused for good, but the ones cooled before this request are only waiting for their allowance. */
export function heldUsageLimitAnswer(
  config: OcxConfig, comboId: string, eligible: (target: NormalizedComboTarget) => boolean, meteredAllowed: boolean,
): Response | undefined {
  const { evidence } = describeComboExclusions(config, comboId, eligible, Date.now(), undefined, { meteredAllowed, checkCooled: true });
  const waiting = evidence.holds.filter(hold => hold.kind !== "refused");
  return isUsageLimited(waiting) ? usageLimitResponse(waiting) : undefined;
}
