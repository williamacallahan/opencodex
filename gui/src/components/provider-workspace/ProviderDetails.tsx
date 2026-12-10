/**
 * ProviderDetails — the detail header + tab shell (WP090+091). Owns tab state
 * and composes the Overview/Models/Usage/Settings panels.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { providerAuthSurface } from "../../provider-workspace/auth";
import { isAccountProvider, type WorkspaceItem } from "../../provider-workspace/catalog";
import type { CatalogPreset } from "../provider-catalog/provider-presets";
import type { ModelRow } from "../../pages/models-shared";
import type { CodexAccountPoolController } from "../../hooks/useCodexAccountPool";
import type { ProviderDeepLinkFocus } from "../../protocol-deep-links";
import type { ProviderQuotaReportView } from "../../provider-workspace/report";
import type { AccountLoadState, ProviderModelUsageRow, ProviderUsageTotals, OAuthAccountRow, ApiKeyRow, LoginHint, ProviderAuthHandlers, ProviderUpdateCallback } from "./types";
import { createProviderDraftStore, providerDraftTargetLabel, providerSettingsEntryDirty, type ProviderDraftStore } from "../../provider-workspace/target-drafts";
import ProviderDetailHeader from "./ProviderDetailHeader";
import ProviderDetailPanel from "./ProviderDetailPanel";
import ProviderDetailTabs, { type ProviderDetailTab } from "./ProviderDetailTabs";
import ProviderSettingsLeaveDialog, { type PendingSettingsLeave } from "./ProviderSettingsLeaveDialog";
import { providerConnectionIdentity } from "./provider-connection-identity";
import { useProviderDetailMutations } from "./useProviderDetailMutations";
import { useProviderProbeState } from "./use-provider-probe-state";

export default function ProviderDetails({
  item,
  preset,
  usageTotals,
  modelUsage,
  quotaReport,
  availableModels,
  hasLiveModels,
  selectedModels,
  modelRows,
  modelRevision,
  modelRowsReady,
  onOpenModels,
  onOpenConnect,
  onCreateJevAuto,
  modelsLoading,
  modelsLoadFailed,
  onRetryModels,
  oauthEmail,
  onDeselect,
  apiBase,
  oauth,
  accounts,
  accountLoadState,
  accountsFocusToken = 0,
  accountsFocusProvider = null,
  settingsFocusToken = 0,
  settingsFocusProvider = null,
  settingsFocusField = null,
  switchingAccountId,
  pausingAccountId,
  keys,
  busyProvider,
  loginHint,
  loginCapture,
  authHandlers,
  codexController,
  onUpdateProvider,
  targetKey,
  targetLabel,
  draftStore,
  isDefault,
  onRemoveProvider,
  onSetDisabled,
  onSetAutoRollover,
  onSetDefault,
  onRefreshQuota,
}: {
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
  onDeselect: () => void;
  apiBase: string;
  oauth?: { loggedIn: boolean; email?: string; error?: string; needsReauth?: boolean };
  accounts?: OAuthAccountRow[];
  accountLoadState?: AccountLoadState;
  /** When this token increases for accountsFocusProvider, switch to the Accounts tab. */
  accountsFocusToken?: number;
  /** Provider that owns the current accountsFocusToken; other providers ignore it. */
  accountsFocusProvider?: string | null;
  /** When this token increases for settingsFocusProvider, switch to the Settings tab (deep link). */
  settingsFocusToken?: number;
  settingsFocusProvider?: string | null;
  /** The Settings field the same deep link asks to focus (the Codex account mode, #8501). */
  settingsFocusField?: ProviderDeepLinkFocus | null;
  switchingAccountId?: string | null;
  pausingAccountId?: string | null;
  keys?: ApiKeyRow[];
  busyProvider?: string | null;
  loginHint?: LoginHint | null;
  loginCapture?: import("../../api").ApiTargetCapture;
  authHandlers?: ProviderAuthHandlers;
  /** Shared Codex account state owned by Providers (WP3). */
  codexController?: CodexAccountPoolController;
  onUpdateProvider?: ProviderUpdateCallback;
  /** Dashboard server identity; provider names are only unique within one target. */
  targetKey?: string;
  /** Nonsecret logical target label; never the machine key id. */
  targetLabel?: string;
  /** Page-owned in-memory drafts, scoped by target and provider. */
  draftStore?: ProviderDraftStore;
  isDefault?: boolean;
  onRemoveProvider?: (name: string) => void;
  onSetDisabled?: (name: string, disabled: boolean) => void;
  onSetAutoRollover?: (name: string, autoRollover: boolean) => void;
  onSetDefault?: (name: string) => void;
  /** Force a fresh quota read for this provider; resolves with whether it succeeded. */
  onRefreshQuota?: () => Promise<boolean>;
}) {
  const settingsTargetKey = targetKey ?? "";
  const settingsTargetLabel = targetLabel ?? providerDraftTargetLabel(settingsTargetKey);
  const localDraftStore = useMemo(() => draftStore ?? createProviderDraftStore(), [draftStore]);
  const [tab, setTab] = useState<ProviderDetailTab>("overview");
  const [pendingLeave, setPendingLeave] = useState<PendingSettingsLeave | null>(null);
  const settingsSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const settingsDiscardRef = useRef<(() => void) | null>(null);
  const registerSettingsDiscard = useCallback((discard: (() => void) | null) => {
    settingsDiscardRef.current = discard;
  }, []);
  const registerSettingsSave = useCallback((save: (() => Promise<boolean>) | null) => {
    settingsSaveRef.current = save;
  }, []);
  // A leave confirmation belongs to the target that opened it. Close it when the
  // logical target changes so its Discard/Save cannot act on the new target.
  const [leaveTarget, setLeaveTarget] = useState(settingsTargetKey);
  if (leaveTarget !== settingsTargetKey) {
    setLeaveTarget(settingsTargetKey);
    setPendingLeave(null);
  }
  // Seed 0 so a mount-time token from revealProviderAccounts stays pending until
  // authSurface exists; seeding with the prop would treat it as already seen.
  const [seenAccountsFocusToken, setSeenAccountsFocusToken] = useState(0);
  const [seenSettingsFocusToken, setSeenSettingsFocusToken] = useState(0);
  // Pending until ProviderSettings has focused the control, so reopening Settings later does not
  // pull focus back to it.
  const [accountModeFocusToken, setAccountModeFocusToken] = useState(0);
  const authSurface = useMemo(() => providerAuthSurface(item), [item]);
  const usesCodexPool = isAccountProvider(item.name, item);
  const { mutationRevision, handleUpdateProvider, wrappedAuthHandlers } = useProviderDetailMutations({
    apiBase, targetKey, onUpdateProvider, authHandlers,
  });
  // Global counter from Providers — only honor it for the reveal target.
  const scopedAccountsFocusToken = accountsFocusProvider === item.name ? accountsFocusToken : 0;
  const connectionIdentity = providerConnectionIdentity({ usesCodexPool, codexController, accounts, keys, oauth, oauthEmail });
  const probeController = useProviderProbeState(item, apiBase, connectionIdentity, availableModels, mutationRevision);
  if (tab !== "overview" && probeController.completionProbe?.status === "testing") {
    probeController.clearIfTesting();
  }

  /** Unsaved Settings edits ask before the user leaves the tab; the form parks its draft in the page-owned store. */
  const settingsDirty = () => {
    const parked = tab === "settings" ? localDraftStore.read(settingsTargetKey, item.name) : undefined;
    return parked !== undefined && providerSettingsEntryDirty(parked, item);
  };
  const switchTab = (next: ProviderDetailTab) => {
    if (next !== "settings" && settingsDirty()) {
      setPendingLeave({ next, targetKey: settingsTargetKey });
      return;
    }
    setTab(next);
  };

  // Adjust related state when accountsFocusToken changes during render (not in an
  // effect) so the Accounts tab is selected without a one-frame stale paint.
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
  // Hold a non-zero token until authSurface exists so mount-time focus from
  // revealProviderAccounts is not marked seen before Accounts can open.
  if (scopedAccountsFocusToken !== seenAccountsFocusToken && !(scopedAccountsFocusToken && !authSurface)) {
    setSeenAccountsFocusToken(scopedAccountsFocusToken);
    if (scopedAccountsFocusToken && authSurface) {
      if (settingsDirty()) {
        setPendingLeave({ next: "accounts", targetKey: settingsTargetKey });
      } else {
        setTab("accounts");
      }
    }
  }

  // Same render-time adjustment for a `#providers?provider=<name>` deep link. Leaving Settings
  // is what needs the unsaved-changes guard, so opening it needs none.
  const scopedSettingsFocusToken = settingsFocusProvider === item.name ? settingsFocusToken : 0;
  if (scopedSettingsFocusToken !== seenSettingsFocusToken) {
    setSeenSettingsFocusToken(scopedSettingsFocusToken);
    if (scopedSettingsFocusToken) {
      setTab("settings");
      setAccountModeFocusToken(settingsFocusField === "account-mode" ? scopedSettingsFocusToken : 0);
    }
  }
  const clearAccountModeFocus = useCallback(() => setAccountModeFocusToken(0), []);

  const requestDeselect = () => {
    if (settingsDirty()) {
      setPendingLeave({ next: "deselect", targetKey: settingsTargetKey });
      return;
    }
    onDeselect();
  };

  return (
    <div className="pws-detail">
      <ProviderDetailHeader
        item={item}
        isDefault={isDefault}
        onBack={requestDeselect}
        onSetDefault={onSetDefault}
        onRemoveProvider={onRemoveProvider}
        onSetDisabled={onSetDisabled}
        onSetAutoRollover={onSetAutoRollover}
      />
      <ProviderDetailTabs tab={tab} authSurface={authSurface} onSelect={switchTab} />
      <ProviderDetailPanel
        tab={tab}
        onSwitchTab={switchTab}
        item={item}
        preset={preset}
        usageTotals={usageTotals}
        modelUsage={modelUsage}
        quotaReport={quotaReport}
        availableModels={availableModels}
        hasLiveModels={hasLiveModels}
        selectedModels={selectedModels}
        modelRows={modelRows}
        modelRevision={modelRevision}
        modelRowsReady={modelRowsReady}
        onOpenModels={onOpenModels}
        onOpenConnect={onOpenConnect}
        onCreateJevAuto={onCreateJevAuto}
        modelsLoading={modelsLoading}
        modelsLoadFailed={modelsLoadFailed}
        onRetryModels={onRetryModels}
        oauthEmail={oauthEmail}
        apiBase={apiBase}
        oauth={oauth}
        accounts={accounts}
        accountLoadState={accountLoadState}
        switchingAccountId={switchingAccountId}
        pausingAccountId={pausingAccountId}
        keys={keys}
        busyProvider={busyProvider}
        loginHint={loginHint}
        loginCapture={loginCapture}
        codexController={codexController}
        onRefreshQuota={onRefreshQuota}
        targetKey={targetKey}
        authHandlers={wrappedAuthHandlers}
        onUpdateProvider={handleUpdateProvider}
        connectionIdentity={connectionIdentity}
        probeController={probeController}
        settingsTargetKey={settingsTargetKey}
        settingsTargetLabel={settingsTargetLabel}
        settingsDraftStore={localDraftStore}
        registerSettingsSave={registerSettingsSave}
        registerSettingsDiscard={registerSettingsDiscard}
        accountModeFocusToken={accountModeFocusToken}
        onAccountModeFocused={clearAccountModeFocus}
      />
      {pendingLeave && (
        <ProviderSettingsLeaveDialog
          pending={pendingLeave}
          settingsTargetKey={settingsTargetKey}
          providerName={item.name}
          draftStore={localDraftStore}
          discardRef={settingsDiscardRef}
          saveRef={settingsSaveRef}
          onClose={() => setPendingLeave(null)}
          onLeave={next => { if (next === "deselect") onDeselect(); else setTab(next); }}
        />
      )}
    </div>
  );
}
