import type { OcxConfig } from "../../types";
import type { UsageLimitEvidence } from "../../lib/usage-limit";
import { baseProviderLabel } from "../../providers/label";
import { getAccountSet } from "../../oauth/store";
import { anthropicRefusalCredentialIsCurrent, isAnthropicAccountScoped429 } from "../../oauth/anthropic-account-refusal";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isAnthropicBillingFailure } from "../../providers/anthropic-billing-refusal";
import { anthropicRoutingFor, formatAnthropicProviderForLog } from "../../oauth/anthropic-routing";
import { codexAccountLogLabel, oauthAccountLogLabel } from "../../codex/account-label";
import { isGenericFailoverProvider, rotateGenericOAuthAccountOn429 } from "../../oauth/generic-account-failover";
import { codexQuotaScopeForModel, getCodexQuotaHealthSnapshot } from "../../codex/routing";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";

export function cooledPoolAccountLabel(config: OcxConfig, providerName: string, modelId: string, label: string | undefined, response?: Response): string | undefined {
  if (!label) return undefined;
  const instance = configuredAnthropicInstance(config, providerName);
  if (instance && config.providers[providerName]?.authMode === "oauth") {
    const matches = getAccountSet(instance)?.accounts.filter(account =>
      formatAnthropicProviderForLog(instance, account.id) === label) ?? [];
    return matches.length === 1 && isAnthropicAccountScoped429(instance, matches[0]!.id, response, modelId) ? label : undefined;
  }
  const provider = config.providers[providerName];
  if (!provider || !isCanonicalOpenAiForwardProvider(provider)) return undefined;
  const matches = (config.codexAccounts ?? []).filter(account =>
    `${providerName}-${codexAccountLogLabel(account)}` === label);
  return matches.length === 1
    && getCodexQuotaHealthSnapshot(matches[0]!.id, codexQuotaScopeForModel(modelId))
    ? label : undefined;
}

/**
 * The generic OAuth pool's counterpart of `cooledPoolAccountLabel`. Its 429 names one account
 * through `accountLogLabel`, but the per-request account budget can end the pool's own rotation
 * before the last refused account is recorded. Hand that account to the pool's rotator, which
 * cools it under the pool's own Retry-After policy, and spare the target only when the pool still
 * has an eligible sibling. The rotator only peeks round-robin here: nothing is sent to that sibling.
 * A lone account or an all-cooled pool returns null and cools the target.
 */
export function cooledGenericOAuthAccountLabel(
  config: OcxConfig, providerName: string, modelId: string, label: string | undefined, retryAfter: string | undefined,
  usageLimit?: UsageLimitEvidence,
): string | undefined {
  const provider = config.providers[providerName];
  if (!label || !provider || !isGenericFailoverProvider(providerName, provider)) return undefined;
  const base = baseProviderLabel(providerName);
  const matches = getAccountSet(providerName)?.accounts.filter(account =>
    oauthAccountLogLabel(account.id, base) === label) ?? [];
  return matches.length === 1
    && rotateGenericOAuthAccountOn429(config, providerName, matches[0]!.id, retryAfter, Date.now(), modelId, false, usageLimit)
    ? label : undefined;
}

/**
 * A 402 credit-balance refusal names one Anthropic OAuth account -- the evidence the pool already
 * accepts on a 403 -- but the pool rotates only on 401/403/429, so the 402 reaches the combo with
 * that account still selectable. Cool it under the pool's entitlement backoff and spare the target
 * only while a sibling is eligible; a lone account or an exhausted pool still cools the target.
 */
export function creditRefusedAnthropicAccountLabel(
  config: OcxConfig, providerName: string, modelId: string, label: string | undefined,
  message: string, code: string | null | undefined, response: Response,
): string | undefined {
  const instance = configuredAnthropicInstance(config, providerName);
  if (!label || !instance || config.providers[providerName]?.authMode !== "oauth"
    || !isAnthropicBillingFailure(402, message, code)) return undefined;
  const routing = anthropicRoutingFor(instance);
  const matches = getAccountSet(instance)?.accounts.filter(account =>
    formatAnthropicProviderForLog(instance, account.id) === label) ?? [];
  return matches.length === 1
    && anthropicRefusalCredentialIsCurrent(response, instance, matches[0]!.id)
    && routing.recordAnthropicAccountRefusal(config, matches[0]!.id, 403, null)
    && routing.getEligibleAnthropicAccounts(Date.now(), modelId).length > 0
    ? label : undefined;
}
