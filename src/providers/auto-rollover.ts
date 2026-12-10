import type { OcxProviderConfig } from "../types/provider";

/**
 * Whether automatic rollover (combos, routing profiles, subagent fallback, hard-lock fallback,
 * bare-model/pattern/redirect inference) may route to this provider. Absent or `true` allows
 * rollover; explicit `false` restricts the provider to direct requests only (when enabled).
 */
export function providerAllowsAutoRollover(
  provider: Pick<OcxProviderConfig, "autoRollover"> | undefined,
): boolean {
  return provider?.autoRollover !== false;
}

/** Whether a provider is both enabled (`disabled !== true`) and opted in to auto-rollover. */
export function isAutoRolloverProviderEnabled(
  provider: Pick<OcxProviderConfig, "disabled" | "autoRollover"> | undefined,
): boolean {
  return !!provider && provider.disabled !== true && provider.autoRollover !== false;
}

/** Validate and apply `autoRollover` PATCH mutations cleanly (absent is omitted; true clears sparse false). */
export function applyAutoRolloverPatch(
  rawBody: Record<string, unknown>,
  next: OcxProviderConfig,
): { error?: string; touched: boolean } {
  if (!Object.hasOwn(rawBody, "autoRollover")) return { touched: false };
  if (typeof rawBody.autoRollover !== "boolean") return { error: "autoRollover must be a boolean", touched: false };
  if (rawBody.autoRollover) delete next.autoRollover;
  else next.autoRollover = false;
  return { touched: true };
}
