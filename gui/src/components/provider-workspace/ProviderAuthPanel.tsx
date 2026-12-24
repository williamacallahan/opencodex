import { anthropicInstanceRowShapeMatches, isAnthropicInstanceId } from "../../../../src/providers/anthropic-instance-id";
/**
 * ProviderAuthPanel — OAuth accounts, API-key pool, and forward-auth
 * embedding for the workspace Settings tab (WP091). Consumes WP040+WP060
 * handlers via props-down; no internal auth machinery.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import { IconLock, IconRefresh, IconTicket } from "../../icons";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { oauthAccountDisplayLabel, providerAuthSurface } from "../../provider-workspace/auth";
import CodexAccountPool from "../CodexAccountPool";
import AnthropicAccountPoolSettings from "./AnthropicAccountPoolSettings";
import { OpenBrowserPrefToggle } from "../open-browser-pref-toggle";
import { AnthropicResetGrantModal } from "./AnthropicResetGrantBadge";
import { GrokResetCouponModal } from "./GrokResetCoupons";
import CockpitImportControl from "./CockpitImportControl";
import ProviderApiKeyList from "./ProviderApiKeyList";
import ProviderLoginWait from "./ProviderLoginWait";
import ProviderOAuthAccountRow from "./ProviderOAuthAccountRow";
import { ResetCheckSummary } from "./ResetCheckSummary";
import { accountShowsReauth } from "./account-reauth";
import type { CodexAccountPoolController } from "../../hooks/useCodexAccountPool";
import { useGrokResetCoupons } from "../../hooks/useGrokResetCoupons";
import { useHarnessJob } from "../../hooks/useHarnessJob";
import { Switch } from "../../ui";
import type { ApiTargetCapture } from "../../api";
import KiroDeviceLoginDialog from "../KiroDeviceLoginDialog";
import type {
  AccountLoadState,
  OAuthAccountRow,
  ApiKeyRow,
  LoginHint,
  ProviderAuthHandlers,
  ProviderUpdateCallback,
} from "./types";

const EMPTY_OAUTH_ACCOUNTS: OAuthAccountRow[] = [];
const EMPTY_API_KEYS: ApiKeyRow[] = [];

function XaiChatOptInControl({
  initialState,
  onUpdateProvider,
}: {
  initialState: NonNullable<WorkspaceItem["xaiResponsesOptInState"]>;
  onUpdateProvider?: ProviderUpdateCallback;
}) {
  const t = useT();
  const [state, setState] = useState(initialState);
  const [seenInitialState, setSeenInitialState] = useState(initialState);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (initialState !== seenInitialState) {
    setSeenInitialState(initialState);
    setState(initialState);
  }
  const mixed = state === "mixed";

  const toggle = async () => {
    if (!onUpdateProvider || saving) return;
    const next = state === false;
    setSaving(true);
    setError("");
    try {
      const result = await onUpdateProvider("xai", { xaiResponsesOptIn: next });
      if (!result.ok) {
        setError(result.error ?? t("prov.updateFail"));
        return;
      }
      setState(result.xaiResponsesOptInState ?? next);
    } catch {
      setError(t("prov.networkError"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pwi-auth-optin-row">
      <div className="pwi-auth-optin-copy">
        <span className="pwi-auth-optin-label">{t("pws.xaiChatOptIn")}</span>
        <span className="pwi-auth-row-secondary">
          {t("pws.xaiChatOptInDesc")}
          {mixed && <span className="pwi-auth-optin-mixed"> {t("pws.xaiChatOptInMixed")}</span>}
        </span>
        {error && <span className="pwi-auth-optin-error" role="alert">{error}</span>}
      </div>
      <Switch
        on={state === false}
        mixed={mixed}
        onClick={() => { void toggle(); }}
        disabled={!onUpdateProvider || saving}
        label={t("pws.xaiChatOptIn")}
      />
    </div>
  );
}

export default function ProviderAuthPanel({
  item, apiBase, targetKey, oauth, accounts = EMPTY_OAUTH_ACCOUNTS, keys = EMPTY_API_KEYS, accountLoadState = "ready",
  switchingAccountId = null, pausingAccountId = null, busy = false, loginHint, loginCapture, authHandlers,
  codexController, onUpdateProvider,
}: {
  item: WorkspaceItem;
  apiBase: string;
  /** Logical dashboard target; the panel's rows and actions belong to it. */
  targetKey?: string;
  oauth?: { loggedIn: boolean; email?: string; error?: string };
  accounts?: OAuthAccountRow[];
  keys?: ApiKeyRow[];
  accountLoadState?: AccountLoadState;
  switchingAccountId?: string | null;
  pausingAccountId?: string | null;
  busy?: boolean;
  loginHint?: LoginHint | null;
  loginCapture?: ApiTargetCapture;
  authHandlers?: ProviderAuthHandlers;
  onUpdateProvider?: ProviderUpdateCallback;
  /** Shared Codex account state owned by Providers (WP3). */
  codexController?: CodexAccountPoolController;
}) {
  const t = useT();
  const [kiroChooser, setKiroChooser] = useState<{ addAccount: boolean } | null>(null);
  const kiroLoginTriggerRef = useRef<HTMLButtonElement>(null);
  const kiroAddTriggerRef = useRef<HTMLButtonElement>(null);
  const openLogin = (addAccount: boolean) => {
    if (item.name === "kiro") setKiroChooser({ addAccount });
    else void authHandlers?.onLogin(item.name, addAccount);
  };
  const connectionIdentity = JSON.stringify([apiBase, item.name, accounts.find(account => account.active)?.id, keys.find(key => key.active)?.id]);
  const [quotaRefreshState, setQuotaRefreshState] = useState<{
    identity: string; refreshing: boolean; result: { ok: boolean; text: string } | null;
  }>({ identity: connectionIdentity, refreshing: false, result: null });
  const refreshingQuota = quotaRefreshState.identity === connectionIdentity && quotaRefreshState.refreshing;
  const quotaRefreshResult = quotaRefreshState.identity === connectionIdentity ? quotaRefreshState.result : null;
  const quotaRefreshGeneration = useRef(0);
  useEffect(() => {
    quotaRefreshGeneration.current += 1;
    return () => { quotaRefreshGeneration.current += 1; };
  }, [connectionIdentity]);

  const onRefreshQuota = authHandlers?.onRefreshQuota;
  const surface = providerAuthSurface({ ...item, hasApiKey: item.hasApiKey || keys.length > 0 });
  const isOauth = surface === "oauth-accounts";
  const isKeyAuth = surface === "api-keys";
  // Grok reset coupons live behind a billing RPC rather than the quota payload,
  // so the xAI rows read them once per roster instead of riding the quota probe.
  // The gate names the OAuth surface here rather than relying on the roster
  // loader three files away to leave `accounts` empty for key-auth xAI.
  const grokCouponsEnabled = isOauth && item.name === "xai" && accounts.length > 0;
  const grokAccountIds = useMemo(
    () => (grokCouponsEnabled
      ? accounts.flatMap(account => (accountShowsReauth(account) ? [] : [account.id]))
      : []),
    [grokCouponsEnabled, accounts],
  );
  const grokCoupons = useGrokResetCoupons({ apiBase, accountIds: grokAccountIds, enabled: grokCouponsEnabled });
  const [couponAccount, setCouponAccount] = useState<OAuthAccountRow | null>(null);
  const [anthropicResetAccountId, setAnthropicResetAccountId] = useState<string | null>(null);
  const anthropicResetTarget = anthropicResetAccountId ? accounts.find(account => account.id === anthropicResetAccountId) : undefined;
  // A poll that drops the open grant unmounts its modal; forget the selection so the modal does not
  // pop back open when a later poll restores a grant.
  if (anthropicResetAccountId !== null && !anthropicResetTarget?.quota?.resetGrant) setAnthropicResetAccountId(null);
  const isAnthropicPool = isAnthropicInstanceId(item.name) && anthropicInstanceRowShapeMatches(item.name, item);
  // Claude Code itself looks for resets, on the runner; a finished check can add the grant badge,
  // which arrives with the account list.
  const resetCheck = useHarnessJob({
    apiBase,
    kind: "check-resets",
    readOnOpen: isAnthropicPool,
    onEnded: job => { if (job?.state === "done") void authHandlers?.onRetryAccounts?.(item.name); },
  });
  const refreshQuota = async () => {
    if (!onRefreshQuota || refreshingQuota) return;
    const generation = ++quotaRefreshGeneration.current;
    // Cleared on click so a previous "refreshed" cannot sit under a later failure.
    setQuotaRefreshState({ identity: connectionIdentity, refreshing: true, result: null });
    try {
      const ok = await onRefreshQuota(item.name);
      if (quotaRefreshGeneration.current === generation) setQuotaRefreshState({ identity: connectionIdentity, refreshing: false,
        result: { ok, text: t(ok ? "pws.quotaCheckCompleted" : "codexAuth.quotaRefreshFailed") } });
    } catch {
      if (quotaRefreshGeneration.current === generation) setQuotaRefreshState({ identity: connectionIdentity, refreshing: false,
        result: { ok: false, text: t("codexAuth.quotaRefreshFailed") } });
    }
  };

  if (surface === "codex-accounts") {
    return (
      <section className="pwi-section pwi-auth-section" aria-label={t("pws.availableAccounts")}>
        <h3 className="pwi-section-title">{t("pws.availableAccounts")}</h3>
        <div className="pwi-auth-body">
          <CodexAccountPool
            apiBase={apiBase}
            targetKey={targetKey}
            embedded
            controller={codexController}
          />
        </div>
      </section>
    );
  }

  if (!surface || !authHandlers) return null;

  const hintForThis = loginHint?.provider === item.name ? loginHint : null;
  const loggedIn = (accountLoadState === "ready" && accounts.length > 0) || oauth?.loggedIn === true;
  const canLogout = loggedIn || (accountLoadState === "error" && oauth?.loggedIn !== false);
  const activeReauthAccount = accounts.find(a => a.active && a.needsReauth);
  const activeNeedsReauth = Boolean(activeReauthAccount);
  const quotaRows = isOauth ? accounts : keys;
  const canRefreshQuota = Boolean(onRefreshQuota)
    && !(quotaRows.length > 0 && quotaRows.every(row => row.quotaMode === "unsupported"));

  return (
    <section className="pwi-section pwi-auth-section" aria-label={isOauth ? t("pws.availableAccounts") : t("pws.apiKeys")}>
      {/*
        The refresh control is in the section HEAD, not only at the foot of the list.
        Every account renders a stack of 5-hour/weekly/Fable bars, so with two accounts
        the footer copy sits well below the fold: an operator looking straight at stale
        bars had to scroll past all of them to find the button that re-reads them. The
        header keeps it beside the numbers it refreshes; the footer copy stays where it
        is, next to "Add account", because that is the account-management cluster.
      */}
      <div className="pwi-auth-head">
        <h3 className="pwi-section-title">{isOauth ? t("pws.availableAccounts") : t("pws.apiKeys")}</h3>
        {((isOauth && loggedIn) || isKeyAuth) && (canRefreshQuota || isAnthropicPool) && (
          <div className="pwi-auth-head-actions">
            {quotaRefreshResult && (
              <span role="status" className={quotaRefreshResult.ok ? "pws-status-ok" : "pws-status-warn"}>
                {quotaRefreshResult.text}
              </span>
            )}
            {canRefreshQuota && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={refreshingQuota || busy || Boolean(switchingAccountId)}
                onClick={() => { void refreshQuota(); }}
              >
                <IconRefresh width={14} height={14} aria-hidden="true" />
                {" "}
                {refreshingQuota ? t("codexAuth.refreshingQuota") : t("codexAuth.refreshQuota")}
              </button>
            )}
            {isAnthropicPool && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={resetCheck.phase === "working"}
                onClick={() => { void resetCheck.start(); }}
              >
                <IconTicket width={14} height={14} aria-hidden="true" />
                {" "}
                {t("anthropicReset.check")}
              </button>
            )}
          </div>
        )}
      </div>
      <div className="pwi-auth-body">
        {isAnthropicPool && <ResetCheckSummary accounts={accounts} resets={resetCheck.resets} phase={resetCheck.phase} />}
        {item.nativeHarness === "agy" && <p className="muted">{t("pws.agyAccountPolicy")}</p>}
        {item.name === "xai" && (
          <XaiChatOptInControl
            initialState={item.xaiResponsesOptInState ?? true}
            onUpdateProvider={onUpdateProvider}
          />
        )}
        {isOauth && (
          <>
            {isAnthropicPool && (
              <AnthropicAccountPoolSettings
                key={`${apiBase}:${item.name}`}
                apiBase={apiBase}
                targetKey={targetKey}
                provider={isAnthropicInstanceId(item.name) ? item.name : "anthropic"}
                accountCount={accounts.length}
                onThresholdChange={threshold => { void authHandlers?.onAccountPoolThreshold?.(item.name, threshold); }}
              />
            )}
            {item.name === "google-antigravity" && (
              <CockpitImportControl apiBase={apiBase} targetKey={targetKey} providerName={item.name} onRetryAccounts={authHandlers.onRetryAccounts} />
            )}
            <div className="pwi-auth-status-row">
              <span className={`pwi-auth-dot ${activeNeedsReauth ? "pwi-auth-dot--warn" : loggedIn ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`} aria-hidden="true" />
              <span className="pwi-auth-status-text">
                {loggedIn
                  ? t("pws.loggedInTitle")
                  : (oauth?.error || (oauth?.loggedIn === false ? t("pws.notLoggedInTitle") : t("startup.unverified")))}
              </span>
              <span className="pwi-auth-actions">
                {activeReauthAccount && (
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void authHandlers.onReauth(item.name, activeReauthAccount.id)}>
                    {t("pws.reauthenticate")}
                  </button>
                )}
                {canLogout ? (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void authHandlers.onLogout(item.name)}>{t("prov.logout")}</button>
                ) : (
                  <button ref={item.name === "kiro" ? kiroLoginTriggerRef : undefined} type="button" className="btn btn-primary btn-sm" disabled={busy || (item.name === "kiro" && Boolean(kiroChooser))} onClick={() => openLogin(false)}>
                    {busy ? <span className="pwi-spin-inline" aria-hidden="true" /> : <IconLock style={{ width: 13, height: 13 }} aria-hidden="true" />}
                    {busy ? t("prov.waitingBrowser") : t("prov.login")}
                  </button>
                )}
              </span>
            </div>
            {!busy && <OpenBrowserPrefToggle />}
            {busy && hintForThis && (
              <ProviderLoginWait apiBase={apiBase} providerName={item.name} hint={hintForThis} loginCapture={loginCapture}
                onCancelLogin={authHandlers.onCancelLogin} />
            )}
            {authHandlers.pendingAffinityResets?.[item.name] && (
              <div className="pwi-auth-state pwi-auth-state--error" role="alert">
                <span>{t("prov.affinityResetPending")}</span>
                {authHandlers.onRetryAffinityReset && <button type="button" className="btn btn-ghost btn-sm"
                  disabled={Boolean(switchingAccountId || pausingAccountId)}
                  onClick={() => void authHandlers.onRetryAffinityReset?.(item.name)}>{t("common.retry")}</button>}
              </div>
            )}
            {accountLoadState === "loading" && accounts.length === 0 && (
              <div className="pwi-auth-state" role="status">
                <span className="pwi-spin-inline" aria-hidden="true" />
                {t("pws.accountsLoading")}
              </div>
            )}
            {accountLoadState === "error" && (
              <div className="pwi-auth-state pwi-auth-state--error" role="alert">
                <span>{t("pws.accountsLoadFailed")}</span>
                {authHandlers.onRetryAccounts && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void authHandlers.onRetryAccounts?.(item.name)}>
                    {t("pws.retryAccounts")}
                  </button>
                )}
              </div>
            )}
            {accounts.length > 0 && (
              <ul className="pwi-auth-list">
                {accounts.map(account => (
                  <ProviderOAuthAccountRow
                    key={account.id}
                    account={account}
                    accounts={accounts}
                    providerName={item.name}
                    isAnthropicPool={isAnthropicPool}
                    busy={busy}
                    switchingAccountId={switchingAccountId}
                    pausingAccountId={pausingAccountId}
                    handlers={authHandlers}
                    grokCouponsEnabled={grokCouponsEnabled}
                    grokEntry={grokCoupons.entries[account.id]}
                    onOpenGrokCoupons={setCouponAccount}
                    onOpenAnthropicReset={setAnthropicResetAccountId}
                    resetStatus={isAnthropicPool ? resetCheck.resets[account.id]?.status : undefined}
                  />
                ))}
              </ul>
            )}
            {couponAccount && (
              <GrokResetCouponModal
                accountId={couponAccount.id}
                accountLabel={oauthAccountDisplayLabel(accounts, couponAccount, t)}
                entry={grokCoupons.entries[couponAccount.id]}
                controller={grokCoupons}
                onClose={() => setCouponAccount(null)}
              />
            )}
            {anthropicResetTarget?.quota?.resetGrant && (
              <AnthropicResetGrantModal
                accountLabel={oauthAccountDisplayLabel(accounts, anthropicResetTarget, t)}
                grant={anthropicResetTarget.quota.resetGrant}
                onClose={() => setAnthropicResetAccountId(null)}
              />
            )}
            {accountLoadState === "ready" && loggedIn && accounts.length === 0 && (
              <div className="pwi-auth-state pwi-auth-state--empty">{t("pws.noAccounts")}</div>
            )}
            {loggedIn && (
              <div className="pwi-auth-actions">
                <button ref={item.name === "kiro" ? kiroAddTriggerRef : undefined} type="button" className="btn btn-ghost btn-sm"
                  onClick={() => openLogin(true)} disabled={busy || Boolean(switchingAccountId) || (item.name === "kiro" && Boolean(kiroChooser))}>
                  {t("pws.addAccount")}
                </button>
                {canRefreshQuota && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={refreshingQuota || busy || Boolean(switchingAccountId)}
                    onClick={() => { void refreshQuota(); }}
                  >
                    <IconRefresh width={14} height={14} aria-hidden="true" />
                    {" "}
                    {refreshingQuota ? t("codexAuth.refreshingQuota") : t("codexAuth.refreshQuota")}
                  </button>
                )}
                {/*
                  The result line lives in the section head only. Rendering it in both
                  places would announce one refresh twice to a screen reader, since both
                  spans carry role="status".
                */}
              </div>
            )}
          </>
        )}
        {item.name === "kiro" && kiroChooser && (
          <KiroDeviceLoginDialog apiBase={apiBase} targetKey={targetKey} triggerRef={kiroChooser.addAccount ? kiroAddTriggerRef : kiroLoginTriggerRef}
            addAccount={kiroChooser.addAccount} busy={busy} onClose={() => setKiroChooser(null)}
            onCli={addAccount => { void authHandlers.onLogin(item.name, addAccount); }}
            onSettled={authHandlers.onNativeLoginSettled} />
        )}

        {isKeyAuth && (
          <ProviderApiKeyList providerName={item.name} keys={keys} busy={busy} switchingAccountId={switchingAccountId}
            pausingAccountId={pausingAccountId} handlers={authHandlers} />
        )}
      </div>
    </section>
  );
}
