import type { Locale, TFn } from "./i18n/shared";
import { type AccountQuota, normalizeQuotaForPlan } from "./codex-quota-utils";
import { isAntigravityClaudeWindow, isAntigravityGeminiWindow } from "../../src/providers/antigravity-window-family";
import { cachedDateFormatter } from "./intl-formatters";

const RESET_TIME_OPTIONS: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
const RESET_DAY_OPTIONS: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };
const RESET_DAY_YEAR_OPTIONS: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

export type QuotaWindowKey = "fiveHour" | "weekly" | "monthly";
export type QuotaBarRow = {
  id: string;
  windowKey?: QuotaWindowKey;
  customLabel?: string;
  label: string;
  /** Presentation-only text; identity stays in customLabel. */
  displayLabel?: string;
  limitLabel: string;
  percent: number;
  resetAt?: number;
  /** Share of the weekly limit this model family may use, when upstream reports it. */
  weeklyAllowancePercent?: number;
  /** Upstream reports this limit as not the one in effect; it never gates routing. */
  notInEffect?: boolean;
};

/**
 * Window ordering is computed from RAW wire identities BEFORE localization
 * (ranking on translated labels breaks the moment a locale changes copy):
 * shorter windows first — 5h, weekly, cursor first-party, cursor API, monthly,
 * then subscription credits before other custom windows.
 */
function rawCustomWindowRank(rawLabel: string): number {
  if (rawLabel === "5h") return 0;
  if (rawLabel === "First-party models") return 2;
  if (rawLabel === "API usage") return 3;
  if (rawLabel === "Total subscription credits") return 4.5;
  return 5;
}

export const SUBSCRIPTION_CREDITS_LABEL = "Total subscription credits";

function canonicalCustomWindowLabel(rawLabel: string): string {
  return rawLabel.trim().toLowerCase() === SUBSCRIPTION_CREDITS_LABEL.toLowerCase()
    ? SUBSCRIPTION_CREDITS_LABEL
    : rawLabel;
}

/** Coverage metadata carries raw labels, while subscription rows use a canonical identity. */
export function isCustomQuotaWindowIncomplete(
  customLabel: string | undefined,
  incompleteLabels?: ReadonlySet<string>,
): boolean {
  if (customLabel === undefined || !incompleteLabels) return false;
  const canonical = canonicalCustomWindowLabel(customLabel);
  for (const label of incompleteLabels) {
    if (canonicalCustomWindowLabel(label) === canonical) return true;
  }
  return false;
}

function localizeCustomQuotaLabel(rawLabel: string, t: TFn): string {
  switch (rawLabel) {
    case "First-party models":
      return t("quota.cursorFirstParty");
    case "API usage":
      return t("quota.cursorApiUsage");
    case "Total subscription credits":
      return t("quota.totalSubscriptionCredits");
    default:
      return rawLabel;
  }
}

export function buildQuotaRows(quota: AccountQuota | null, plan: string | null | undefined, t: TFn): QuotaBarRow[] {
  const displayQuota = normalizeQuotaForPlan(quota, plan);
  if (!displayQuota) return [];
  // Intrinsic ranks for the standard slots; custom windows rank on their RAW labels.
  const ranked: Array<{ rank: number; row: Omit<QuotaBarRow, "id"> & { id?: string } }> = [];
  if (typeof displayQuota.fiveHourPercent === "number") {
    ranked.push({
      rank: 0,
      row: {
        windowKey: "fiveHour",
        label: t("codexAuth.fiveHour"),
        limitLabel: t("quota.fiveHourLimit"),
        percent: displayQuota.fiveHourPercent,
        resetAt: displayQuota.fiveHourResetAt,
      },
    });
  }
  if (typeof displayQuota.weeklyPercent === "number") {
    ranked.push({
      rank: 1,
      row: {
        windowKey: "weekly",
        label: t("codexAuth.weekly"),
        limitLabel: t("quota.weeklyLimit"),
        percent: displayQuota.weeklyPercent,
        resetAt: displayQuota.weeklyResetAt,
      },
    });
  }
  if (typeof displayQuota.monthlyPercent === "number") {
    ranked.push({
      rank: 4,
      row: {
        windowKey: "monthly",
        label: t("codexAuth.monthly"),
        limitLabel: t("quota.monthlyLimit"),
        percent: displayQuota.monthlyPercent,
        resetAt: displayQuota.monthlyResetAt,
      },
    });
  }
  for (const w of displayQuota.customWindows ?? []) {
    const customLabel = canonicalCustomWindowLabel(w.label);
    const localized = localizeCustomQuotaLabel(customLabel, t);
    ranked.push({
      rank: rawCustomWindowRank(customLabel),
      row: {
        id: JSON.stringify([w.modelId ?? null, w.label, w.resetAt ?? null]),
        customLabel,
        label: localized,
        ...(typeof w.displayLabel === "string" && w.displayLabel.trim() ? { displayLabel: w.displayLabel } : {}),
        limitLabel: localized,
        percent: w.percent,
        resetAt: w.resetAt,
        ...(w.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: w.weeklyAllowancePercent } : {}),
      },
    });
  }
  // Display-only limits (not in effect upstream) follow the routed rows they sit beside.
  for (const w of displayQuota.displayWindows ?? []) {
    ranked.push({
      rank: rawCustomWindowRank(w.label),
      row: {
        id: JSON.stringify(["display", w.label, w.resetAt ?? null]),
        customLabel: w.label,
        label: w.label,
        limitLabel: w.label,
        percent: w.percent,
        resetAt: w.resetAt,
        ...(w.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: w.weeklyAllowancePercent } : {}),
        notInEffect: true,
      },
    });
  }
  if (displayQuota.creditsUsd && typeof displayQuota.creditsUsd.percent === "number") {
    const hasSubscriptionCreditsCustom = displayQuota.customWindows?.some(
      w => w.modelId === undefined && canonicalCustomWindowLabel(w.label) === SUBSCRIPTION_CREDITS_LABEL,
    );
    if (!hasSubscriptionCreditsCustom) {
      const localized = localizeCustomQuotaLabel(SUBSCRIPTION_CREDITS_LABEL, t);
      ranked.push({
        rank: rawCustomWindowRank(SUBSCRIPTION_CREDITS_LABEL),
        row: {
          customLabel: SUBSCRIPTION_CREDITS_LABEL,
          label: localized,
          limitLabel: localized,
          percent: displayQuota.creditsUsd.percent,
          resetAt: displayQuota.creditsUsd.expiresAt,
        },
      });
    }
  }
  const identities = new Map<string, number>();
  return ranked.sort((a, b) => a.rank - b.rank).map(({ row }) => {
    const identity = row.id ?? row.windowKey ?? row.customLabel!;
    const ordinal = identities.get(identity) ?? 0;
    identities.set(identity, ordinal + 1);
    return { ...row, id: JSON.stringify([identity, ordinal]) };
  });
}

/** Max utilisation across known windows (for sorting providers by urgency). */
export function maxQuotaUtilisation(quota: AccountQuota | null, options?: { provider?: string }): number {
  if (!quota) return -1;
  const antigravity = options?.provider === "google-antigravity";
  const vals = [quota.fiveHourPercent, quota.weeklyPercent, quota.monthlyPercent]
    .filter((n): n is number => typeof n === "number");
  for (const w of quota.customWindows ?? []) {
    if (antigravity) {
      if (isAntigravityClaudeWindow(w)) continue;
      if (w.modelId !== undefined && !isAntigravityGeminiWindow(w)) continue;
    } else if (w.modelId !== undefined) {
      continue;
    }
    if (typeof w.percent === "number") vals.push(w.percent);
  }
  const hasSubscriptionCreditsCustom = quota.customWindows?.some(
    w => w.modelId === undefined && canonicalCustomWindowLabel(w.label) === SUBSCRIPTION_CREDITS_LABEL,
  );
  if (!hasSubscriptionCreditsCustom && typeof quota.creditsUsd?.percent === "number") {
    vals.push(quota.creditsUsd.percent);
  }
  return vals.length ? Math.max(...vals) : -1;
}

function bcp47(locale: Locale): string {
  switch (locale) {
    case "en":
      return "en-GB";
    case "de":
      return "de-DE";
    case "fr":
      return "fr-FR";
    case "ko":
      return "ko-KR";
    case "zh":
      return "zh-CN";
    case "zh-TW":
      return "zh-TW";
    case "ru":
      return "ru-RU";
    case "ja":
      return "ja-JP";
    case "tr":
      return "tr-TR";
    case "vi":
      return "vi-VN";
    case "pt":
      return "pt-BR";
    default: {
      const _exhaustive: never = locale;
      return _exhaustive;
    }
  }
}

/** Display-only exhaustion cutoff (adopted with rationale: rounding shows 100%). */
export function isQuotaExhausted(percent: number): boolean {
  return percent >= 99.5;
}

export function isQuotaWarn(percent: number, threshold: number): boolean {
  return threshold > 0 && percent >= threshold;
}

export function quotaBarTone(percent: number, threshold: number): "bar-green" | "bar-warn" {
  return isQuotaWarn(percent, threshold) || isQuotaExhausted(percent) ? "bar-warn" : "bar-green";
}

/** Tiny usage still shows a visible bar (min ~4%) so 0–2% isn't invisible; 0 stays 0. */
export function barWidth(percent: number): number {
  const clamped = Math.max(0, Math.min(100, percent));
  if (clamped <= 0) return 0;
  return Math.max(4, Math.round(clamped));
}

/**
 * How long ago an observation was taken, bucketed.
 *
 * Coarse on purpose: a passively observed quota is only as precise as the moment it was
 * seen, and a to-the-second age would imply a freshness the number does not have.
 * Negative elapsed (clock skew between the proxy that wrote it and this browser) reads as
 * just-now rather than as a negative age.
 */
export function formatObservedAge(observedAt: number, t: TFn, now = Date.now()): string | null {
  const elapsed = now - observedAt;
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return null;
  // Units go through t(): the suffix is copy, and "m"/"h"/"d" do not survive translation.
  if (elapsed < 60 * 60_000) return t("quota.ageMinutes").replace("{n}", String(Math.floor(elapsed / 60_000)));
  if (elapsed < 24 * 60 * 60_000) return t("quota.ageHours").replace("{n}", String(Math.floor(elapsed / (60 * 60_000))));
  return t("quota.ageDays").replace("{n}", String(Math.floor(elapsed / (24 * 60 * 60_000))));
}

/** Normalize seconds-or-milliseconds epochs and reject values outside JavaScript Date's range. */
function resetDate(resetAt: number | undefined): { date: Date; ms: number } | null {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return null;
  const ms = resetAt < 10_000_000_000 ? resetAt * 1000 : resetAt;
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;
  return { date, ms };
}

export function formatResetAt(resetAt: number | undefined, t: TFn, locale: Locale): { day: string; time: string } {
  const normalized = resetDate(resetAt);
  if (!normalized) return { day: "", time: "" };
  const { date } = normalized;
  const now = new Date();
  const tag = bcp47(locale);
  const time = cachedDateFormatter(tag, RESET_TIME_OPTIONS).format(date);
  const isToday = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (isToday) return { day: t("codexAuth.today"), time };
  const day = cachedDateFormatter(tag, RESET_DAY_OPTIONS).format(date);
  return { day, time };
}

/** Future-facing reset copy: today/tomorrow when close; include year when not this year. */
export function formatResetFuture(
  resetAt: number | undefined,
  t: TFn,
  locale: Locale = "en",
  now = Date.now(),
): string {
  const normalized = resetDate(resetAt);
  if (!normalized) return "";
  const { date, ms } = normalized;
  const tag = bcp47(locale);
  const time = cachedDateFormatter(tag, RESET_TIME_OPTIONS).format(date);
  const nowDate = new Date(now);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);

  if (dayDiff === 1) {
    return t("quota.resetsTomorrow", { time });
  }

  const includeYear = date.getFullYear() !== nowDate.getFullYear();
  const dateStr = cachedDateFormatter(tag, includeYear ? RESET_DAY_YEAR_OPTIONS : RESET_DAY_OPTIONS).format(date);

  if (ms <= now) {
    return t("quota.resetsAt", { date: dateStr, time, when: `${dateStr}, ${time}` });
  }

  const minutes = Math.round((ms - now) / 60_000);
  if (minutes < 60) return t("quota.resetsRelativeMinutes", { n: Math.max(1, minutes) });
  const hours = Math.round(minutes / 60);
  if (hours < 12 && dayDiff === 0) return t("quota.resetsRelativeHours", { n: Math.max(1, hours) });
  if (dayDiff === 0) return t("quota.resetsToday", { time });

  return t("quota.resetsAt", { date: dateStr, time, when: `${dateStr}, ${time}` });
}
