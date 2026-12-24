import { formatAccountPauseTooltip } from "../../account-pause-display";
import { IconTrash } from "../../icons";
import { useI18n, useT } from "../../i18n/shared";
import { kiroSkipReasonKey } from "../../kiro-device-login-helpers";
import { displayAccountId } from "../../lib/privacy";
import {
  formatOAuthHealthLabel,
  formatOAuthHealthSummary,
  oauthHealthBadgeClass,
  oauthHealthIsCooldown,
} from "../../oauth-health-display";
import { oauthAccountDisplayLabel } from "../../provider-workspace/auth";
import { formatRelativeTime, relativeTimeLabelsFromT } from "../../provider-workspace/usage";
import { anthropicSubscriptionLabel } from "../../../../src/providers/anthropic-subscription";
import AccountAutoSwitchControl from "../AccountAutoSwitchControl";
import ProviderAccountQuota from "./ProviderAccountQuota";
import { AnthropicResetGrantBadge } from "./AnthropicResetGrantBadge";
import type { GrokCouponEntry } from "../../hooks/useGrokResetCoupons";
import type { HarnessReset } from "../../hooks/useHarnessJob";
import { GrokCouponBadge } from "./GrokResetCoupons";
import { accountShowsReauth } from "./account-reauth";
import type { OAuthAccountRow, ProviderAuthHandlers } from "./types";

const RESET_STATUS_LINE = {
  available: "anthropicReset.badge",
  none: "anthropicReset.none",
  sign_in_needed: "anthropicReset.signInNeeded",
  unknown: "anthropicReset.unknown",
} as const satisfies Record<HarnessReset["status"], string>;

/** One OAuth account in the provider's account list: switch, pause, re-authenticate, alias, remove, quota. */
export default function ProviderOAuthAccountRow({
  account, accounts, providerName, isAnthropicPool, busy, switchingAccountId, pausingAccountId, handlers,
  grokCouponsEnabled, grokEntry, onOpenGrokCoupons, onOpenAnthropicReset, resetStatus,
}: {
  account: OAuthAccountRow;
  /** The whole roster: display labels disambiguate against sibling accounts. */
  accounts: OAuthAccountRow[];
  providerName: string;
  isAnthropicPool: boolean;
  busy: boolean;
  switchingAccountId: string | null;
  pausingAccountId: string | null;
  handlers: ProviderAuthHandlers;
  grokCouponsEnabled: boolean;
  grokEntry: GrokCouponEntry | undefined;
  onOpenGrokCoupons: (account: OAuthAccountRow) => void;
  onOpenAnthropicReset: (accountId: string) => void;
  /** What the last reset check found; absent when this account was never checked. */
  resetStatus?: HarnessReset["status"];
}) {
  const t = useT();
  const { locale } = useI18n();
    const label = oauthAccountDisplayLabel(accounts, account, t);
    const planLabel = isAnthropicPool ? anthropicSubscriptionLabel(account.plan) : providerName === "google-antigravity" ? account.plan : undefined;
    const switching = switchingAccountId === account.id;
    const pausing = pausingAccountId === account.id;
    const healthStatus = account.health?.status;
    const showReauth = accountShowsReauth(account);
    const inCooldown = oauthHealthIsCooldown(healthStatus);
    const maskedId = displayAccountId(account.id);
    const healthLabel = formatOAuthHealthLabel(t, account.health);
    const healthSummary = isAnthropicPool ? null : formatOAuthHealthSummary(t, providerName, account.id, account.health);
    // The grant badge already says "1" or "0", so the line is only for an answer it does not carry.
    const badgeSaysIt = Boolean(account.quota?.resetGrant) && (resetStatus === "available" || resetStatus === "none");
    const resetLine = !resetStatus || badgeSaysIt ? null : RESET_STATUS_LINE[resetStatus];

  return (
    <li className={`pwi-auth-acct${account.active ? " pwi-auth-acct--active" : ""}`}>
      <div className={`pwi-auth-row${account.active ? " pwi-auth-row--active" : ""}`}>
      <button type="button" className="pwi-auth-row-main"
        onClick={() => { if (!account.active && !account.paused && !showReauth && !inCooldown && !switchingAccountId && !pausingAccountId) void handlers.onSwitchAccount(providerName, account); }}
        aria-current={account.active ? "true" : undefined}
        aria-label={`${label}${planLabel ? ` — ${planLabel}` : ""}${account.active ? ` — ${t("pws.accountCurrent")}` : ""}${account.agyServing?.active ? ` — ${t("pws.agyServingNow")}` : ""}`}
        disabled={Boolean(account.paused || showReauth || inCooldown || switchingAccountId || pausingAccountId)}>
        <span className={`pwi-auth-dot ${showReauth ? "pwi-auth-dot--warn" : account.active && !account.paused ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`} aria-hidden="true" />
        <span className="pwi-auth-row-copy">
          <span className="pwi-auth-row-heading"><span className="pwi-auth-row-label">{label}</span>{planLabel && <span className="badge badge-green">{planLabel}</span>}</span>
          {!isAnthropicPool && <span className="pwi-auth-row-secondary">{`${t("prov.accountId")}: ${maskedId}`}</span>}
          {healthSummary && (
            <span className="pwi-auth-row-secondary faint">{healthSummary}</span>
          )}
          {inCooldown && (
            <span className="pwi-auth-row-secondary faint">{t("pws.healthCooldownHint")}</span>
          )}
          {account.paused && (
            <span className="pwi-auth-row-secondary faint">{t("pws.accountPausedHint")}</span>
          )}
          {account.agyServing !== undefined && (
            <span className="pwi-auth-row-secondary faint">{account.agyServing
              ? `${t("pws.agyLastRequest")}: ${formatRelativeTime(account.agyServing.lastAt, relativeTimeLabelsFromT(t))}`
              : t("pws.agyNoRequest")}</span>
          )}
        </span>
        {account.agyServing?.active && <span className="badge badge-green">{t("pws.agyServingNow")}</span>}
        {healthLabel && (
          <span className={oauthHealthBadgeClass(healthStatus)}>{healthLabel}</span>
        )}
        {showReauth && !healthLabel && <span className="badge badge-amber">{t("pws.reauth")}</span>}
        {kiroSkipReasonKey(account, providerName) && <span className="badge badge-amber">{t(kiroSkipReasonKey(account, providerName)!)}</span>}
        {account.paused && <span className="badge badge-muted" title={account.pauseDetails ? formatAccountPauseTooltip(t, locale, account.pauseDetails) : undefined}>{t("codexAuth.paused")}</span>}
        {account.active && !account.paused && <span className="badge badge-primary">{t("prov.accountActive")}</span>}
        {switching && <span className="badge badge-muted">{t("pws.accountSwitching")}</span>}
      </button>
      {typeof account.paused === "boolean" && handlers.onPauseAccount && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-label={`${t(account.paused ? "codexAuth.resume" : "codexAuth.pause")} — ${label}`}
          title={account.paused ? t("pws.accountPausedHint") : undefined}
          aria-busy={pausing}
          disabled={busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)}
          onClick={() => void handlers.onPauseAccount(providerName, account, !account.paused)}
        >
          {t(account.paused ? "codexAuth.resume" : "codexAuth.pause")}
        </button>
      )}
      {showReauth && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)}
          onClick={() => void handlers.onReauth(providerName, account.id)}
        >
          {t("pws.reauthenticate")}
        </button>
      )}
      {grokCouponsEnabled && !showReauth && (
        <GrokCouponBadge
          entry={grokEntry}
          t={t}
          onClick={() => onOpenGrokCoupons(account)}
        />
      )}
      {isAnthropicPool && account.quota?.resetGrant && (
        <AnthropicResetGrantBadge
          grant={account.quota.resetGrant}
          t={t}
          onClick={() => onOpenAnthropicReset(account.id)}
        />
      )}
      <button type="button" className="btn btn-ghost btn-sm"
        onClick={() => void handlers.onEditAlias(providerName, "oauth", account.id, account.alias)}>
        {t("prov.editAlias")}
      </button>
      <button type="button" className="btn btn-ghost btn-sm pwi-auth-row-remove"
        aria-label={`${t("common.remove")} — ${label}`}
        title={`${t("common.remove")} — ${label}`}
        disabled={Boolean(switchingAccountId) || Boolean(pausingAccountId)}
        onClick={() => void handlers.onRemoveAccount(providerName, account)}>
        <IconTrash style={{ width: 13, height: 13 }} aria-hidden="true" />
      </button>
      </div>
      <div className="pwi-auth-acct-quota">
        {resetLine && <p className="pwi-auth-row-secondary pwi-auth-reset-line faint">{t(resetLine, { count: "1" })}</p>}
        {isAnthropicPool && account.autoSwitchThresholdOverride !== undefined
          && account.autoSwitchThreshold !== undefined && handlers.onAccountThreshold && (
          <AccountAutoSwitchControl
            accountLabel={label} inputId={`anthropic-threshold-${account.id}`}
            globalThreshold={account.autoSwitchThreshold} override={account.autoSwitchThresholdOverride}
            hintText={t("pws.anthropicAccountThresholdHint")}
            disabled={busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)}
            onChange={threshold => handlers.onAccountThreshold!(providerName, account, threshold)}
          />
        )}
        <ProviderAccountQuota quotaMode={account.quotaMode} quota={account.quota}
          quotaUnavailable={account.quotaUnavailable} quotaPending={account.quotaPending} quotaFailure={account.quotaFailure}
          quotaReadAt={account.quotaReadAt} />
      </div>
    </li>

  );
}
