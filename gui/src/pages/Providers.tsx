import { useTargetOAuthState } from "./use-target-oauth-state";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ProviderWorkspaceShell from "../components/provider-workspace/ProviderWorkspaceShell";
import { ProviderDetailSlot } from "./providers-detail-slot";
import type { ProviderAuthHandlers } from "../components/provider-workspace/types";
import { type WorkspaceProvider } from "../provider-workspace/catalog";
import { oauthTosRisk } from "../oauth-tos-risk";
import { ToastNotice } from "../ui";
import { IconPlus } from "../icons";
import { useT } from "../i18n/shared";
import { useProviderAccountPools } from "../hooks/useProviderAccountPools";
import { useCodexAccountPool } from "../hooks/useCodexAccountPool";
import { CodexCreditsVisibilityContext } from "../hooks/useCodexCreditsVisibility";
import { useJsonConfigEditor } from "../hooks/useJsonConfigEditor";
import { createProviderDraftStore, providerDraftTargetLabel } from "../provider-workspace/target-drafts";
import { useLegacyTargetPreflightNotice } from "./use-legacy-target-preflight-notice";
import { readSessionListCache } from "../session-list-cache";
import type { ProvidersConfig } from "./providers-shared";
import { useProvidersOAuth } from "./use-providers-oauth";
import { useProvidersCrud } from "./use-providers-crud";
import { useTargetProvidersConfig } from "./use-target-providers-config";
import { useProviderCatalogWarmup } from "./use-provider-catalog-warmup";
import { useKiroDeviceFinalSettlement, useProvidersBootstrap } from "./use-providers-lifecycle";
import { useProviderRosterSync } from "./use-provider-roster-sync";
import { useOauthStatusWithCodex } from "./use-oauth-status-with-codex";
import { ProvidersBootState } from "./providers-boot-state";
import { useCodexCreditsVisibilityValue } from "./use-codex-credits-visibility-value";
import { useProvidersModalActions } from "./use-providers-modal-actions";
import { useProvidersDialogState } from "./use-providers-dialog-state";
import { useProviderAccountLogin } from "./use-provider-account-login";
import { useProviderQuotaRefreshers } from "./use-provider-quota-refreshers";
import { useProviderStatusNotice } from "./use-provider-status-notice";
import { useProvidersFetch } from "./use-providers-fetch";
import { useQuotaRefreshCoordinator } from "./use-quota-refresh-coordinator";
import { ProvidersPageModals } from "./providers-page-modals";
import { buildAccountLoginStatus, buildAddModalAccountRows, buildModelsNoticeProps, buildShellJsonEditor } from "./providers-page-utils";
import { useProviderModelsNotice } from "./use-provider-models-notice";
import { useProviderSettingsDeepLink } from "./providers-deep-link";
import type { BrowserLaunch } from "../oauth-browser-launch";

export default function Providers({ apiBase, targetKey, targetLabel }: { apiBase: string; targetKey?: string; targetLabel?: string }) {
  const t = useT();
  const draftTargetKey = targetKey ?? apiBase;
  const draftTargetLabel = targetLabel ?? providerDraftTargetLabel(draftTargetKey);
  const target = useMemo(() => ({ apiBase, targetKey: draftTargetKey }), [apiBase, draftTargetKey]);
  const configCacheKey = `ocx.providers.config.v1:${encodeURIComponent(draftTargetKey)}`;
  const seededConfig = useMemo(() => readSessionListCache<ProvidersConfig>(configCacheKey), [configCacheKey]);
  const { config, setConfig } = useTargetProvidersConfig(target, seededConfig);
  /** In-memory only; a target switch parks its drafts here for the return trip. */
  const draftStore = useMemo(() => createProviderDraftStore(), []);
  const { status, statusTone, setStatus, notify, clearStatus, notifyCodexCompletion } = useProviderStatusNotice();
  const { oauthProviders, setOauthProviders, oauthStatus, setOauthStatus } = useTargetOAuthState(apiBase, draftTargetKey);
  const [busy, setBusy] = useState<string | null>(null);
  const [loginInfo, setLoginInfo] = useState<{ provider: string; url?: string; instructions?: string; deviceCode?: string; browserLaunch?: BrowserLaunch } | null>(null);
  const [workspaceSelected, setWorkspaceSelected] = useState<string | null>(null);
  const [modelsRefreshToken, setModelsRefreshToken] = useState(0);
  const dialogs = useProvidersDialogState(draftTargetKey);
  const { adding, setAdding, addIntent, setAddIntent, removeConfirmName, setRemoveConfirmName, codexLoginOpen, setCodexLoginOpen, oauthTosPending, setOauthTosPending } = dialogs;
  /** Bumped after OAuth login so ProviderDetails switches to the Accounts tab. */
  const [accountsFocus, setAccountsFocus] = useState<{ token: number; provider: string | null }>({
    token: 0,
    provider: null,
  });
  const aliveRef = useRef(true);
  const removeBusyRef = useRef(false);

  useLegacyTargetPreflightNotice(draftTargetKey, () => notify(t("prov.legacyTargetPreflight"), false, "warn"));

  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

  const revealProviderAccounts = useCallback((provider: string) => {
    setAdding(false);
    setAddIntent(null);
    setWorkspaceSelected(provider);
    setAccountsFocus(previous => ({ token: previous.token + 1, provider }));
  }, [setAdding, setAddIntent]);
  // Providers hash sync is owned by App (passive replaceHash / deliberate navigateHash).
  // The one query it keeps here, `#providers?provider=<name>`, opens that provider's settings;
  // with `&tab=accounts` (the header quota strip) it opens the provider's Accounts tab instead.
  const settingsFocus = useProviderSettingsDeepLink(
    config ? Object.keys(config.providers) : null,
    workspaceSelected,
    setWorkspaceSelected,
    revealProviderAccounts,
  );

  const presetResource = useProviderCatalogWarmup(apiBase, draftTargetKey);
  /*
   * Quota revalidation is driven by an explicit revision, not by anything derived from
   * `accountSets`.
   *
   * The derived key was a sorted `provider:activeAccountId` string, which looked stable but
   * is not: on a cold load each provider's account response arrives separately and fills in
   * its own `activeAccountId`, so the joined string changed once per provider and the shell's
   * quota effect re-ran with it. Measured on this checkout: six `/api/provider-quotas` reads
   * inside 15ms where one answers the question.
   *
   * A counter only moves when something actually invalidates the quotas, so account arrival
   * is silent while every real mutation path still forces a re-read.
   */
  const { quotaRefresh, invalidateProviderQuotas, settleQuotaRefresh, beginQuotaRefresh } = useQuotaRefreshCoordinator(apiBase);
  const { fetchConfig: refreshConfigResult, fetchOauth, fetchProviderQuotas, invalidateOauthStatusReads, captureOauthStatusRead } = useProvidersFetch({
    apiBase, targetKey: draftTargetKey, t, setConfig, setOauthProviders, setOauthStatus, notify,
    invalidateProviderQuotas,
    configCacheKey,
  });
  const fetchConfig = useCallback(async () => { await refreshConfigResult(); }, [refreshConfigResult]);
  const modelsNotice = useProviderModelsNotice(apiBase, refreshConfigResult);
  const openModelsNotice = modelsNotice.open;
  const onProviderLoginSettled = useCallback((provider: string) => {
    revealProviderAccounts(provider);
    openModelsNotice(provider, false);
  }, [revealProviderAccounts, openModelsNotice]);

  const workspaceSelectedRef = useRef(workspaceSelected);
  const selectionStreamRef = useRef<{ isHealthy: () => boolean }>({ isHealthy: () => false });
  const skippedCodexPollRef = useRef(false);
  useLayoutEffect(() => { workspaceSelectedRef.current = workspaceSelected; }, [workspaceSelected]);

  // WP3: one Codex account controller for the whole Providers page, shared by the
  // Overview tab and the Accounts tab so a mutation on either is instantly visible on
  // both. Mounting CodexAccountPool twice used to fork this state.
  const codexPool = useCodexAccountPool(apiBase, true, draftTargetKey, {
    shouldSkipBackgroundPoll: () => {
      const skip = workspaceSelectedRef.current !== "openai" && selectionStreamRef.current.isHealthy();
      if (skip) skippedCodexPollRef.current = true;
      return skip;
    },
  });
  // Single source for Codex reauth health: the controller derives it from the same
  // accounts/active pair this page used to poll on its own 30s timer.
  const codexActiveNeedsReauth = codexPool.activeNeedsReauth;

  const oauthStatusWithCodex = useOauthStatusWithCodex(oauthStatus, codexPool);

  const pools = useProviderAccountPools({
    apiBase, targetKey: draftTargetKey, t: t as unknown as Parameters<typeof useProviderAccountPools>[0]["t"],
    config, oauthStatus: oauthStatusWithCodex, aliveRef,
    notify,
    fetchConfig, fetchOauth, fetchProviderQuotas, codexActiveNeedsReauth, invalidateOauthStatusReads, setOauthStatus,
  });
  const {
    accountSets, setAccountSets, keyPools, fetchAccountSets, fetchKeyPools, beginAccountLogout,
    switchAccount, pauseAccount, setAccountPoolThreshold, setAccountThreshold, switchApiKey, pauseApiKey, removeApiKey, addApiKeyValue, editCredentialAlias,
    removeAccount, activeAccountNeedsReauth,
  } = pools;
  useProviderRosterSync({
    apiBase, draftTargetKey, config, workspaceSelected, pools, codexPool, selectionStreamRef, skippedCodexPollRef,
  });
  const jsonEditor = useJsonConfigEditor({
    apiBase, targetKey: draftTargetKey, config,
    notify,
    fetchConfig, fetchProviderQuotas, onSaved: added => {
      if (added.length) {
        if (added.length === 1) setWorkspaceSelected(current => current ?? added[0]!);
        modelsNotice.open(added, true);
      }
      setModelsRefreshToken(n => n + 1);
    },
    t: t as unknown as Parameters<typeof useJsonConfigEditor>[0]["t"],
  });
  const { jsonSaving, jsonLeaveOpen, saveConfig, openJsonEditor, discardJsonEditor, setJsonLeaveOpen } = jsonEditor;

  const { refreshProviderQuota, refreshAllProviderQuotas } = useProviderQuotaRefreshers({
    config, codexPool, fetchAccountSets, fetchKeyPools, beginQuotaRefresh,
  });

  useProvidersBootstrap({ apiBase, draftTargetKey, fetchConfig, fetchOauth });

  const bumpModelsRefresh = () => setModelsRefreshToken(n => n + 1);

  const { cancelLoginOAuth, loginOAuth, logoutOAuth, onNativeLoginSettled, loginCapture } = useProvidersOAuth({
    apiBase, targetKey: draftTargetKey, t, aliveRef, accountSets, setAccountSets,
    setBusy, setStatus, setLoginInfo, setOauthStatus, invalidateOauthStatusReads, captureOauthStatusRead, beginAccountLogout, notify,
    fetchConfig, fetchOauth, fetchAccountSets, fetchProviderQuotas, bumpModelsRefresh,
    onLoginSettled: onProviderLoginSettled,
  });
  useKiroDeviceFinalSettlement(apiBase, onNativeLoginSettled);

  const { removeProvider, confirmRemoveProvider, setProviderDisabled, setProviderAutoRollover, setDefaultProvider, updateProvider } = useProvidersCrud({
    apiBase, targetKey: draftTargetKey, t, removeBusyRef, workspaceSelected, setWorkspaceSelected, setRemoveConfirmName,
    notify, fetchConfig, fetchOauth, fetchProviderQuotas,
    onProviderRemoved: name => draftStore.clear(draftTargetKey, name),
    // Mode PATCHes clear quota caches and thread affinity; the shared controller
    // must re-read /active (with quota) so both tabs show the post-switch state.
    refreshCodexAccount: () => codexPool.load(true),
  });

  /**
   * The single warning-aware entry point for every OAuth login.
   *
   * Reauthentication used to call `loginOAuth` directly, so a user who had already logged
   * in could refresh a high-risk credential without ever seeing the ToS modal — the map
   * gated the first login and nothing after it.
   */
  const requestLoginOAuth = (provider: string, addAccount = false, accountId?: string) => {
    if (busy === provider) return;
    if (oauthTosRisk(provider)) {
      setOauthTosPending({ provider, addAccount, ...(accountId ? { accountId } : {}) });
      return;
    }
    void loginOAuth(provider, addAccount, accountId);
  };

  const onAccountLogin = useProviderAccountLogin({
    apiBase, config, oauthProviders, busy, setBusy, aliveRef, notify, fetchConfig,
    openCodexLogin: () => setCodexLoginOpen(true), requestLoginOAuth,
  });

  const modalActions = useProvidersModalActions({
    config, busy, jsonSaving, oauthTosPending, removeConfirmName, modelsNotice,
    setAdding, setAddIntent, setWorkspaceSelected, setCodexLoginOpen, setRemoveConfirmName, setOauthTosPending, setJsonLeaveOpen,
    clearStatus, notifyCodexCompletion, fetchConfig, fetchOauth, fetchProviderQuotas, bumpModelsRefresh,
    cancelLoginOAuth, loginOAuth, logoutOAuth, confirmRemoveProvider, discardJsonEditor, saveConfig, revealProviderAccounts,
  });

  const codexCreditsVisibility = useCodexCreditsVisibilityValue({
    config, setConfig, refreshConfigResult, fetchProviderQuotas, fetchKeyPools, keyPools,
  });

  if (!config) {
    return <ProvidersBootState status={status} tone={statusTone} onDismiss={clearStatus} />;
  }

  const addModalAccountRows = buildAddModalAccountRows(config, oauthProviders, t);
  const accountLoginStatus = buildAccountLoginStatus(config, oauthStatusWithCodex);
  const authHandlers: ProviderAuthHandlers = {
    onLogin: requestLoginOAuth,
    onNativeLoginSettled,
    onCancelLogin: cancelLoginOAuth,
    onLogout: logoutOAuth,
    onReauth: (provider, accountId) => requestLoginOAuth(provider, true, accountId),
    onSwitchAccount: switchAccount,
    onPauseAccount: pauseAccount,
    pendingAffinityResets: pools.pendingAffinityResets,
    onRetryAffinityReset: pools.retryAffinityReset,
    onAccountPoolThreshold: setAccountPoolThreshold,
    onAccountThreshold: setAccountThreshold,
    onRemoveAccount: removeAccount,
    onRetryAccounts: async provider => { await fetchAccountSets([provider]); },
    onAddApiKey: addApiKeyValue,
    onSwitchApiKey: switchApiKey,
    onPauseApiKey: pauseApiKey,
    onRemoveApiKey: removeApiKey,
    onEditAlias: editCredentialAlias,
    onRefreshQuota: refreshProviderQuota,
  };

  return (
    <>
      <div className="page-head">
        <h2>{t("nav.providers")}</h2>
        <div className="row">
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}><IconPlus />{t("prov.add")}</button>
        </div>
      </div>
      {status && (
        <ToastNotice tone={statusTone} onDismiss={clearStatus} dismissLabel={t("common.close")}>{status}</ToastNotice>
      )}
      <CodexCreditsVisibilityContext.Provider value={codexCreditsVisibility}>
      <ProviderWorkspaceShell
        key={draftTargetKey}
        onRemoveProvider={removeProvider}
        providers={config.providers as Record<string, WorkspaceProvider>}
        apiBase={apiBase}
        targetKey={draftTargetKey}
        targetLabel={draftTargetLabel}
        defaultProvider={config.defaultProvider}
        selectedName={workspaceSelected}
        onSelect={setWorkspaceSelected}
        onAddProvider={intent => { setAddIntent(intent ?? null); setAdding(true); }}
        onEditConfig={openJsonEditor}
        jsonEditor={buildShellJsonEditor(jsonEditor)}
        jsonSaving={jsonSaving}
        modelsRefreshToken={modelsRefreshToken}
        fetchDiscovery
        onModelsSettled={modelsNotice.modelsSettled}
        activeAccountNeedsReauth={activeAccountNeedsReauth}
        quotaRefreshEpoch={quotaRefresh.epoch}
        quotaForceRefresh={quotaRefresh.force}
        onQuotaRefreshSettled={settleQuotaRefresh}
        onRefreshAllQuotas={refreshAllProviderQuotas}
        detail={(item, data) => (
          <ProviderDetailSlot
            key={item.name}
            item={item}
            data={data}
            presets={presetResource.data ?? []}
            pools={pools}
            accountsFocus={accountsFocus}
            settingsFocus={settingsFocus}
            accountLoginStatus={accountLoginStatus}
            oauthStatus={oauthStatus}
            apiBase={apiBase}
            busy={busy}
            loginInfo={loginInfo}
            loginCapture={loginCapture}
            authHandlers={authHandlers}
            defaultProvider={config.defaultProvider}
            onDeselect={() => setWorkspaceSelected(null)}
            onRefreshQuota={refreshProviderQuota}
            onRemoveProvider={removeProvider}
            onSetDisabled={setProviderDisabled}
            onSetAutoRollover={setProviderAutoRollover}
            onSetDefault={setDefaultProvider}
            onUpdateProvider={updateProvider}
            targetKey={draftTargetKey}
            targetLabel={draftTargetLabel}
            draftStore={draftStore}
            codexController={codexPool}
          />
        )}
      />
      </CodexCreditsVisibilityContext.Provider>
      <ProvidersPageModals
        apiBase={apiBase}
        targetKey={draftTargetKey}
        config={config}
        adding={adding}
        modelsNotice={buildModelsNoticeProps(modelsNotice, config, bumpModelsRefresh)}
        addIntent={addIntent}
        busy={busy}
        addModalAccountRows={addModalAccountRows}
        accountLoginStatus={accountLoginStatus}
        accountLoginHint={loginInfo}
        removeConfirmName={removeConfirmName}
        removeDefaultProvider={removeConfirmName === config.defaultProvider
          ? Object.entries(config.providers).find(([name, provider]) => name !== removeConfirmName && provider.disabled !== true)?.[0] ?? null
          : null}
        codexLoginOpen={codexLoginOpen}
        jsonLeaveOpen={jsonLeaveOpen}
        jsonSaving={jsonSaving}
        oauthTosPending={oauthTosPending}
        onAccountLogin={onAccountLogin}
        onOpenAdd={fetchOauth}
        {...modalActions}
      />
    </>
  );
}
