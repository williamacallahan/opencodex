import { navigateHash } from "../hash-routing";
import { jevAutoCreateHash } from "../app-routing";
import { canCreateJevAutoFrom } from "../jev-decision-service";
import ProviderDetails from "../components/provider-workspace/ProviderDetails";
import type { DetailSlotData } from "../components/provider-workspace/ProviderWorkspaceShell";
import type { CatalogPreset } from "../components/provider-catalog/provider-presets";
import { matchingWorkspacePreset } from "../components/provider-catalog/provider-presets";
import type { ProviderAuthHandlers, ProviderUpdateCallback } from "../components/provider-workspace/types";
import type { AccountLoginStatus } from "../components/provider-catalog/ProviderCatalog";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import type { useProviderAccountPools } from "../hooks/useProviderAccountPools";
import type { WorkspaceItem } from "../provider-workspace/catalog";
import type { ProviderDraftStore } from "../provider-workspace/target-drafts";
import type { ApiTargetCapture } from "../api";
import type { BrowserLaunch } from "../oauth-browser-launch";
import type { ProviderSettingsFocus } from "./providers-deep-link";
import type { OAuthStatus } from "./providers-shared";

type AccountPools = ReturnType<typeof useProviderAccountPools>;

/** One selected provider's detail pane, fed from the page's account, quota, and login state. */
export function ProviderDetailSlot({
  item, data, presets, pools, accountsFocus, settingsFocus, accountLoginStatus, oauthStatus, apiBase, busy, loginInfo,
  loginCapture, authHandlers, defaultProvider, onDeselect, onRefreshQuota, onRemoveProvider, onSetDisabled, onSetAutoRollover, onSetDefault,
  onUpdateProvider, targetKey, targetLabel, draftStore, codexController,
}: {
  item: WorkspaceItem;
  data: DetailSlotData;
  presets: CatalogPreset[];
  pools: Pick<AccountPools, "accountSets" | "keyPools" | "accountLoadStates" | "switchingAccounts" | "pausingAccounts">;
  accountsFocus: { token: number; provider: string | null };
  settingsFocus: ProviderSettingsFocus;
  accountLoginStatus: Record<string, AccountLoginStatus>;
  oauthStatus: Record<string, OAuthStatus>;
  apiBase: string;
  busy: string | null;
  loginInfo: { provider: string; url?: string; instructions?: string; deviceCode?: string; browserLaunch?: BrowserLaunch } | null;
  loginCapture: (provider: string) => ApiTargetCapture | undefined;
  authHandlers: ProviderAuthHandlers;
  defaultProvider: string;
  onDeselect: () => void;
  onRefreshQuota: (provider: string) => Promise<boolean>;
  onRemoveProvider: (name: string) => void;
  onSetDisabled: (name: string, disabled: boolean) => void;
  onSetAutoRollover: (name: string, autoRollover: boolean) => void;
  onSetDefault: (name: string) => unknown;
  onUpdateProvider: ProviderUpdateCallback;
  targetKey: string;
  targetLabel: string;
  draftStore: ProviderDraftStore;
  codexController: CodexAccountPoolController;
}) {
  const { accountSets, keyPools, accountLoadStates, switchingAccounts, pausingAccounts } = pools;
  const loginStatus = accountLoginStatus[item.name] ?? oauthStatus[item.name];
  return (
    <ProviderDetails
      key={item.name}
      item={item}
      preset={matchingWorkspacePreset(item, presets)}
      usageTotals={data.usageTotals}
      modelUsage={data.modelUsage}
      quotaReport={data.quotaReport}
      availableModels={data.availableModels}
      hasLiveModels={data.hasLiveModels}
      selectedModels={data.selectedModels}
      modelRows={data.modelRows}
      modelRevision={data.modelRevision}
      modelRowsReady={data.modelRowsReady}
      onOpenModels={() => navigateHash("models")}
      onOpenConnect={() => navigateHash("integrations")}
      onCreateJevAuto={canCreateJevAutoFrom(item)
        ? () => navigateHash(jevAutoCreateHash(item.name))
        : undefined}
      modelsLoading={data.modelsLoading}
      modelsLoadFailed={data.modelsLoadFailed}
      onRetryModels={data.onRetryModels}
      oauthEmail={loginStatus?.email}
      onDeselect={onDeselect}
      apiBase={apiBase}
      oauth={loginStatus}
      accounts={accountSets[item.name]?.accounts ?? []}
      keys={keyPools[item.name] ?? []}
      accountLoadState={accountLoadStates[item.name] ?? (item.authMode === "oauth" ? "idle" : "ready")}
      accountsFocusToken={accountsFocus.token}
      accountsFocusProvider={accountsFocus.provider}
      settingsFocusToken={settingsFocus.token}
      settingsFocusProvider={settingsFocus.provider}
      settingsFocusField={settingsFocus.field}
      switchingAccountId={switchingAccounts[item.name]?.accountId ?? null}
      pausingAccountId={pausingAccounts[item.name]?.accountId ?? null}
      busyProvider={busy}
      loginHint={loginInfo}
      loginCapture={loginCapture(item.name)}
      authHandlers={authHandlers}
      onRefreshQuota={() => onRefreshQuota(item.name)}
      isDefault={item.name === defaultProvider}
      onRemoveProvider={onRemoveProvider}
      onSetDisabled={onSetDisabled}
      onSetAutoRollover={onSetAutoRollover}
      onSetDefault={name => { void onSetDefault(name); }}
      onUpdateProvider={onUpdateProvider}
      targetKey={targetKey}
      targetLabel={targetLabel}
      draftStore={draftStore}
      codexController={codexController}
    />
  );
}
