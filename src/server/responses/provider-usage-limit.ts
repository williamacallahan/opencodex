/**
 * Whether a refusal means the whole provider is out of usage for this model, and until when.
 *
 * Upstream speaks for one credential. A pooled provider may still hold accounts or keys that can serve,
 * tried or not, and a client told to stop for days would never reach them. So the pool answers when there
 * is one, and an answer it cannot prove stays with the single account.
 */
import type { OcxConfig } from "../../types";
import { codexPoolOnlyExcludesMain } from "../../codex/account-usability";
import { createPoolReserveWalk, modelHasPoolReserve } from "../../codex/pool-reserve";
import { codexQuotaScopeForModel } from "../../codex/routing";
import { codexPoolUsageLimit } from "../../codex/routing/pool-recovery";
import { usageLimitEvidenceFromBody, type ModelHold, type UsageLimitEvidence } from "../../lib/usage-limit";
import { anthropicRoutingFor } from "../../oauth/anthropic-routing";
import { genericPoolUsageLimit, isGenericFailoverProvider } from "../../oauth/generic-account-failover";
import { resolveAnthropicModelRouteForInstance } from "../../oauth/anthropic-model-routes";
import { getAccountSet } from "../../oauth/store";
import { providerCodexAccountMode } from "../../providers/registry";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { apiKeyPoolUsageLimit } from "../../providers/key-failover";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";

export function providerUsageLimit(
  config: OcxConfig, providerName: string, modelId: string, evidence: UsageLimitEvidence | undefined, now = Date.now(), pinnedAccountId?: string,
): UsageLimitEvidence | undefined {
  const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  const instance = provider?.authMode === "oauth" ? configuredAnthropicInstance(config, providerName) : undefined;
  if (instance) return anthropicRoutingFor(instance).anthropicPoolUsageLimitAfterRefusal(now,
    resolveAnthropicModelRouteForInstance(instance, config, modelId).decision, modelId)?.usageLimit ?? undefined;
  if (!evidence || !provider) return evidence;
  // A pinned or Direct request cannot move to another seat, so that account's word is final.
  if (pinnedAccountId !== undefined || providerCodexAccountMode(providerName, provider) === "direct") return evidence;
  if (isCanonicalOpenAiForwardProvider(provider)) {
    // Luna is served from Reserve on exactly the seats whose included usage is spent.
    if (modelHasPoolReserve(modelId) && createPoolReserveWalk(config, now).remaining.size > 0) return undefined;
    return codexPoolUsageLimit(config, now, codexQuotaScopeForModel(modelId),
      { mainCandidate: !codexPoolOnlyExcludesMain(config), refused: evidence });
  }
  if (isGenericFailoverProvider(providerName, provider)) return genericPoolUsageLimit(providerName, modelId, evidence, now);
  return apiKeyPoolUsageLimit(providerName, provider, evidence, now);
}

/** The hold to record on a refusal; empty when upstream named a spent account but the provider can still serve. */
export function providerUsageHolds(...[config, provider, model, evidence, now, pinnedAccountId]: Parameters<typeof providerUsageLimit>): readonly ModelHold[] | undefined {
  const limit = providerUsageLimit(config, provider, model, evidence, now, pinnedAccountId);
  if (!limit) {
    // A lone Anthropic account that upstream did not mark as spent has no sibling to continue on.
    const instance = evidence && configuredAnthropicInstance(config, provider);
    return !evidence || (instance && (getAccountSet(instance)?.accounts.length ?? 0) < 2) ? undefined : [];
  }
  return [{ provider, model, kind: "usage_limit", until: limit.resetsAt, ...(limit.recheckAt !== undefined ? { recheckAt: limit.recheckAt } : {}) }];
}

/** A local ChatGPT refusal sends nothing, so only the seats' own readings can say whether usage is what ran out. */
export function localPoolUsageLimit(config: OcxConfig, providerName: string, modelId: string, now: number): UsageLimitEvidence | undefined {
  const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  return provider && isCanonicalOpenAiForwardProvider(provider)
    ? codexPoolUsageLimit(config, now, codexQuotaScopeForModel(modelId), { mainCandidate: !codexPoolOnlyExcludesMain(config) }) : undefined;
}

/** The verdict on a complete refused response. Nothing rotates on a 402, so its key would be asked again: it stays as upstream sent it. */
export function refusalUsageHolds(
  config: OcxConfig, route: { providerName: string; modelId: string; codexAccountId?: string }, response: Response, body: string,
): readonly ModelHold[] | undefined {
  const holds = providerUsageHolds(config, route.providerName, route.modelId,
    usageLimitEvidenceFromBody(response.status, body, response.headers.get("retry-after")), undefined, route.codexAccountId);
  return holds?.length === 0 && response.status === 402 ? undefined : holds;
}

/**
 * A combo target that stops partway through an answer cannot be replaced in that turn, and it was never
 * cooled. The client's retry is what reaches the next target, or the answer for the whole combo.
 */
export function comboStreamHolds(holds: readonly ModelHold[] | undefined): readonly ModelHold[] | undefined {
  return holds?.map(hold => ({ ...hold, recheckAt: Date.now() + 2000 }));
}
