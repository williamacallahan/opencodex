import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n/shared";
import type { NoticeTone } from "../ui";
import AddCodexAccountModal from "./AddCodexAccountModal";
import { useCodexAccountPool, type CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import { useCodexCreditsVisibility } from "../hooks/useCodexCreditsVisibility";
import { useMainDeviceReauth } from "./use-main-device-reauth";
import type { ReactNode } from "react";
import type { CodexAccountModeState } from "../codex-multi-state";
import CodexPoolStrategySetting from "./CodexPoolStrategySetting";
import { CodexAccountPoolAdvanced } from "./codex-account-pool-advanced";
import { useCodexAutoSwitch } from "../hooks/useCodexAutoSwitch";
import { CodexAccountSwitchModal } from "./codex-account-switch-modal";
import { CodexAccountResetModal } from "./codex-account-reset-modal";
import { CodexAccountPoolSections } from "./codex-account-pool-sections";
import { useCodexAccountPoolActions } from "./use-codex-account-pool-actions";
import { useCodexQuotaAutoRefresh } from "./use-codex-quota-auto-refresh";
import { useCodexResetCreditPopup } from "./use-codex-reset-credit-popup";
import { useCodexAutoSwitchFeed } from "./use-codex-auto-switch-feed";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import { useCopyFeedback } from "./use-copy-feedback";
import { DEFAULT_ACCOUNT_POOL_STRATEGY } from "../account-pool-strategy";
import type { CodexAccountMutationCompletion } from "../codex-account-mutation";
import { useRenderTargetCapture } from "../use-render-target-capture";

// Single definition lives with the controller that owns this data (WP3).
export type { CodexAccountEntry } from "../hooks/useCodexAccountPool";
import ProviderModelsNotice from "./ProviderModelsNotice";
import { navigateHash } from "../hash-routing";

const DOCTOR_CMD = "ocx doctor";

/**
 * Global ChatGPT / Codex account pool (main + extras), extracted from the Codex
 * Auth page (WP060). `accountModeState` arrives as a prop (the parent owns the
 * /api/config fetch); `banner` is an optional slot rendered above the main card
 * (the Codex Auth page passes its mode banner); `embedded` (WP090) omits page
 * title chrome while retaining the shared account actions in the Providers workspace.
 */
export default function CodexAccountPool({ apiBase, targetKey, accountModeState = null, banner = null, embedded = false, controller: injectedController, advancedExtras = null, hasMainHardLockSetting = false }: {
  apiBase: string;
  /** Logical dashboard target; the pool and its auto-switch belong to it. */
  targetKey?: string;
  accountModeState?: CodexAccountModeState | null;
  banner?: ReactNode;
  embedded?: boolean;
  /** Whole boxes rendered inside Advanced settings. Never fold these internally. */
  advancedExtras?: ReactNode;
  /** This surface supplies the protection setting in advancedExtras; manage opens it locally. */
  hasMainHardLockSetting?: boolean;
  /**
   * WP3: when Providers owns the controller, every surface shares one instance so a
   * mutation on Overview is immediately visible on the Accounts tab. The standalone
   * Codex Auth page passes nothing and gets its own.
   */
  controller?: CodexAccountPoolController;
}) {
  const t = useT();
  // The component's render owns the target for its own settings mutations.
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const autoSwitch = useCodexAutoSwitch(apiBase, {
    updated: t("codexAuth.autoSwitchUpdated"),
    updateFailed: t("codexAuth.autoSwitchUpdateFailed"),
    invalid: t("codexAuth.autoSwitchThresholdInvalid"),
  }, targetKey);
  const [poolStrategy, setPoolStrategy] = useState<
    typeof DEFAULT_ACCOUNT_POOL_STRATEGY | "round-robin" | "fill-first" | "reset-first" | null
  >(null);
  // A hook cannot be called conditionally, so the fallback instance is always created
  // but stays inert (no load, no polling) whenever a shared controller was injected.
  const ownController = useCodexAccountPool(apiBase, !injectedController, targetKey);
  const controller = injectedController ?? ownController;
  const { accounts, loadState, switchingId, priorityUpdatingId, load } = controller;
  // #3898: the native-main device reauth drives the dedicated namespace; a
  // completed flow refreshes the account list so the card leaves reauth state.
  const mainReauth = useMainDeviceReauth(apiBase, () => { void load(); }, targetKey);
  const mainReauthActive = mainReauth.state.phase === "starting"
    || mainReauth.state.phase === "pending"
    || mainReauth.state.phase === "committing";
  const [confirm, setConfirm] = useState<CodexAccountEntry | null>(null);
  // The pinned card whose badge was selected again: the release goes through the same
  // /active write as a switch, just with a null id, which the server reads as unpin.
  const [unpinFor, setUnpinFor] = useState<CodexAccountEntry | null>(null);
  // A confirmation whose row left the current target is not rendered or actionable.
  const present = (entry: CodexAccountEntry) => accounts.some(account =>
    account.id === entry.id || (entry.isMain && account.isMain));
  const activeConfirm = confirm && present(confirm) ? confirm : null;
  const activeUnpinFor = unpinFor && present(unpinFor) ? unpinFor : null;
  const [showAdd, setShowAdd] = useState(false);
  const [modelsNotice, setModelsNotice] = useState<{ catalogRefreshPending: boolean } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const hardLockFocusPending = useRef(false);
  const focusHardLockSetting = useCallback(() => {
    const target = document.getElementById("codex-main-hard-lock-setting");
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  }, []);
  useEffect(() => {
    if (advancedOpen && hardLockFocusPending.current) {
      hardLockFocusPending.current = false;
      focusHardLockSetting();
    }
  }, [advancedOpen, focusHardLockSetting]);
  const manageMainHardLock = () => {
    if (advancedOpen) focusHardLockSetting();
    else { hardLockFocusPending.current = true; setAdvancedOpen(true); }
  };
  const [reauthId, setReauthId] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [actionFeedbackTone, setActionFeedbackTone] = useState<NoticeTone | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A modal, a reauth, a confirmation or a catalog notice belongs to the target that
  // opened it. A relay keeps the same apiBase across a re-pair, so the logical target is
  // the identity: close them at the prop boundary rather than reviving A's frame under B.
  const targetIdentity = targetKey ?? apiBase;
  const quota = useCodexQuotaAutoRefresh({ apiBase, targetIdentity, accounts, loadState, load, renderCapture, t });
  const doctorCopy = useCopyFeedback<string>();
  const showActionFeedback = useCallback((text: string, tone: NoticeTone = "ok") => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setActionFeedback(text);
    setActionFeedbackTone(tone);
    feedbackTimerRef.current = setTimeout(() => {
      setActionFeedback(null);
      setActionFeedbackTone(null);
      feedbackTimerRef.current = null;
    }, 5000);
  }, []);

  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
  }, []);

  const reset = useCodexResetCreditPopup({ apiBase, t, load, showActionFeedback });
  const actions = useCodexAccountPoolActions({
    controller, t, showActionFeedback, accountModeState, activeUnpinFor, setConfirm, setUnpinFor,
  });

  const [frameIdentity, setFrameIdentity] = useState(targetIdentity);
  if (frameIdentity !== targetIdentity) {
    setFrameIdentity(targetIdentity);
    setShowAdd(false);
    setReauthId(null);
    setModelsNotice(null);
    setConfirm(null);
    setUnpinFor(null);
    reset.resetForTarget();
    setActionFeedback(null);
    setActionFeedbackTone(null);
    // The activation settings and their retry belong to the target that read them.
    quota.resetForTarget();
  }

  const credits = useCodexCreditsVisibility(apiBase, load, showActionFeedback, t, {
    revision: quota.readRevision,
    onRead: quota.onRead,
  });

  const copyDoctor = useCallback((accountId: string) => {
    doctorCopy.copy(DOCTOR_CMD, accountId);
  }, [doctorCopy]);

  // The controller owns loading and polling. This surface only feeds the auto-switch
  // threshold observer and leases a pause while an OAuth modal is open.
  useCodexAutoSwitchFeed(controller, autoSwitch);

  useEffect(() => {
    if (!showAdd && !mainReauthActive) return;
    const token = controller.pauseRefresh();
    return () => controller.resumeRefresh(token);
  }, [controller, showAdd, mainReauthActive]);

  const openReauth = useCallback((id: string) => {
    setReauthId(id);
    setShowAdd(true);
  }, []);

  const closeAddModal = useCallback(() => {
    setShowAdd(false);
    setReauthId(null);
  }, []);

  const handleAccountAdded = useCallback((completion: CodexAccountMutationCompletion) => {
    void controller.syncAfterAccountAdded();
    showActionFeedback(
      t(completion.validationPending
        ? "pws.healthLabel.validationPending"
        : completion.catalogRefreshPending
        ? "codexAuth.catalogRefreshPending"
        : "codexAuth.accountAdded"),
      completion.validationPending || completion.catalogRefreshPending ? "warn" : "ok",
    );
    closeAddModal();
    setModelsNotice(completion.validationPending ? null : { catalogRefreshPending: completion.catalogRefreshPending });
  }, [closeAddModal, controller, showActionFeedback, t]);

  const { resetPopup } = reset;
  const mainEmail = accounts.find(a => a.isMain)?.email;

  return (
    <div className={`acc-v2 flex flex-col ${embedded ? "gap-3" : "gap-4"}`}>
      <CodexAccountPoolSections
        apiBase={apiBase}
        embedded={embedded}
        banner={banner}
        accountModeState={accountModeState}
        controller={controller}
        credits={credits}
        autoSwitch={autoSwitch}
        actions={actions}
        actionFeedback={actionFeedback}
        actionFeedbackTone={actionFeedbackTone}
        mainReauth={mainReauth}
        mainReauthActive={mainReauthActive}
        doctorCopy={doctorCopy}
        copyDoctor={copyDoctor}
        hasMainHardLockSetting={hasMainHardLockSetting}
        manageMainHardLock={manageMainHardLock}
        setConfirm={setConfirm}
        setUnpinFor={setUnpinFor}
        openResetPopup={reset.open}
        openReauth={openReauth}
        onAdd={() => setShowAdd(true)}
      />

      <CodexPoolStrategySetting
        apiBase={apiBase}
        subscribeLoadObserver={controller.subscribeLoadObserver}
        readLastActive={controller.readLastActive}
        onStrategyResolved={setPoolStrategy}
        threshold={autoSwitch.threshold}
      />

      <CodexAccountPoolAdvanced
        open={advancedOpen}
        onToggle={() => setAdvancedOpen(open => !open)}
        accounts={accounts}
        loadState={loadState}
        quota={quota}
        autoSwitch={autoSwitch}
        poolStrategy={poolStrategy}
        onRetryAutoSwitch={() => {
          autoSwitch.retry();
          void load();
        }}
      >
        {advancedExtras}
      </CodexAccountPoolAdvanced>

      {activeConfirm && (
        <CodexAccountSwitchModal
          confirm={activeConfirm}
          mainEmail={mainEmail}
          accountModeState={accountModeState}
          switchingId={switchingId}
          orderBusy={priorityUpdatingId !== null}
          threshold={poolStrategy && poolStrategy !== "round-robin" ? autoSwitch.threshold : undefined}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { void actions.setActive(activeConfirm.id === "__main__" ? "__main__" : activeConfirm.id); }}
        />
      )}

      {activeUnpinFor && (
        <CodexAccountSwitchModal
          unpin
          confirm={activeUnpinFor}
          mainEmail={mainEmail}
          accountModeState={accountModeState}
          switchingId={switchingId}
          orderBusy={priorityUpdatingId !== null}
          onCancel={() => setUnpinFor(null)}
          onConfirm={() => { void actions.unpinAccount(); }}
        />
      )}

      {resetPopup && (
        <CodexAccountResetModal
          resetPopup={resetPopup}
          resetConfirm={reset.resetConfirm}
          creditDetails={reset.creditDetails}
          creditDetailsLoading={reset.creditDetailsLoading}
          redeeming={reset.redeeming}
          onClose={reset.close}
          onShowConfirm={reset.showConfirm}
          onCancelConfirm={reset.cancelConfirm}
          onRedeem={() => { void reset.redeem(resetPopup.id); }}
        />
      )}

      {showAdd && (
        <AddCodexAccountModal
          apiBase={apiBase}
          targetKey={targetKey}
          reauthAccountId={reauthId ?? undefined}
          onClose={closeAddModal}
          onAdded={handleAccountAdded}
        />
      )}
      {modelsNotice && <ProviderModelsNotice
        provider="openai" loading={false} failed={false} providerKnown initialRegistration={false}
        catalogRefreshPending={modelsNotice.catalogRefreshPending}
        onClose={() => setModelsNotice(null)}
        onOpenModels={() => { setModelsNotice(null); navigateHash("models"); }}
      />}
    </div>
  );
}
