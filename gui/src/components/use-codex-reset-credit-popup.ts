import { useState } from "react";
import type { TFn } from "../i18n/shared";
import type { NoticeTone } from "../ui";
import { readJsonIfOk } from "../fetch-json";
import { redeemResetCredit } from "./codex-account-pool-handlers";
import type { CodexAccountEntry, CodexAccountPoolController } from "../hooks/useCodexAccountPool";

/** The rate-limit reset popup of the Codex account pool: ticket details and redemption. */
export function useCodexResetCreditPopup({ apiBase, t, load, showActionFeedback }: {
  apiBase: string;
  t: TFn;
  load: CodexAccountPoolController["load"];
  showActionFeedback: (text: string, tone?: NoticeTone) => void;
}) {
  const [resetPopup, setResetPopup] = useState<CodexAccountEntry | null>(null);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [redeeming, setRedeeming] = useState(false);
  const [creditDetails, setCreditDetails] = useState<{ granted_at: string; expires_at: string }[] | null>(null);
  const [creditDetailsLoading, setCreditDetailsLoading] = useState(false);

  const openResetPopup = async (account: CodexAccountEntry) => {
    setResetPopup(account);
    setResetConfirm(false);
    setCreditDetails(null);
    setCreditDetailsLoading(true);
    try {
      const resp = await fetch(`${apiBase}/api/codex-auth/reset-credits?accountId=${encodeURIComponent(account.id)}`);
      const data = await readJsonIfOk<{ credits?: { granted_at: string; expires_at: string }[] }>(resp);
      if (data) {
        const sorted = (data.credits ?? []).sort((a, b) =>
          new Date(a.granted_at).getTime() - new Date(b.granted_at).getTime()
        );
        setCreditDetails(sorted);
      }
    } catch { /* detail fetch is non-blocking */ }
    finally { setCreditDetailsLoading(false); }
  };

  const handleRedeem = async (accountId: string) => {
    setRedeeming(true);
    try {
      const result = await redeemResetCredit(apiBase, accountId, t, load);
      if (result.close) {
        setResetPopup(null);
        setResetConfirm(false);
      }
      if (result.toast) {
        showActionFeedback(result.toast, result.ok ? "ok" : "err");
      }
    } finally {
      setRedeeming(false);
    }
  };

  const close = () => { setResetPopup(null); setResetConfirm(false); setCreditDetails(null); };
  const resetForTarget = () => {
    setResetPopup(null);
    setResetConfirm(false);
    setCreditDetails(null);
  };

  return {
    resetPopup, resetConfirm, creditDetails, creditDetailsLoading, redeeming,
    open: openResetPopup, redeem: handleRedeem, close, resetForTarget,
    showConfirm: () => setResetConfirm(true), cancelConfirm: () => setResetConfirm(false),
  };
}
