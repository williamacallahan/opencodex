/** Where a check for unused Claude resets stands and what the last one found, above a list too long to scan for it. */
import type { HarnessPhase, HarnessReset } from "../../hooks/useHarnessJob";
import { useI18n } from "../../i18n/shared";
import { formatQuotaDateTime } from "../../intl-formatters";
import { oauthAccountDisplayLabel } from "../../provider-workspace/auth";
import type { OAuthAccountRow } from "./types";

/** Longer lists read as a count: each account says why on its own row. */
const MAX_NAMES = 4;
const PHASE_TEXT = {
  idle: null,
  working: "anthropicReset.checking",
  offline: "anthropicReset.checkOffline",
  failed: "anthropicReset.checkFailed",
} as const satisfies Record<HarnessPhase, string | null>;

export function ResetCheckSummary({ accounts, resets, phase }: {
  accounts: OAuthAccountRow[];
  resets: Record<string, HarnessReset>;
  phase: HarnessPhase;
}) {
  const { t, locale } = useI18n();
  const checked = accounts.filter(account => resets[account.id]);
  const withStatus = (status: HarnessReset["status"]) => checked.filter(account => resets[account.id]!.status === status);
  const names = (list: OAuthAccountRow[]) => list.map(account => oauthAccountDisplayLabel(accounts, account, t)).join(", ");
  const holders = withStatus("available");
  const text = PHASE_TEXT[phase];
  const unread = [
    { key: "anthropicReset.needSignIn", list: withStatus("sign_in_needed") },
    { key: "anthropicReset.noAnswer", list: withStatus("unknown") },
  ] as const;
  return (
    <div className="pwi-auth-reset-summary" role="status">
      {text && <span className={phase === "failed" ? "pws-status-warn" : "muted"}>{t(text)}</span>}
      {holders.length > 0
        ? <strong>{t("anthropicReset.found", { accounts: names(holders) })}</strong>
        : withStatus("none").length > 0 && <span>{t("anthropicReset.noneFound")}</span>}
      {unread.map(({ key, list }) => list.length > 0 && (
        <span key={key} className="muted">{t(key, { accounts: list.length > MAX_NAMES ? String(list.length) : names(list) })}</span>
      ))}
      {checked.length > 0 && phase !== "working" && (
        <span className="muted">
          {t("anthropicReset.checkedAt", { time: formatQuotaDateTime(Math.min(...checked.map(account => resets[account.id]!.checkedAt)), locale) })}
        </span>
      )}
    </div>
  );
}
