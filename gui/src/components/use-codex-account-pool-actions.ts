import { useState } from "react";
import type { TFn } from "../i18n/shared";
import type { NoticeTone } from "../ui";
import { confirmAction, requestTextValue } from "../action-dialogs";
import { credentialAliasRejection, CREDENTIAL_ALIAS_MAX_LENGTH } from "../credential-alias";
import type { CodexAccountModeState } from "../codex-multi-state";
import type { CodexAccountEntry, CodexAccountPoolController } from "../hooks/useCodexAccountPool";

/**
 * The account-level actions of the Codex pool page. Each one writes through the shared
 * controller and reports through the page's action feedback; a busy or stale refusal is silent.
 */
export function useCodexAccountPoolActions({ controller, t, showActionFeedback, accountModeState, activeUnpinFor, setConfirm, setUnpinFor }: {
  controller: CodexAccountPoolController;
  t: TFn;
  showActionFeedback: (text: string, tone?: NoticeTone) => void;
  accountModeState: CodexAccountModeState | null;
  activeUnpinFor: CodexAccountEntry | null;
  setConfirm: (entry: CodexAccountEntry | null | ((current: CodexAccountEntry | null) => CodexAccountEntry | null)) => void;
  setUnpinFor: (entry: CodexAccountEntry | null) => void;
}) {
  const { accounts, load } = controller;
  const [refreshingQuota, setRefreshingQuota] = useState(false);

  const setActive = async (id: string | null) => {
    const result = await controller.switchAccount(id);
    if (!result.ok) {
      if (result.reason === "busy" || result.reason === "stale") return;
      showActionFeedback(t("codexAuth.switchFailed"), "err");
      return;
    }
    setConfirm(null);
    const selectedId = result.activeId;
    const label = selectedId && selectedId !== "__main__"
      ? accounts.find(account => account.id === selectedId)?.email ?? t("pws.accountOrdinal", { count: "1" })
      : t("codexAuth.mainAccount");
    showActionFeedback(accountModeState === "direct"
      ? t("codexAuth.poolPreparedToast", { email: label })
      : t("codexAuth.switched", { email: label }));
  };

  const unpinAccount = async () => {
    if (!activeUnpinFor) return;
    const result = await controller.switchAccount(null, { expectedPinnedAccountId: activeUnpinFor.id });
    if (!result.ok) {
      if (result.reason === "busy" || result.reason === "stale") return;
      // The confirmation described an old pin, or the saved result is uncertain.
      // A fresh attempt must start from the refreshed card and a new confirmation.
      setUnpinFor(null);
      showActionFeedback(t(result.reason === "pin_changed" ? "codexAuth.unpinChanged" : "codexAuth.unpinFailed"), "err");
      return;
    }
    setUnpinFor(null);
    showActionFeedback(t("codexAuth.unpinned"), "ok");
  };

  const editAlias = async (account: CodexAccountEntry) => {
    const entered = await requestTextValue({
      message: t("prov.aliasPrompt"),
      initialValue: account.alias ?? "",
      maxLength: CREDENTIAL_ALIAS_MAX_LENGTH,
      validate: value => credentialAliasRejection(value, t),
    });
    if (entered === null) return;
    const result = await controller.saveAlias(account.id, entered);
    // The alias write belongs to the target that started it; a stale or busy refusal is
    // silent here, the same as the pause, order, threshold and credits actions above.
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok ? "prov.aliasSaved" : "prov.aliasSaveFailed"), result.ok ? "ok" : "err");
  };

  const togglePaused = async (account: CodexAccountEntry) => {
    const paused = !account.paused;
    const result = await controller.setAccountPaused(account.id, paused);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    setConfirm(current => current?.id === account.id ? null : current);
    showActionFeedback(t(result.ok
      ? paused ? "codexAuth.pauseSucceeded" : "codexAuth.resumeSucceeded"
      : paused ? "codexAuth.pauseFailed" : "codexAuth.resumeFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
  };

  const toggleAllCreditsAfterLimit = async (enabled: boolean) => {
    const result = await controller.setAllCreditsAfterLimit(enabled);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok
      ? enabled ? "codexAuth.creditsAllOnSucceeded" : "codexAuth.creditsAllOffSucceeded"
      : "codexAuth.creditsAllUpdateFailed"), result.ok ? "ok" : "err");
  };

  const changePriority = async (account: CodexAccountEntry, priority: number) => {
    // Same guard as the pool strategy control (CodexPoolStrategySetting.tsx), and here it is
    // load-bearing rather than just thrift: `Select` calls onChange for the clicked option
    // even when it was already selected, and commits the highlighted one on Tab-out. The
    // route releases the pin on every accepted write — deliberately, since an explicit write
    // is a newer statement of intent — so without this a mis-click would unpin the account
    // the operator chose and still report success. Suppressing the no-op belongs here, at
    // the widget, not at the route, where a same-value write really is a statement.
    if (priority === account.priority) return;
    const result = await controller.setAccountPriority(account.id, priority);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok ? "accountPool.priorityUpdated" : "accountPool.priorityUpdateFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
  };

  const changeAccountAutoSwitchThreshold = async (
    account: CodexAccountEntry,
    threshold: number | null,
  ) => {
    if (threshold === account.autoSwitchThresholdOverride) return true;
    const result = await controller.setAccountAutoSwitchThreshold(account.id, threshold);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return false;
    showActionFeedback(t(result.ok
      ? "accountPool.autoSwitchUpdated"
      : "accountPool.autoSwitchUpdateFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
    return result.ok;
  };

  const toggleCreditsAfterLimit = async (account: CodexAccountEntry, enabled: boolean) => {
    const result = await controller.setAccountCreditsAfterLimit(account.id, enabled);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok
      ? enabled ? "codexAuth.creditsOnSucceeded" : "codexAuth.creditsOffSucceeded"
      : "codexAuth.creditsUpdateFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
  };

  const remove = async (id: string) => {
    const label = accounts.find(account => account.id === id)?.email ?? t("pws.accountOrdinal", { count: "1" });
    if (!(await confirmAction({ message: t("codexAuth.removeConfirm", { id: label }), confirmLabel: t("common.remove"), tone: "danger" }))) return;
    const result = await controller.removeAccount(id);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    if (!result.ok) {
      showActionFeedback(t("codexAuth.removeFailed"), "err");
    } else if (result.catalogRefreshPending) {
      showActionFeedback(t("codexAuth.catalogRefreshPending"), "warn");
    }
  };

  const refreshQuotas = async () => {
    setRefreshingQuota(true);
    try {
      const ok = await load(true, { validatePending: true });
      showActionFeedback(t(ok ? "codexAuth.quotaRefreshed" : "codexAuth.quotaRefreshFailed"), ok ? "ok" : "err");
    } finally {
      setRefreshingQuota(false);
    }
  };

  const pauseExhausted = async () => {
    const result = await controller.pauseExhaustedAccounts();
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(result.ok
      ? result.pausedCount > 0
        ? t("codexAuth.pauseExhaustedSucceeded", { count: String(result.pausedCount) })
        : t("codexAuth.pauseExhaustedNone")
      : t("codexAuth.pauseExhaustedFailed"), result.ok ? "ok" : "err");
  };

  return {
    refreshingQuota, setActive, unpinAccount, editAlias, togglePaused, toggleAllCreditsAfterLimit,
    changePriority, changeAccountAutoSwitchThreshold, toggleCreditsAfterLimit, remove, refreshQuotas, pauseExhausted,
  };
}
