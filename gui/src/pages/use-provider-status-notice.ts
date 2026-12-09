import { useCallback, useEffect, useState } from "react";
import { useT } from "../i18n/shared";
import type { NoticeTone } from "../ui";
import type { CodexAccountMutationCompletion } from "../codex-account-mutation";

/** The Providers page toast: its message and tone, the transient success timer, and the notify entry points. */
export function useProviderStatusNotice() {
  const t = useT();
  const [status, setStatus] = useState("");
  const [statusOk, setStatusOk] = useState(false);
  const [statusTone, setStatusTone] = useState<NoticeTone>("err");
  /** Bumped on every notify so repeated identical success toasts restart the dismiss timer. */
  const [statusRevision, setStatusRevision] = useState(0);

  const notify = useCallback((msg: string, ok: boolean = true, tone?: NoticeTone) => {
    setStatus(msg);
    setStatusOk(ok);
    setStatusTone(tone ?? (ok ? "ok" : "err"));
    setStatusRevision(revision => revision + 1);
  }, []);

  const clearStatus = useCallback(() => {
    setStatus("");
    setStatusOk(false);
    setStatusTone("err");
  }, []);

  const notifyCodexCompletion = useCallback((completion: CodexAccountMutationCompletion) => {
    if (completion.validationPending || completion.catalogRefreshPending) {
      setStatus(t(completion.validationPending ? "pws.healthLabel.validationPending" : "codexAuth.catalogRefreshPending"));
      setStatusOk(false);
      setStatusTone("warn");
      setStatusRevision(revision => revision + 1);
      return;
    }
    notify(t("codexAuth.accountAdded"), true);
  }, [notify, t]);

  // Success toasts are transient; errors stay until the next notify or dismiss.
  useEffect(() => {
    if (!status || !statusOk) return;
    const timer = window.setTimeout(clearStatus, 4500);
    return () => window.clearTimeout(timer);
  }, [status, statusOk, statusRevision, clearStatus]);

  return { status, statusTone, setStatus, notify, clearStatus, notifyCodexCompletion };
}
