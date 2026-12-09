import {
  normalizeCompatibilityDto,
  type CompatibilitySuiteDraft,
  type ModelOption,
  type RoutingProfileDto,
  type UnknownCostCapMode,
  type UnknownEvidenceMode,
} from "../routing-profile-editor-data";
import type { useT } from "../i18n/shared";

export type DryRunCandidate = {
  provider: string;
  model: string;
  eligible: boolean;
  exclusions: Array<{ code: string; detail?: string }>;
  score?: { total: number; components: Record<string, number | undefined> };
  cost?: { capOutcome?: string; estimatedUsd?: number; incomplete?: boolean; limitUsd?: number };
};

export type Analytics = {
  totalRequests: number;
  successRate: number | null;
  fallbackRate: number | null;
  confidence: string | null;
  historyTruncated: boolean;
  cooldownTriggeringFailures: number;
  durationMs: { p50?: number; p95?: number; p99?: number; sampleCount: number };
  firstOutputMs: { p50?: number; p95?: number; p99?: number; sampleCount: number; coverage: number | null };
  breakdown: Array<{ provider: string; model: string; requests: number; successRate: number | null; p50DurationMs?: number }>;
};

export type DryRunResult = {
  candidates: DryRunCandidate[];
  selectedIndex: number | null;
  trace?: { profile?: { revision?: string } };
};

export type ProviderDto = {
  disabled?: boolean;
  defaultModel?: string;
};

export type ConfigDto = {
  providers?: Record<string, ProviderDto>;
};

export const BOOLEAN_REQUIREMENTS = [
  "tools",
  "imageInput",
  "structuredOutput",
  "localOnly",
  "remoteAllowed",
  "encryptedCodexTasks",
] as const;
export const STRING_REQUIREMENTS = ["reasoningEffort", "serviceTier"] as const;
export const NUMERIC_REQUIREMENT_SPEC = {
  minContextWindow: { min: 1, max: undefined, step: 1 },
  minQuotaHeadroom: { min: 0, max: 1, step: "any" },
} as const;
export const NUMERIC_REQUIREMENTS = Object.keys(NUMERIC_REQUIREMENT_SPEC) as Array<keyof typeof NUMERIC_REQUIREMENT_SPEC>;
export const OPTIMIZE_KEYS = ["latency", "health", "cost", "quota"] as const;
export const UNKNOWN_EVIDENCE_KEYS = ["capability", "health", "quota", "cost"] as const;
export const UNKNOWN_EVIDENCE_OPTIONS: UnknownEvidenceMode[] = ["allow", "penalize", "exclude"];
export const UNKNOWN_COST_CAP_OPTIONS: UnknownCostCapMode[] = ["allow", "exclude"];

export type LabCatalogScenario = CompatibilitySuiteDraft;
export type LabCatalogSuiteOption = CompatibilitySuiteDraft & { key: string };

export function catalogSuiteKey(suite: CompatibilitySuiteDraft): string {
  return `${suite.evidenceLayer}:${suite.suiteId}`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function uniqueCatalogSuites(scenarios: unknown[]): LabCatalogSuiteOption[] {
  const seen = new Set<string>();
  const suites: LabCatalogSuiteOption[] = [];
  for (const scenario of scenarios) {
    if (!isPlainObject(scenario)) continue;
    const suiteId = typeof scenario.suiteId === "string" ? scenario.suiteId.trim() : "";
    const evidenceLayer = scenario.evidenceLayer;
    if (!suiteId || (evidenceLayer !== "protocol_conformance" && evidenceLayer !== "live_route_compatibility")) {
      continue;
    }
    const suite: LabCatalogScenario = { suiteId, evidenceLayer };
    const key = catalogSuiteKey(suite);
    if (seen.has(key)) continue;
    seen.add(key);
    suites.push({ ...suite, key });
  }
  return suites.sort((a, b) => {
    const layerCmp = a.evidenceLayer.localeCompare(b.evidenceLayer);
    if (layerCmp !== 0) return layerCmp;
    return a.suiteId.localeCompare(b.suiteId);
  });
}

export function suiteSelected(
  requiredSuites: CompatibilitySuiteDraft[],
  suite: CompatibilitySuiteDraft,
): boolean {
  return requiredSuites.some(row =>
    row.suiteId === suite.suiteId && row.evidenceLayer === suite.evidenceLayer);
}

export function fmtMs(value: number | undefined, unavailable: string): string {
  return value === undefined ? unavailable : `${Math.round(value)}ms`;
}

export function fmtRate(value: number | null | undefined, unavailable: string): string {
  return value === null || value === undefined ? unavailable : `${Math.round(value * 100)}%`;
}

export function fmtCapOutcome(
  value: string | undefined,
  t: ReturnType<typeof useT>,
  unavailable: string,
): string {
  switch (value) {
    case "satisfied":
      return t("routing.capOutcome.satisfied");
    case "exceeded":
      return t("routing.capOutcome.exceeded");
    case "unknown-allowed":
      return t("routing.capOutcome.unknown-allowed");
    case "unknown-excluded":
      return t("routing.capOutcome.unknown-excluded");
    default:
      return unavailable;
  }
}

export function fmtExclusion(code: string, t: ReturnType<typeof useT>): string {
  switch (code) {
    case "capability-unsatisfied":
      return t("routing.exclusion.capability-unsatisfied");
    case "unknown-capability":
      return t("routing.exclusion.unknown-capability");
    case "cost-limit":
      return t("routing.exclusion.cost-limit");
    case "cost-limit-unknown":
      return t("routing.exclusion.cost-limit-unknown");
    case "cooldown":
      return t("routing.exclusion.cooldown");
    case "unknown-health":
      return t("routing.exclusion.unknown-health");
    case "unknown-quota":
      return t("routing.exclusion.unknown-quota");
    case "unknown-price":
      return t("routing.exclusion.unknown-price");
    default:
      return t("routing.exclusion.other", { code });
  }
}


export function parseProfiles(raw: unknown): RoutingProfileDto[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid-profiles-response");
  const profiles = (raw as { profiles?: unknown }).profiles;
  if (!Array.isArray(profiles)) throw new Error("invalid-profiles-response");
  const valid = profiles.filter((profile): profile is RoutingProfileDto => {
    if (!isPlainObject(profile)) return false;
    // Validate the complete DTO shape: routingProfileDraftFromDto dereferences
    // these nested objects, so a management response that omits any of them
    // must be rejected here rather than crash the load path.
    return typeof profile.id === "string"
      && typeof profile.model === "string"
      && typeof profile.revision === "string"
      && Array.isArray(profile.candidates)
      && isPlainObject(profile.require)
      && isPlainObject(profile.optimize)
      && isPlainObject(profile.limits)
      && isPlainObject(profile.unknownEvidence);
  });
  if (profiles.length > 0 && valid.length === 0) throw new Error("invalid-profiles-response");
  return valid.map(profile => {
    const compatibility = normalizeCompatibilityDto(
      "compatibility" in profile ? profile.compatibility : undefined,
    );
    const rest = { ...profile };
    delete rest.compatibility;
    return {
      ...rest,
      alias: profile.alias ?? null,
      ...(compatibility ? { compatibility } : {}),
    };
  });
}

export function parseModels(raw: unknown): ModelOption[] {
  const rows = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { models?: unknown }).models)
      ? (raw as { models: unknown[] }).models
      : [];
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const provider = typeof (row as { provider?: unknown }).provider === "string"
      ? (row as { provider: string }).provider.trim()
      : "";
    const id = typeof (row as { id?: unknown }).id === "string"
      ? (row as { id: string }).id.trim()
      : "";
    if (!provider || !id || provider === "combo" || provider === "policy") continue;
    if ((row as { disabled?: unknown }).disabled === true) continue;
    const key = JSON.stringify([provider, id]);
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({ provider, id });
  }
  return models;
}

export function selectedAfterLoad(
  profiles: RoutingProfileDto[],
  currentId: string | null,
  preferredId?: string,
): RoutingProfileDto | null {
  const requestedId = preferredId ?? currentId;
  if (requestedId) {
    const match = profiles.find(profile => profile.id === requestedId);
    if (match) return match;
  }
  return profiles[0] ?? null;
}
