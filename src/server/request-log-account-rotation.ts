import { ACCOUNT_LOG_LABEL_RE } from "../codex/account-label";
import type { CodexAffinityMove, CodexAffinityReason } from "../codex/routing";
import type { AnthropicAdmission } from "../oauth/anthropic-admission";
import { formatPoolSeatProviderId } from "../oauth/anthropic-model-quota";
import { classifyAnthropic429 } from "../oauth/anthropic-rate-limit-policy";
import type { AnthropicAccountSelection } from "../oauth/anthropic-routing";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { anthropicAccountTag } from "../providers/label";
import { isCodexUsageAccountLogLabel, type PersistedUsageAttempt } from "../usage/log";

/**
 * Did the account behind a sent attempt change between two sends of the same request?
 *
 * Any ACCOUNT change ends the attempt, not just an API-key one. Codex pool and generic OAuth
 * labels are `p`/`o` + 6 hex, which the key-only pattern never matched, so a rotation folded the
 * second account's sends, usage and label into the first attempt row: the request then reported
 * one attempt on the wrong account, and per-account usage attribution was silently wrong.
 * `isCodexUsageAccountLogLabel` (src/usage/log.ts) already persists those labels onto the
 * attempt through the broad pattern; this is the same pattern, read back at the split.
 *
 * The other axis a rotation can move: Anthropic's pool carries no label at all --
 * `stampOAuthAccountLabel` skips that base provider -- and keeps its account inside the
 * account-qualified log provider string (`anthropic-p<hex6>`), so the label test can never see an
 * Anthropic rotation. Comparing providers is safe because a sent attempt's provider is frozen by
 * `sealRequestAttemptIdentity`: the only way the two diverge after a send is the account moving
 * underneath the row.
 */
export function attemptAccountChanged(
  previousLabel: string | undefined,
  nextLabel: string | undefined,
  attemptProvider: string | undefined,
  currentProvider: string,
): boolean {
  const labelChanged = previousLabel !== nextLabel
    && (ACCOUNT_LOG_LABEL_RE.test(previousLabel ?? "") || ACCOUNT_LOG_LABEL_RE.test(nextLabel ?? ""));
  return labelChanged || (attemptProvider !== undefined && attemptProvider !== currentProvider && currentProvider.length > 0);
}

/** Stamp an attempt's identity; after its first send the account is frozen (see attemptAccountChanged). */
export function sealRequestAttemptIdentity(
  attempt: PersistedUsageAttempt | undefined,
  provider: string,
  adapter: string,
  accountLogLabel?: string,
): void {
  if (!attempt) return;
  if (attempt.provider !== provider || attempt.adapter !== adapter) delete attempt.credentialSource;
  // The adapter keeps re-stamping: a mid-turn wire rotation is still this same physical send.
  attempt.adapter = adapter;
  if (attempt.sendCount === 0) {
    attempt.provider = provider;
    // The Anthropic pool tag is a pure function of this frozen provider, so a failover split
    // (a fresh attempt sealed with the next account's provider) carries the next account's tag.
    const accountTag = anthropicAccountTag(provider);
    if (accountTag) attempt.accountTag = accountTag;
    else delete attempt.accountTag;
    if (isCodexUsageAccountLogLabel(accountLogLabel)) attempt.accountLogLabel = accountLogLabel;
    else delete attempt.accountLogLabel;
    return;
  }
  // After a send the account is settled; only a label that arrives late for the same account lands.
  if (attempt.accountLogLabel === undefined && isCodexUsageAccountLogLabel(accountLogLabel)) {
    attempt.accountLogLabel = accountLogLabel;
  }
}

export interface AnthropicAttributionTarget {
  affinity?: CodexAffinityMove;
  affinityReason?: CodexAffinityReason;
  returnedFromTransientDetourAccount?: string;
  poolMove?: { from: string; to: string; cause: "pool_usage_limit" | "pool_transient_detour" };
}

export type AnthropicRecoveryOutcome =
  | { readonly cause: "pool_usage_limit" | "pool_transient_detour"; readonly affinity: "detour" | "rebound"; readonly affinityReason: "transient" | "quota_refusal" }
  | { readonly cause: "unusable"; readonly affinity: "rebound"; readonly affinityReason: "unusable" };

/** Derive affinity transition metadata for a settled Anthropic pool selection. */
export function describeAnthropicSelectionAffinity(
  selection: AnthropicAccountSelection,
  accountId: string,
  hasConversation: boolean,
): { readonly affinity: CodexAffinityMove; readonly affinityReason: CodexAffinityReason } {
  if (!hasConversation) return { affinity: "unbound", affinityReason: "no_conversation" };
  const quotaHeadroom = selection.reason === "lowest-usage" || selection.reason === "fill-first" || selection.reason === "round-robin";
  if (selection.unusable) return { affinity: selection.detour ? "detour" : "rebound", affinityReason: "unusable" };
  if (selection.detour) {
    if (selection.poolMove?.cause === "pool_usage_limit") {
      return { affinity: "detour", affinityReason: quotaHeadroom ? "quota_headroom" : "quota_refusal" };
    }
    return { affinity: "detour", affinityReason: "transient" };
  }
  if (selection.reason === "affinity") return { affinity: "reused", affinityReason: "healthy" };
  if (selection.poolMove && selection.poolMove.fromAccountId !== accountId) {
    if (selection.poolMove.cause === "pool_transient_detour") return { affinity: "rebound", affinityReason: "transient" };
    return { affinity: "rebound", affinityReason: quotaHeadroom ? "quota_headroom" : "quota_refusal" };
  }
  return { affinity: "new_bind", affinityReason: "healthy" };
}

/** Stamp pool move and affinity provenance for a settled Anthropic account selection. */
export function noteAnthropicSelectionAffinity(
  target: AnthropicAttributionTarget,
  instance: AnthropicInstanceId,
  accountId: string,
  selection: AnthropicAccountSelection,
  hasConversation: boolean,
): void {
  const { affinity, affinityReason } = describeAnthropicSelectionAffinity(selection, accountId, hasConversation);
  target.affinity = affinity;
  target.affinityReason = affinityReason;
  if (hasConversation && selection.poolMove && selection.poolMove.fromAccountId !== accountId) {
    target.poolMove = {
      from: formatPoolSeatProviderId(instance, selection.poolMove.fromAccountId),
      to: formatPoolSeatProviderId(instance, accountId),
      cause: selection.poolMove.cause,
    };
  } else {
    delete target.poolMove;
  }
}

/** Classify an inline Anthropic pool failover once for both native Messages and translated Responses. */
export function classifyAnthropicRecoveryOutcome(
  admission: AnthropicAdmission,
  statusCode?: number,
  headers?: Pick<Headers, "get">,
): AnthropicRecoveryOutcome {
  if (statusCode === 401 || statusCode === 403 || !admission.recoverable) {
    return { cause: "unusable", affinity: "rebound", affinityReason: "unusable" };
  }
  const isQuotaHold = admission.kind === "held" && (admission.reason === "family" || admission.hold?.quota === true);
  const headerKind = headers !== undefined ? classifyAnthropic429(headers) : undefined;
  const transient = statusCode === 529
    || (!isQuotaHold && (
      (headerKind !== undefined && headerKind !== "shared-quota" && headerKind !== "family-quota")
      || (admission.kind === "held" && admission.reason === "rate-paused")
      || statusCode === undefined
    ));
  if (transient) {
    return { cause: "pool_transient_detour", affinity: "detour", affinityReason: "transient" };
  }
  return { cause: "pool_usage_limit", affinity: "rebound", affinityReason: "quota_refusal" };
}

/** Apply classified inline Anthropic pool failover attribution without inventing a pool move for 401/403 changes. */
export function applyAnthropicRecoveryAttribution(
  target: AnthropicAttributionTarget,
  instance: AnthropicInstanceId,
  originProvider: string | undefined,
  nextAccountId: string,
  outcome: AnthropicRecoveryOutcome,
): void {
  const to = formatPoolSeatProviderId(instance, nextAccountId);
  target.affinity = outcome.affinity;
  target.affinityReason = outcome.affinityReason;
  delete target.returnedFromTransientDetourAccount;
  if (outcome.cause !== "unusable" && originProvider && originProvider !== to) {
    target.poolMove = { from: originProvider, to, cause: outcome.cause };
  } else {
    delete target.poolMove;
  }
}
