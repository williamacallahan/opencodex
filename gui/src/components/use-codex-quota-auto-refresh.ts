import { useEffect, useRef, useState } from "react";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { isApiTargetCaptureCurrent, targetFetch, type ApiTargetCapture } from "../api";
import type { TFn } from "../i18n/shared";
import {
  quotaActivationWindows, readQuotaActivationSettings, type QuotaAutoRefreshSettings,
} from "../codex-quota-activation";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";

/**
 * Codex quota auto-refresh settings for the account pool: the shared settings read, the
 * ordered per-window writes with their read-back, and the target-boundary resets.
 */
export function useCodexQuotaAutoRefresh({ apiBase, targetIdentity, accounts, loadState, load, renderCapture, t }: {
  apiBase: string;
  targetIdentity: string;
  accounts: CodexAccountPoolController["accounts"];
  loadState: CodexAccountPoolController["loadState"];
  load: CodexAccountPoolController["load"];
  renderCapture: ApiTargetCapture;
  t: TFn;
}) {
  const [quotaBusyScope, setQuotaBusyScope] = useState<string | null>(null);
  const [quotaState, setQuotaState] = useState<{
    apiBase: string; revision: number; settings: QuotaAutoRefreshSettings | null; error: boolean;
  } | null>(null);
  const quotaAutoRefreshMutationRevisionRef = useRef(0);
  const quotaScopeRef = useRef<AbortController | null>(null);
  const quotaMutationRef = useRef<BoundedFetch | null>(null);
  const [quotaReadRevision, setQuotaReadRevision] = useState(0);
  const [quotaOrigin, setQuotaOrigin] = useState(apiBase);
  const [quotaFeedback, setQuotaFeedback] = useState<{ apiBase: string; message: string; failed: boolean } | null>(null);
  const failedQuotaTarget = useRef<{ apiBase: string; identity: string; enabled: boolean } | null>(null);
  const quotaCurrent = quotaState?.apiBase === apiBase && quotaState.revision === quotaReadRevision ? quotaState : null;
  const quotaAutoRefreshSettings = quotaCurrent?.settings ?? null;
  const quotaLoadError = quotaCurrent?.error ?? false;
  const quotaAutoRefreshBusy = quotaBusyScope === apiBase;
  // Adjust the snapshot at the prop boundary, not in an effect: returning to a
  // previously visited proxy must not revive its old settings before the new GET.
  if (quotaOrigin !== apiBase) {
    setQuotaOrigin(apiBase);
    setQuotaReadRevision(value => value + 1);
    setQuotaState(null);
    setQuotaBusyScope(null);
    setQuotaFeedback(null);
  }
  const resetForTarget = () => {
    setQuotaReadRevision(value => value + 1);
    setQuotaState(null);
    setQuotaBusyScope(null);
    setQuotaFeedback(null);
  };

  const toggleQuotaAutoRefresh = async (enabled: boolean) => {
    const scope = quotaScopeRef.current;
    if (quotaMutationRef.current || !scope || scope.signal.aborted || quotaAutoRefreshSettings === null || loadState !== "ready") return;
    // The write belongs to the target this render read the settings from. A relay keeps
    // the same apiBase across a re-pair, so only the capture can tell A from B.
    const capture = { ...renderCapture };
    const pending = createBoundedFetch(30_000);
    quotaMutationRef.current = pending;
    quotaAutoRefreshMutationRevisionRef.current += 1;
    const current = () => quotaScopeRef.current === scope && !scope.signal.aborted
      && isApiTargetCaptureCurrent(capture);
    const windows = quotaActivationWindows(accounts, quotaAutoRefreshSettings);
    setQuotaBusyScope(apiBase);
    setQuotaFeedback(null);
    let failed = false;
    try {
      for (const target of windows) {
        // Missing quota can be transient. ON must not revoke an existing opt-in;
        // only an explicit OFF action clears flags for unavailable windows.
        if (enabled && !target.available) continue;
        const requested = enabled;
        if (target.enabled === requested) continue;
        if (!current()) return;
        if (pending.signal.aborted) { failed = true; break; }
        try {
          // Ordered field-patches to shared settings; stop unsent writes on proxy
          // changes. Parallel dispatch would spend the rest of the batch before
          // cancellation can take effect (covered by the deferred-write test).
          // react-doctor-disable-next-line react-doctor/async-await-in-loop -- intentional sequential settings mutations
          const response = await targetFetch(capture, `${capture.apiBase}/api/settings`, {
            method: "PUT", headers: { "content-type": "application/json" }, signal: pending.signal,
            body: JSON.stringify({ codexQuotaAutoRefresh: { id: target.id, window: target.window, enabled: requested } }),
          });
          if (!response.ok) throw new Error("save");
        } catch { failed = true; }
      }
      if (!current()) return;
      // Granular writes can partially commit (including a lost response). Read back
      // the authoritative map; never claim that a failed batch rolled back.
      pending.clear();
      const read = createBoundedFetch(15_000);
      quotaMutationRef.current = read;
      try {
        const response = await targetFetch(capture, `${capture.apiBase}/api/settings`, { signal: read.signal });
        if (!response.ok) throw new Error("read");
        const saved = readQuotaActivationSettings(await response.json());
        if (!current()) return;
        failed ||= windows.some(target => (!enabled || target.available)
          && (saved[target.id]?.[target.window] === true) !== enabled);
        setQuotaState({ apiBase, revision: quotaReadRevision, settings: saved, error: false });
      } catch {
        if (!current()) return;
        failed = true;
        setQuotaState({ apiBase, revision: quotaReadRevision, settings: null, error: true });
      } finally { read.clear(); }
      if (!current()) return;
      failedQuotaTarget.current = failed ? { apiBase, identity: targetIdentity, enabled } : null;
      setQuotaFeedback({ apiBase, message: t(failed ? "codexAuth.quotaAutoRefreshPartial" : "codexAuth.quotaAutoRefreshUpdated"), failed });
    } finally {
      pending.clear();
      if (current()) {
        quotaMutationRef.current = null;
        setQuotaBusyScope(null);
      }
    }
  };

  useEffect(() => {
    // The credits hook shares the parsed settings GET above; this scope still
    // owns teardown for the quota activation writes and their reconciliation.
    const abort = new AbortController();
    quotaScopeRef.current = abort;
    return () => {
      abort.abort();
      quotaMutationRef.current?.controller.abort();
      quotaMutationRef.current?.clear();
      quotaMutationRef.current = null;
    };
  }, [apiBase, quotaReadRevision]);

  /** Feeds the credits hook's settings GET into this hook's snapshot. */
  const onRead = (read: Promise<unknown>, signal: AbortSignal) => {
    const mutationRevision = quotaAutoRefreshMutationRevisionRef.current;
    read.then(payload => {
      if (signal.aborted || quotaAutoRefreshMutationRevisionRef.current !== mutationRevision) return;
      setQuotaState({ apiBase, revision: quotaReadRevision, settings: readQuotaActivationSettings(payload), error: false });
      setQuotaBusyScope(null);
    }).catch(() => {
      if (signal.aborted || quotaAutoRefreshMutationRevisionRef.current !== mutationRevision) return;
      setQuotaState({ apiBase, revision: quotaReadRevision, settings: null, error: true });
      setQuotaBusyScope(null);
    });
  };

  const retry = () => {
    if (quotaLoadError || quotaAutoRefreshSettings === null || loadState !== "ready") {
      setQuotaReadRevision(value => value + 1);
      void load();
    } else if (failedQuotaTarget.current?.identity === targetIdentity) {
      void toggleQuotaAutoRefresh(failedQuotaTarget.current.enabled);
    }
  };

  return {
    settings: quotaAutoRefreshSettings, loadError: quotaLoadError, busy: quotaAutoRefreshBusy,
    feedback: quotaFeedback?.apiBase === apiBase ? quotaFeedback : null,
    readRevision: quotaReadRevision, onRead, toggle: toggleQuotaAutoRefresh, retry, resetForTarget,
  };
}
