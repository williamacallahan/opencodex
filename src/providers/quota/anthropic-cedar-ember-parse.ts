import type { ProviderQuotaResetGrant, ProviderQuotaResetGrantItem } from "../quota-types";
import { normalizeResetAt, PASSIVE_OBSERVATION_MAX_AGE_MS } from "../quota-wire";

const MAX_ITEMS = 32;
const MAX_TEXT_LENGTH = 160;

function sanitizeText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_TEXT_LENGTH);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseItem(raw: unknown): ProviderQuotaResetGrantItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const id = sanitizeText(row.id ?? row.grant_id ?? row.grantId);
  const expiresAt = normalizeResetAt(row.expiresAt ?? row.expires_at ?? row.validUntil ?? row.valid_until);
  const status = sanitizeText(row.status ?? row.state);
  if (id === undefined && expiresAt === undefined && status === undefined) return null;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/** Validate and normalize a persisted or incoming reset-grant snapshot; returns undefined when unusable or future-dated. */
export function normalizeProviderQuotaResetGrant(raw: unknown, now?: number): ProviderQuotaResetGrant | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const observedAt = row.observedAt;
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt <= 0) return undefined;
  if (now !== undefined && observedAt > now) return undefined;

  const eligible = typeof row.eligible === "boolean" ? row.eligible : undefined;
  const ineligibleReason = sanitizeText(row.ineligibleReason);
  const remainingCount = nonNegativeInt(row.remainingCount);
  const totalCount = nonNegativeInt(row.totalCount);
  const validUntil = normalizeResetAt(row.validUntil);
  const source = row.source === "intercept" || row.source === "relay" ? row.source : undefined;
  const rawItems = Array.isArray(row.items) ? row.items.slice(0, MAX_ITEMS) : [];
  const items = rawItems.flatMap(entry => {
    const parsed = parseItem(entry);
    return parsed ? [parsed] : [];
  });

  if (
    eligible === undefined
    && ineligibleReason === undefined
    && remainingCount === undefined
    && totalCount === undefined
    && validUntil === undefined
    && items.length === 0
  ) {
    return undefined;
  }

  return {
    ...(eligible !== undefined ? { eligible } : {}),
    ...(ineligibleReason !== undefined ? { ineligibleReason } : {}),
    ...(remainingCount !== undefined ? { remainingCount } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    observedAt,
    ...(validUntil !== undefined ? { validUntil } : {}),
    ...(items.length > 0 ? { items } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

export function isProviderQuotaResetGrantCurrent(grant: ProviderQuotaResetGrant, now: number): boolean {
  if (grant.observedAt > now) return false;
  if (grant.validUntil !== undefined && grant.validUntil <= now) return false;
  return now - grant.observedAt < PASSIVE_OBSERVATION_MAX_AGE_MS;
}

export function pickNewerResetGrant(
  left: ProviderQuotaResetGrant | undefined,
  right: ProviderQuotaResetGrant | undefined,
): ProviderQuotaResetGrant | undefined {
  if (!left) return right;
  if (!right) return left;
  return right.observedAt >= left.observedAt ? right : left;
}

function parseRawGrantObject(
  candidate: Record<string, unknown>,
  observedAt: number,
  source: "intercept" | "relay",
): ProviderQuotaResetGrant | null {
  const nestedStatus = candidate.status && typeof candidate.status === "object" && !Array.isArray(candidate.status)
    ? candidate.status as Record<string, unknown>
    : null;
  const target = nestedStatus ?? candidate;
  const rawList = target.grants ?? target.resets ?? target.items ?? candidate.grants ?? candidate.resets ?? candidate.items;
  const items = Array.isArray(rawList)
    ? rawList.slice(0, MAX_ITEMS).flatMap(entry => {
      const parsed = parseItem(entry);
      return parsed ? [parsed] : [];
    })
    : [];

  const eligibleRaw = target.eligible ?? target.is_eligible ?? target.isEligible ?? candidate.eligible;
  const ineligibleReason = sanitizeText(
    target.ineligibleReason ?? target.ineligible_reason ?? target.reason ?? candidate.ineligible_reason,
  );
  const explicitRemaining = nonNegativeInt(
    target.remainingCount ?? target.remaining_count ?? target.remaining ?? target.available ?? target.available_count
      ?? candidate.remainingCount ?? candidate.remaining_count ?? candidate.remaining,
  );
  const totalCount = nonNegativeInt(
    target.totalCount ?? target.total_count ?? target.total ?? candidate.totalCount ?? candidate.total_count ?? candidate.total,
  );
  // Claude Code's own `unusedLimitResetStatusCache` carries only `holdsUnusedReset`: one reset
  // held or none. It answers availability only when the payload names no explicit status.
  const cacheHolds = typeof eligibleRaw !== "boolean" && explicitRemaining === undefined
    && typeof target.holdsUnusedReset === "boolean" ? target.holdsUnusedReset : undefined;
  const eligible = typeof eligibleRaw === "boolean" ? eligibleRaw : cacheHolds;
  const usableItems = items.filter(item => item.status !== "used" && item.status !== "redeemed" && item.status !== "expired");
  const derivedRemaining = explicitRemaining
    ?? (cacheHolds === undefined ? undefined : cacheHolds ? 1 : 0)
    ?? (items.length > 0 ? usableItems.length : undefined);
  const validUntil = normalizeResetAt(
    target.validUntil ?? target.valid_until ?? target.expiresAt ?? target.expires_at
      ?? candidate.validUntil ?? candidate.valid_until ?? candidate.expiresAt ?? candidate.expires_at,
  );

  return normalizeProviderQuotaResetGrant({
    ...(eligible !== undefined ? { eligible } : {}),
    ...(ineligibleReason !== undefined ? { ineligibleReason } : {}),
    ...(derivedRemaining !== undefined ? { remainingCount: derivedRemaining } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    observedAt,
    ...(validUntil !== undefined ? { validUntil } : {}),
    ...(items.length > 0 ? { items } : {}),
    source,
  }) ?? null;
}

/**
 * Parse passive reset-grant status from Claude Code's relayed `/api/oauth/usage` payload
 * (`cedar_ember`) or local CLI cache (`unusedLimitResetStatusCache`). Zero outbound requests.
 */
export function parseAnthropicCedarEmberPayload(
  body: unknown,
  observedAt: number,
  source: "intercept" | "relay",
): ProviderQuotaResetGrant | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || !Number.isFinite(observedAt) || observedAt <= 0) {
    return null;
  }
  const root = body as Record<string, unknown>;
  const direct = root.cedar_ember ?? root.cedarEmber ?? root.unusedLimitResetStatusCache;
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    const inner = direct as Record<string, unknown>;
    const unwrapped = inner.cedar_ember && typeof inner.cedar_ember === "object" && !Array.isArray(inner.cedar_ember)
      ? inner.cedar_ember as Record<string, unknown>
      : inner;
    return parseRawGrantObject(unwrapped, observedAt, source);
  }
  if (
    "eligible" in root
    || "is_eligible" in root
    || "isEligible" in root
    || "ineligible_reason" in root
    || "ineligibleReason" in root
    || "remaining_count" in root
    || "remainingCount" in root
    || "grants" in root
  ) {
    return parseRawGrantObject(root, observedAt, source);
  }
  return null;
}

/** Parse updated reset-grant status when `/api/organizations/:id/reset_rate_limits` returns updated fields. */
export function parseAnthropicResetLimitResponse(
  body: unknown,
  observedAt: number,
): ProviderQuotaResetGrant | null {
  return parseAnthropicCedarEmberPayload(body, observedAt, "intercept");
}
