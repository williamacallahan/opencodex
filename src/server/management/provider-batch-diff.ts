import { isDeepStrictEqual } from "node:util";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import type { OcxProviderConfig } from "../../types";

export interface ProviderBatchDiff {
  readonly destinationChanged: string[];
  readonly changedProviders: string[];
  readonly codexAffected: boolean;
}

function providerDestinationChanged(before: OcxProviderConfig | undefined, after: OcxProviderConfig): boolean {
  if (!before) return true;
  return before.baseUrl !== after.baseUrl
    || before.proxy !== after.proxy
    || before.allowPrivateNetwork !== after.allowPrivateNetwork
    || before.adapter !== after.adapter
    || before.authMode !== after.authMode;
}

function isCodexRelevantProvider(name: string, provider: OcxProviderConfig | undefined): boolean {
  if (name === "openai" || name === "codex" || name === "codex-lb") return true;
  return provider !== undefined && isCanonicalOpenAiForwardProvider(provider);
}

/**
 * Scope PUT /api/providers DNS validation and post-save cache/affinity invalidation
 * to only the providers whose configuration actually changed.
 */
export function computeProviderBatchDiff(
  beforeProviders: Record<string, OcxProviderConfig>,
  afterProviders: Record<string, OcxProviderConfig>,
): ProviderBatchDiff {
  const destinationChanged: string[] = [];
  const changedProviders: string[] = [];
  let codexAffected = false;
  const allNames = new Set([...Object.keys(beforeProviders), ...Object.keys(afterProviders)]);

  for (const name of allNames) {
    const before = beforeProviders[name];
    const after = afterProviders[name];
    if (after && providerDestinationChanged(before, after)) {
      destinationChanged.push(name);
    }
    if (!before || !after || !isDeepStrictEqual(before, after)) {
      changedProviders.push(name);
      if (isCodexRelevantProvider(name, before) || isCodexRelevantProvider(name, after)) {
        codexAffected = true;
      }
    }
  }

  return { destinationChanged, changedProviders, codexAffected };
}
