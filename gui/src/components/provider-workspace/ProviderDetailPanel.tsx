import { useT } from "../../i18n/shared";
import type { CodexAccountPoolController } from "../../hooks/useCodexAccountPool";
import type { ModelRow } from "../../pages/models-shared";
import type { ApiTargetCapture } from "../../api";
import { oauthAccountDisplayLabel, providerAuthSurface } from "../../provider-workspace/auth";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import type { ProviderQuotaReportView } from "../../provider-workspace/report";
import type { ProviderDraftStore } from "../../provider-workspace/target-drafts";
import { anthropicInstanceRowShapeMatches } from "../../../../src/providers/anthropic-instance-id";
import type { CatalogPreset } from "../provider-catalog/provider-presets";
import type { ProviderDetailTab } from "./ProviderDetailTabs";
import ProviderAuthPanel from "./ProviderAuthPanel";
import ProviderModels from "./ProviderModels";
import ProviderOverview from "./ProviderOverview";
import ProviderSettings from "./ProviderSettings";
import ProviderUsage from "./ProviderUsage";
import type { ProviderProbeController } from "./use-provider-probe-state";
import type {
  AccountLoadState,
  ApiKeyRow,
  LoginHint,
  OAuthAccountRow,
  ProviderAuthHandlers,
  ProviderModelUsageRow,
  ProviderUpdateCallback,
  ProviderUsageTotals,
} from "./types";

export type ProviderDetailPanelProps = {
  tab: ProviderDetailTab;
  onSwitchTab: (next: ProviderDetailTab) => void;
  item: WorkspaceItem;
  preset?: CatalogPreset;
  usageTotals?: ProviderUsageTotals;
  modelUsage?: ProviderModelUsageRow[];
  quotaReport?: ProviderQuotaReportView;
  availableModels: string[];
  /** Whether the server's last successful discovery returned any rows. */
  hasLiveModels: boolean;
  selectedModels: string[];
  modelRows: ModelRow[] | null;
  modelRevision: string;
  modelRowsReady: boolean;
  onOpenModels: () => void;
  onOpenConnect?: () => void;
  onCreateJevAuto?: () => void;
  modelsLoading?: boolean;
  modelsLoadFailed?: boolean;
  onRetryModels?: () => void;
  oauthEmail?: string;
  apiBase: string;
  oauth?: { loggedIn: boolean; email?: string; error?: string; needsReauth?: boolean };
  accounts?: OAuthAccountRow[];
  accountLoadState?: AccountLoadState;
  switchingAccountId?: string | null;
  pausingAccountId?: string | null;
  keys?: ApiKeyRow[];
  busyProvider?: string | null;
  loginHint?: LoginHint | null;
  loginCapture?: ApiTargetCapture;
  /** Shared Codex account state owned by Providers (WP3). */
  codexController?: CodexAccountPoolController;
  /** Force a fresh quota read for this provider; resolves with whether it succeeded. */
  onRefreshQuota?: () => Promise<boolean>;
  /** Dashboard server identity; provider names are only unique within one target. */
  targetKey?: string;
  authHandlers?: ProviderAuthHandlers;
  onUpdateProvider?: ProviderUpdateCallback;
  connectionIdentity: string;
  probeController: ProviderProbeController;
  settingsTargetKey: string;
  settingsTargetLabel: string;
  settingsDraftStore: ProviderDraftStore;
  registerSettingsSave: (save: (() => Promise<boolean>) | null) => void;
  registerSettingsDiscard: (discard: (() => void) | null) => void;
  accountModeFocusToken: number;
  onAccountModeFocused: () => void;
};

/** The body of the active detail tab; the shell above it owns tab selection and the leave guard. */
export default function ProviderDetailPanel({
  tab, onSwitchTab, item, preset, usageTotals, modelUsage, quotaReport, availableModels, hasLiveModels, selectedModels,
  modelRows, modelRevision, modelRowsReady, onOpenModels, onOpenConnect, onCreateJevAuto, modelsLoading, modelsLoadFailed,
  onRetryModels, oauthEmail, apiBase, oauth, accounts, accountLoadState, switchingAccountId, pausingAccountId, keys,
  busyProvider, loginHint, loginCapture, codexController, onRefreshQuota, targetKey,
  authHandlers, onUpdateProvider, connectionIdentity, probeController, settingsTargetKey, settingsTargetLabel,
  settingsDraftStore, registerSettingsSave, registerSettingsDiscard, accountModeFocusToken,
  onAccountModeFocused,
}: ProviderDetailPanelProps) {
  const t = useT();
  const authSurface = providerAuthSurface(item);
  const activeOAuthAccount = accounts?.find(account => account.active);
  // A cached provider report is not tied to the account about to arrive in the roster.
  const currentQuotaReport = authSurface === "oauth-accounts" && anthropicInstanceRowShapeMatches(item.name, item)
    ? undefined : quotaReport;
  const currentQuotaReading = authSurface === "oauth-accounts"
    ? activeOAuthAccount
    : authSurface === "api-keys" ? keys?.find(entry => entry.active) : undefined;
  return (
    <div
      className="pws-detail-panel"
      role="tabpanel"
      id={`pws-panel-${tab}`}
      aria-labelledby={`pws-tab-${tab}`}
      tabIndex={0}
    >
      {tab === "overview" && (
        <ProviderOverview
          item={item}
          preset={preset}
          apiBase={apiBase}
          connectionIdentity={connectionIdentity}
          probeController={probeController}
          availableModels={availableModels}
          selectedModels={selectedModels}
          modelRows={modelRows}
          modelRowsReady={modelRowsReady}
          modelsLoading={modelsLoading}
          modelsLoadFailed={modelsLoadFailed}
          onRetryModels={onRetryModels}
          onOpenAccounts={authSurface ? () => onSwitchTab("accounts") : undefined}
          onOpenModelsTab={() => onSwitchTab("models")}
          onOpenModels={onOpenModels}
          onOpenConnect={onOpenConnect}
          usageTotals={usageTotals}
          quotaReport={currentQuotaReport}
          currentQuotaReading={currentQuotaReading}
          onRefreshQuota={onRefreshQuota}
          oauthEmail={oauthEmail}
          activeQuotaCredentialId={currentQuotaReading?.id}
          currentAccountLabel={authSurface === "oauth-accounts" && accountLoadState === "ready" && activeOAuthAccount
            ? oauthAccountDisplayLabel(accounts ?? [], activeOAuthAccount, t) : undefined}
          oauth={oauth}
          onEditSettings={() => onSwitchTab("settings")}
          onViewUsage={() => onSwitchTab("usage")}
          onCreateJevAuto={onCreateJevAuto}
          onUpdateProvider={onUpdateProvider}
          reauthBusy={busyProvider === item.name}
          onCancelLogin={authHandlers?.onCancelLogin ? () => void authHandlers.onCancelLogin?.(item.name) : undefined}
          onReauthenticate={
            item.activeNeedsReauth
              ? () => {
                  if (item.authMode === "oauth") {
                    const rows = accounts ?? [];
                    const active = rows.find(a => a.active && a.needsReauth)
                      ?? rows.find(a => a.needsReauth);
                    void authHandlers?.onReauth(item.name, active?.id);
                    return;
                  }
                  // Codex / forward: Accounts tab owns the pool reauth CTA.
                  onSwitchTab("accounts");
                }
              : undefined
          }
        />
      )}
      {tab === "models" && (
        <ProviderModels
          key={item.name}
          item={item}
          apiBase={apiBase}
          availableModels={availableModels}
          hasLiveModels={hasLiveModels}
          selectedModels={selectedModels}
          modelRows={modelRows}
          modelRevision={modelRevision}
          modelRowsReady={modelRowsReady}
          onOpenModels={onOpenModels}
          modelsLoading={modelsLoading}
          modelsLoadFailed={modelsLoadFailed}
          needsReauth={
            (accounts ?? []).some(account => account.active && account.needsReauth)
            || oauth?.needsReauth === true
          }
          onRetryModels={onRetryModels}
          onOpenAccounts={authSurface ? () => onSwitchTab("accounts") : undefined}
        />
      )}
      {tab === "usage" && (
        <ProviderUsage
          item={item}
          usageTotals={usageTotals}
          quotaReport={currentQuotaReport}
          currentQuotaReading={currentQuotaReading}
          quotaIdentity={connectionIdentity}
          modelUsage={modelUsage}
          {...(onRefreshQuota ? { onRefreshQuota } : {})}
        />
      )}
      {tab === "accounts" && (
        <ProviderAuthPanel
          item={item}
          apiBase={apiBase}
          targetKey={targetKey}
          oauth={oauth}
          accounts={accounts}
          keys={keys}
          accountLoadState={accountLoadState}
          switchingAccountId={switchingAccountId}
          pausingAccountId={pausingAccountId}
          busy={busyProvider === item.name}
          loginHint={loginHint}
          loginCapture={loginCapture}
          authHandlers={authHandlers}
          onUpdateProvider={onUpdateProvider}
          codexController={codexController}
        />
      )}
      {tab === "settings" && (
        <ProviderSettings
          key={`${settingsTargetKey}\u0000${item.name}`}
          item={item}
          apiBase={apiBase}
          targetKey={settingsTargetKey}
          targetLabel={settingsTargetLabel}
          draftStore={settingsDraftStore}
          availableModels={availableModels}
          onUpdateProvider={onUpdateProvider}
          onRegisterSave={registerSettingsSave}
          onRegisterDiscard={registerSettingsDiscard}
          accountModeFocusToken={accountModeFocusToken}
          onAccountModeFocused={onAccountModeFocused}
        />
      )}
    </div>
  );
}
