import { mapFill } from "../providers/resolved-model-policy-merge";
import type { OcxConfig, OcxProviderConfig } from "../types";

/**
 * Refresh OAuth-managed provider presets (`models`, `noReasoningModels`, and a stale `defaultModel`)
 * from the registry so a proxy update that revises a provider's models — e.g. dropping deprecated
 * Claude snapshots or adding a new grok endpoint not in the live `/models` — reaches EXISTING
 * configs on the next `ocx start`, instead of only fresh installs. The live `/models` fetch stays
 * the primary source; this keeps the static fallback (and models-not-in-/models) current.
 *
 * Only touches providers that are registry-managed AND still `authMode: "oauth"`. Preset fields
 * are refreshed, while the registry's `liveModels` default is normally filled only when no value
 * is stored. Persists + returns true when anything changed.
 */
function cloneProviderField(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (value && typeof value === "object") return JSON.parse(JSON.stringify(value));
  return value;
}

const OAUTH_RECONCILE_FIELDS: (keyof OcxProviderConfig)[] = [
  "models",
  "contextWindow",
  "modelContextWindows",
  "defaultMaxOutputTokens",
  "modelMaxOutputTokens",
  "modelInputModalities",
  "noReasoningModels",
  "noVisionModels",
  "reasoningEfforts",
  "modelReasoningEfforts",
  "reasoningEffortMap",
  "modelReasoningEffortMap",
  "noTemperatureModels",
  "noTopPModels",
  "noStopModels",
  "noPenaltyModels",
  "autoToolChoiceOnlyModels",
  "preserveReasoningContentModels",
];
// `requiresReasoningPlaceholderModels` is deliberately NOT reconciled here: no
// OAuth preset seeds it, so the delete-when-preset-undefined branch would wipe
// an explicit user opt-out (`[]`) on every startup. Registry seeds still reach
// existing rows through enrichProviderFromRegistry, which is fill-only and
// preserves explicit saved values.

/**
 * Saved limits and per-model declarations are operator input, including Copilot's
 * long-context evidence. Presets supply missing defaults, not replacements for
 * configured entries. Catalog rosters, capability lists and seeded reasoning
 * ladders still refresh below; unseeded tiers remain operator input.
 * Without provenance, a saved seed cannot be distinguished from an operator edit.
 */
const OAUTH_OPERATOR_MAP_FIELDS: ReadonlySet<keyof OcxProviderConfig> = new Set([
  "modelContextWindows", "modelMaxOutputTokens", "modelInputModalities",
  "modelReasoningEffortMap", "reasoningEffortMap",
]);
const OAUTH_OPERATOR_LIMIT_FIELDS: ReadonlySet<keyof OcxProviderConfig> = new Set([
  "contextWindow", "defaultMaxOutputTokens",
]);
const OAUTH_PRESERVE_WHEN_PRESET_UNSET: ReadonlySet<keyof OcxProviderConfig> = new Set([
  "reasoningEfforts",
]);

export const GOOGLE_ANTIGRAVITY_PROVIDER = "google-antigravity";
const GOOGLE_ANTIGRAVITY_LIVE_DISCOVERY_VERSION = 2 as const;

/** Only migrate the three-model experimental seed; an operator's later `liveModels: false` wins. */
export function isLegacyCommandCodeStaticCatalog(provider: OcxProviderConfig): boolean {
  return provider.liveModels === false
    && provider.defaultModel === "deepseek-v4-flash"
    && JSON.stringify(provider.models) === JSON.stringify(["deepseek-v4-flash", "kimi-k3", "glm-5.2"]);
}

function isLegacyAntigravityStaticCatalog(provider: OcxProviderConfig): boolean {
  // A fingerprint of the shape version 1 actually shipped, NOT of the current registry.
  // These literals must stay frozen as the model list moves on: matching them is how we
  // know the row is the untouched v1 seed rather than a user's own selection.
  return provider.liveModels === false
    && provider.adapter === "google"
    && provider.baseUrl === "https://daily-cloudcode-pa.googleapis.com"
    && provider.authMode === "oauth"
    && provider.googleMode === "cloud-code-assist"
    && provider.defaultModel === "gemini-3.6-flash"
    && JSON.stringify(provider.models) === JSON.stringify([
      "gemini-3.6-flash",
      "gemini-3.1-pro",
      "gemini-3.1-flash-image",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
    ]);
}

/** Refresh registry-owned catalog fields while preserving valid operator selections. */
export function applyOAuthPresetCatalog(
  provider: OcxProviderConfig,
  preset: OcxProviderConfig,
): void {
  for (const field of OAUTH_RECONCILE_FIELDS) {
    if (JSON.stringify(provider[field]) === JSON.stringify(preset[field])) continue;
    if (field === "modelReasoningEfforts") {
      // Known unmarked ladders are saved catalog seeds, not evidence of an
      // operator override. Preserve unseeded rows and explicit authoritative
      // overrides; refresh the preset-owned rows (e.g. xAI's effort ladder).
      const authoritative = provider.modelReasoningEffortsAuthoritative === true;
      provider.modelReasoningEfforts = mapFill(
        authoritative ? preset.modelReasoningEfforts : provider.modelReasoningEfforts,
        authoritative ? provider.modelReasoningEfforts : preset.modelReasoningEfforts,
      )[0];
    } else if (OAUTH_OPERATOR_MAP_FIELDS.has(field)) {
      provider[field] = mapFill<unknown>(
        preset[field] as Record<string, unknown> | undefined,
        provider[field] as Record<string, unknown> | undefined,
      )[0] as never;
    } else if (OAUTH_OPERATOR_LIMIT_FIELDS.has(field) && provider[field] !== undefined) {
      continue;
    } else if (preset[field] !== undefined) {
      provider[field] = cloneProviderField(preset[field]) as never;
    } else if (!OAUTH_PRESERVE_WHEN_PRESET_UNSET.has(field)) {
      delete provider[field];
    }
  }
  if (provider.liveModels === undefined && preset.liveModels !== undefined) {
    provider.liveModels = preset.liveModels;
  }
  // Heal only a selection that the refreshed static catalog no longer contains. Providers
  // with live discovery do not expose an enumerable account catalog here, so their saved
  // default remains operator-owned.
  if (
    provider.liveModels !== true &&
    provider.defaultModel
    && preset.defaultModel
    && preset.models
    && preset.models.length > 0
    && !(provider.models ?? []).includes(provider.defaultModel)
  ) {
    provider.defaultModel = preset.defaultModel;
  }
}

/** Promote only the versioned canonical static seed; unmarked `liveModels: false` remains user intent. */
export function migrateLegacyAntigravityStaticCatalog(config: OcxConfig): boolean {
  if (config.googleAntigravityStaticCatalogVersion !== 1) return false;
  const provider = config.providers[GOOGLE_ANTIGRAVITY_PROVIDER];
  if (provider && isLegacyAntigravityStaticCatalog(provider)) provider.liveModels = true;
  config.googleAntigravityStaticCatalogVersion = GOOGLE_ANTIGRAVITY_LIVE_DISCOVERY_VERSION;
  return true;
}
