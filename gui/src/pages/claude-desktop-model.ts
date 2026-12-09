import { makeCollapseStore } from "./collapse-store";
import { readSessionListCacheEntry } from "../session-list-cache";
import type { TFn, TKey } from "../i18n/shared";
import type { DesktopPickerStatus } from "../components/ClaudeDesktopPicker";
import {
  isDesktopVisibility, normalizeVisibility,
  type AppliedDesktopModel, type DesktopVisibility, type ListedDesktopModel,
} from "./claude-desktop-visibility";
import { FAMILIES, type DesktopProfile, type Family } from "./claude-desktop-roles";

/**
 * Family collapse lives under its own key: the Models page collapses PROVIDERS, and a
 * shared key would make folding "opus" here fold a provider of the same name there.
 */
export const FAMILY_COLLAPSE = makeCollapseStore("ocx.claudeDesktop.collapsedFamilies.v2");

export interface DesktopModel {
  route: string;
  label: string;
  available: boolean;
  contextWindow?: number;
  effortSupported?: boolean;
  supports1m?: boolean;
  assignment: DesktopProfile["assignments"][string];
}

export type DesktopMode = "first-party" | "gateway";
export const DESKTOP_MODES: readonly DesktopMode[] = ["first-party", "gateway"];

function isDesktopPickerStatus(value: unknown): value is DesktopPickerStatus {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.desired === "boolean"
    && typeof v.supported === "boolean"
    && ["trusted", "untrusted", "unsupported", "unknown"].includes(v.trust as string)
    && ["absent", "applied", "not_selected", "unsafe"].includes(v.profile as string)
    && typeof v.listenerReady === "boolean"
    && typeof v.effective === "boolean"
    && ["active", "restart_required", "unsupported_platform", "not_first_party", "integration_off", "disabled", "proxy_unavailable", "mode_not_committed", "trust_pending", "trust_declined", "profile_failed"].includes(v.reason as string)
    && typeof v.models === "number" && Number.isFinite(v.models) && v.models >= 0
    && (v.snapshotAt === null || typeof v.snapshotAt === "number")
    && (v.lastBootstrapAt === null || typeof v.lastBootstrapAt === "number")
    && (v.hint === undefined || typeof v.hint === "string")
    && (v.residual === undefined || (Array.isArray(v.residual) && v.residual.every(item => typeof item === "string")));
}

interface DesktopFirstPartyStatus {
  applied: boolean;
  stale: boolean;
  interceptEnabled: boolean;
  interceptReason?: string | null;
  pickerReason?: string | null;
  pickerFailurePort?: number;
  interceptRunning: boolean;
  proxyPort: number;
  caCertPath: string;
  picker?: DesktopPickerStatus;
  /** Desktop picker model id → OpenCodex route. Absent on servers that predate bindings. */
  modelBindings?: Record<string, string>;
  /** Common Desktop picker ids offered as add-row suggestions. */
  pickerSuggestions?: string[];
}

export interface DesktopStatus {
  desiredEnabled: boolean;
  /** Effective mode: a gateway profile on disk wins; otherwise the saved/default mode. */
  mode?: DesktopMode;
  riskWarning?: { code: string; message: string } | null;
  firstParty?: DesktopFirstPartyStatus;
  applied: boolean;
  appliedAt: string | null;
  stale: boolean;
  /**
   * Whether Desktop's _meta.json appliedId actually points at our profile.
   * Desktop serves only that one, so false means it is ignoring us even when
   * `applied` (our saved fingerprint) says otherwise. null = undeterminable.
   */
  activeProfile?: boolean | null;
  /** The static list Desktop runs now; null/absent when there is none to read. */
  appliedModels?: AppliedDesktopModel[] | null;
  health: { lastRequestAt: string | null; requestCount: number; errorCount: number };
}

/**
 * The status poll accepts any JSON today, so an error-shaped or malformed OK
 * payload would be cached and rendered as a real status until the next poll.
 * Validate before trusting either the wire or the cache.
 */
export function isDesktopStatus(value: unknown): value is DesktopStatus {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const health = v.health as Record<string, unknown> | null | undefined;
  if (v.mode !== undefined && !DESKTOP_MODES.includes(v.mode as DesktopMode)) return false;
  if (v.riskWarning !== undefined && v.riskWarning !== null) {
    const warning = v.riskWarning as Record<string, unknown>;
    if (typeof warning !== "object" || typeof warning.code !== "string" || typeof warning.message !== "string") return false;
  }
  if (v.firstParty !== undefined) {
    const fp = v.firstParty as Record<string, unknown> | null;
    if (typeof fp !== "object" || fp === null
      || typeof fp.applied !== "boolean" || typeof fp.stale !== "boolean"
      || typeof fp.interceptEnabled !== "boolean" || typeof fp.interceptRunning !== "boolean"
      || typeof fp.proxyPort !== "number" || typeof fp.caCertPath !== "string") return false;
    if (fp.picker !== undefined && !isDesktopPickerStatus(fp.picker)) return false;
    if (fp.modelBindings !== undefined) {
      const mb = fp.modelBindings;
      if (typeof mb !== "object" || mb === null || Array.isArray(mb)
        || Object.values(mb).some(route => typeof route !== "string")) return false;
    }
    if (fp.pickerSuggestions !== undefined
      && (!Array.isArray(fp.pickerSuggestions) || fp.pickerSuggestions.some(id => typeof id !== "string"))) return false;
  }
  if (v.appliedModels !== undefined && v.appliedModels !== null && (!Array.isArray(v.appliedModels)
    || v.appliedModels.some(row => typeof row?.name !== "string" || typeof row?.label !== "string"))) return false;
  return typeof v.desiredEnabled === "boolean"
    && typeof v.applied === "boolean"
    && (v.appliedAt === null || typeof v.appliedAt === "string")
    && typeof v.stale === "boolean"
    && typeof health === "object" && health !== null
    && (health.lastRequestAt === null || typeof health.lastRequestAt === "string")
    && typeof health.requestCount === "number"
    && typeof health.errorCount === "number";
}

export interface DesktopResponse {
  profile: DesktopProfile;
  models: DesktopModel[];
  rendered: ListedDesktopModel[];
  /** Absent on servers that predate #7702; null lists every model. */
  visibility?: DesktopVisibility | null;
  port: number;
}

export type PendingAction = "save" | "apply" | null;

export const FAMILY_KEYS: Record<Family, TKey> = {
  opus: "claudeDesktop.family.opus",
  fable: "claudeDesktop.family.fable",
  sonnet: "claudeDesktop.family.sonnet",
  haiku: "claudeDesktop.family.haiku",
};

export function cloneProfile(profile: DesktopProfile): DesktopProfile {
  return {
    version: 1,
    assignments: Object.fromEntries(
      Object.entries(profile.assignments).map(([route, assignment]) => [route, { ...assignment }]),
    ),
    defaults: { ...profile.defaults },
    // The saved-profile clone is compared against `profile` to compute `dirty`. Dropping the
    // applied-state markers here would make a freshly loaded profile read as unsaved the moment
    // the server had ever applied it.
    ...(profile.appliedFingerprint !== undefined ? { appliedFingerprint: profile.appliedFingerprint } : {}),
    ...(profile.appliedAt !== undefined ? { appliedAt: profile.appliedAt } : {}),
  };
}

export function normalizeProfile(data: DesktopResponse): DesktopProfile {
  const assignments = { ...data.profile.assignments };
  for (const model of data.models) {
    const current = assignments[model.route] ?? model.assignment;
    assignments[model.route] = {
      family: FAMILIES.includes(current?.family) ? current.family : "opus",
      alias: typeof current?.alias === "string" ? current.alias : "",
    };
  }
  return {
    version: 1,
    assignments,
    defaults: {
      opus: data.profile.defaults.opus ?? null,
      fable: data.profile.defaults.fable ?? null,
      sonnet: data.profile.defaults.sonnet ?? null,
      haiku: data.profile.defaults.haiku ?? null,
    },
  };
}

export function errorMessage(value: unknown, fallback: string): string {
  if (value && typeof value === "object" && "error" in value && typeof value.error === "string") return value.error;
  return fallback;
}

export function formatContextWindow(value: number | undefined, t: TFn): string | null {
  if (!value) return null;
  // 1 MiB and above is a whole "1M": providers report 2^20 (1048576), and
  // 1048576 / 1e6 = 1.048576 reads as a bug.
  if (value >= 1_048_576) return t("claudeDesktop.contextM", { n: Math.round(value / 1_048_576) });
  return value >= 1_000_000
    ? t("claudeDesktop.contextM", { n: value / 1_000_000 })
    : t("claudeDesktop.contextK", { n: Math.round(value / 1_000) });
}

export type CachedDesktop = { data: DesktopResponse; profile: DesktopProfile };

export function responseVisibility(data: DesktopResponse | null | undefined): DesktopVisibility | null {
  return isDesktopVisibility(data?.visibility) ? normalizeVisibility(data.visibility) : null;
}

function readDesktopCache(cacheKey: string): CachedDesktop | null {
  return readSessionListCacheEntry<CachedDesktop>(cacheKey)?.data ?? null;
}

export function readDesktopCachedAt(cacheKey: string): number | null {
  return readSessionListCacheEntry<CachedDesktop>(cacheKey)?.cachedAt ?? null;
}

export function seedDesktop(cacheKey: string) {
  const cached = readDesktopCache(cacheKey);
  return {
    held: cached,
    data: cached?.data ?? null,
    profile: cached?.profile ?? null,
    savedProfile: cached?.profile ? cloneProfile(cached.profile) : null,
    destinations: cached?.data
      ? Object.fromEntries(
        cached.data.models.map(model => [model.route, cached.profile.assignments[model.route]?.family ?? "opus"]),
      )
      : {} as Record<string, Family>,
  };
}
