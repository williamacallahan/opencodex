import type { ReactNode } from "react";
import { useT } from "../i18n/shared";
import { IconPlus } from "../icons";
import type { NoticeTone } from "../ui";
import { Panel } from "./v2-accounts/surface";
import NativeMainProfiles from "./NativeMainProfiles";
import { CodexAccountPoolCards, CodexAccountPoolReauthBanner } from "./codex-account-pool-cards";
import { CodexAccountPoolActions, CodexAccountPoolAddButton, CodexAccountPoolLoadStates, CodexAccountPoolMainCard, CodexAccountPoolPageHead } from "./codex-account-pool-main-card";
import { CodexCreditSpendSwitch } from "./CodexCreditSpend";
import { creditSpendSummary } from "../codex-credit-spend";
import { accountNeedsReauth } from "../oauth-health-display";
import type { CodexAccountModeState } from "../codex-multi-state";
import type { CodexAccountEntry, CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import type { CodexAutoSwitchController } from "../hooks/useCodexAutoSwitch";
import type { useCodexCreditsVisibility } from "../hooks/useCodexCreditsVisibility";
import type { useMainDeviceReauth } from "./use-main-device-reauth";
import type { useCopyFeedback } from "./use-copy-feedback";
import type { useCodexAccountPoolActions } from "./use-codex-account-pool-actions";

/**
 * The visible body of the Codex account pool: page head, mode banner, load states, the
 * main account card, the native main login and the pool cards. State and writes stay with
 * the owning `CodexAccountPool`; this only lays them out.
 */
export function CodexAccountPoolSections({
  apiBase, embedded, banner, accountModeState, controller, credits, autoSwitch, actions,
  actionFeedback, actionFeedbackTone, mainReauth, mainReauthActive, doctorCopy, copyDoctor,
  hasMainHardLockSetting, manageMainHardLock, setConfirm, setUnpinFor, openResetPopup, openReauth, onAdd,
}: {
  apiBase: string;
  embedded: boolean;
  banner: ReactNode;
  accountModeState: CodexAccountModeState | null;
  controller: CodexAccountPoolController;
  credits: ReturnType<typeof useCodexCreditsVisibility>;
  autoSwitch: Pick<CodexAutoSwitchController, "threshold" | "hydrated">;
  actions: ReturnType<typeof useCodexAccountPoolActions>;
  actionFeedback: string | null;
  actionFeedbackTone: NoticeTone | null;
  mainReauth: ReturnType<typeof useMainDeviceReauth>;
  mainReauthActive: boolean;
  doctorCopy: ReturnType<typeof useCopyFeedback<string>>;
  copyDoctor: (accountId: string) => void;
  hasMainHardLockSetting: boolean;
  manageMainHardLock: () => void;
  setConfirm: (entry: CodexAccountEntry) => void;
  setUnpinFor: (entry: CodexAccountEntry) => void;
  openResetPopup: (entry: CodexAccountEntry) => void;
  openReauth: (id: string) => void;
  onAdd: () => void;
}) {
  const t = useT();
  const { accounts, activeId, loadState, refreshFailed, switchingId, pauseUpdatingId, priorityUpdatingId, autoSwitchUpdatingId, pausingExhausted, activePinnedId, load } = controller;
  const {
    refreshingQuota, togglePaused, toggleAllCreditsAfterLimit, changePriority, changeAccountAutoSwitchThreshold,
    toggleCreditsAfterLimit, editAlias, remove, refreshQuotas, pauseExhausted,
  } = actions;
  const activePoolAccount = activeId && activeId !== "__main__"
    ? accounts.find(a => a.id === activeId)
    : null;
  const activePoolNeedsReauth = !activePoolAccount?.paused && accountNeedsReauth(activePoolAccount);
  const main = accounts.find(a => a.isMain);
  const pool = accounts.filter(a => !a.isMain);
  // The rows the global credit switch covers: the main login once it has a credential, then the pool.
  const creditRows = [...(main?.hasCredential ? [main] : []), ...pool];
  const creditSummary = creditSpendSummary(creditRows);
  const isMainActive = !main?.paused && (!activeId || activeId === "__main__");
  const switchActionLabel = t(accountModeState === "direct" ? "codexAuth.prepareForPool" : "codexAuth.setAsNext");
  const pauseBusy = pauseUpdatingId !== null || pausingExhausted;
  const autoSwitchThreshold = autoSwitch.threshold;
  const accountAutoSwitchDisabled = !autoSwitch.hydrated || autoSwitchUpdatingId !== null;
  // The standalone Codex Auth page keeps the doctor-copy affordance; the embedded
  // Providers workspace account surface does not.
  const showDoctorCopy = !embedded;


  return (
    <>
    <CodexAccountPoolPageHead
      t={t}
      embedded={embedded}
      creditsVisible={credits.visible}
      creditsBusy={credits.busy}
      onToggleCredits={() => { void credits.toggle(); }}
      creditSpendControl={loadState === "loading" && accounts.length === 0 ? undefined : (
        <CodexCreditSpendSwitch
          summary={creditSummary}
          busy={controller.creditsAfterLimitUpdatingId !== null}
          onToggleAll={enabled => { void toggleAllCreditsAfterLimit(enabled); }}
        />
      )}
      refreshingQuota={refreshingQuota}
      actionFeedback={actionFeedback}
      actionFeedbackTone={actionFeedbackTone}
      pausingExhausted={pausingExhausted}
      pauseBusy={pauseBusy}
      onRefresh={() => { void refreshQuotas(); }}
      onPauseExhausted={() => { void pauseExhausted(); }}
    />

    {banner}

    {/*
      Same order as before the redesign: pause/refresh below the mode banner, the main
      account, the native main login, then the pool under its own heading with Add.
    */}
    {!embedded && (
      <CodexAccountPoolActions
        t={t}
        refreshingQuota={refreshingQuota}
        pausingExhausted={pausingExhausted}
        pauseBusy={pauseBusy}
        onRefresh={() => { void refreshQuotas(); }}
        onPauseExhausted={() => { void pauseExhausted(); }}
      />
    )}

    {/* Skeleton must sit where main/pool cards will be — never above the account-mode
        banner, or the strip collapses on ready and shoves the whole page up (CLS). */}
    <CodexAccountPoolLoadStates
      t={t}
      loadState={loadState}
      refreshFailed={refreshFailed}
      accountsCount={accounts.length}
      onRetry={() => { void load(); }}
    />

    {!(loadState === "loading" && accounts.length === 0) && (
      <>
        <Panel className="acc-accounts acc-accounts--main">
          <CodexAccountPoolMainCard
            t={t}
            main={main}
            creditsVisible={credits.visible}
            loading={loadState === "loading"}
            isMainActive={isMainActive}
            accountModeState={accountModeState}
            threshold={autoSwitchThreshold}
            switchActionLabel={switchActionLabel}
            onSwitch={setConfirm}
            onUnpin={setUnpinFor}
            onTogglePause={togglePaused}
            pauseUpdatingId={pauseUpdatingId}
            pauseBusy={pauseBusy}
            onPriorityChange={(entry, priority) => { void changePriority(entry, priority); }}
            priorityUpdatingId={priorityUpdatingId}
            onAutoSwitchThresholdChange={changeAccountAutoSwitchThreshold}
            autoSwitchDisabled={accountAutoSwitchDisabled}
            onToggleCreditsAfterLimit={(entry, enabled) => { void toggleCreditsAfterLimit(entry, enabled); }}
            creditsAfterLimitUpdatingId={controller.creditsAfterLimitUpdatingId}
            switchingId={switchingId}
            pinnedId={activePinnedId}
            onOpenReset={openResetPopup}
            onCopyDoctor={showDoctorCopy ? copyDoctor : undefined}
            doctorCopyOutcomeFor={showDoctorCopy ? doctorCopy.outcomeFor : undefined}
            onManageMainHardLock={hasMainHardLockSetting ? manageMainHardLock : undefined}
            mainReauth={mainReauth}
          />
        </Panel>

        <div className="acc-native-main">
          <NativeMainProfiles
            apiBase={apiBase}
            disabled={mainReauthActive}
            onChanged={() => load(false)}
          />
        </div>

        <Panel
          className="acc-accounts"
          title={t("codexAuth.accountPool")}
          meta={pool.length > 0 ? String(pool.length) : undefined}
          actions={<CodexAccountPoolAddButton t={t} onAdd={onAdd} />}
        >
          {activePoolNeedsReauth && activePoolAccount && (
            <CodexAccountPoolReauthBanner onReauth={() => openReauth(activePoolAccount.id)} />
          )}

          {pool.length === 0 && (
            <div className="acc-pool-empty">
              <p className="acc-pool-empty__title">{t("codexAuth.noPool")}</p>
              <p className="acc-pool-empty__hint">{t("accountsV2.emptyPoolHint")}</p>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onAdd}>
                <IconPlus width={14} /> {t("codexAuth.add")}
              </button>
            </div>
          )}

          <CodexAccountPoolCards
            pool={pool}
            creditsVisible={credits.visible}
            loading={loadState === "loading"}
            activeId={activeId}
            accountModeState={accountModeState}
            switchActionLabel={switchActionLabel}
            threshold={autoSwitchThreshold}
            onOpenReset={openResetPopup}
            onSwitch={setConfirm}
            onUnpin={setUnpinFor}
            onTogglePause={togglePaused}
            pauseUpdatingId={pauseUpdatingId}
            pauseBusy={pauseBusy}
            onPriorityChange={(entry, priority) => { void changePriority(entry, priority); }}
            priorityUpdatingId={priorityUpdatingId}
            onAutoSwitchThresholdChange={changeAccountAutoSwitchThreshold}
            autoSwitchDisabled={accountAutoSwitchDisabled}
            onToggleCreditsAfterLimit={(entry, enabled) => { void toggleCreditsAfterLimit(entry, enabled); }}
            creditsAfterLimitUpdatingId={controller.creditsAfterLimitUpdatingId}
            switchingId={switchingId}
            pinnedId={activePinnedId}
            onReauth={openReauth}
            onEditAlias={editAlias}
            onRemove={remove}
            onCopyDoctor={showDoctorCopy ? copyDoctor : undefined}
            doctorCopyOutcomeFor={showDoctorCopy ? doctorCopy.outcomeFor : undefined}
          />
        </Panel>
      </>
    )}
    </>
  );
}
