import { useCallback, useRef, type Dispatch, type MutableRefObject } from "react";
import { parseRemoteLinkConfirmation, readRuntimeHealth, requestLinkJson, type RemoteLinkStatusWire } from "../remote-link-api";
import { linkActionError, parseCandidates, parseProbe, type LinkAttempt, type RemoteLinkRole } from "./remote-link-model";
import type { RemoteLinkAction, RemoteLinkState } from "./remote-link-state";

interface RemoteLinkSetupContext {
  apiBase: string;
  state: RemoteLinkState;
  role: RemoteLinkRole;
  childSelectable: boolean;
  dispatch: Dispatch<RemoteLinkAction>;
  refreshStatus: () => Promise<void>;
  abortStatusRequest: () => void;
  restartingRef: MutableRefObject<boolean>;
  /** The standalone's pid before the join; the Child runtime that replaces it has another one. */
  restartPidRef: MutableRefObject<number | null>;
  onRestartWaiting: () => void;
}

/** The add-a-link flow: discover candidates, probe the host, confirm its key, then apply or join. */
export function useRemoteLinkSetup({
  apiBase, state, role, childSelectable, dispatch, refreshStatus, abortStatusRequest, restartingRef, restartPidRef, onRestartWaiting,
}: RemoteLinkSetupContext) {
  const { alias, probe, confirmation, checkedFingerprint, failedAction } = state;
  const status: RemoteLinkStatusWire | null = state.status;
  const linkAttemptRef = useRef<LinkAttempt | null>(null);
  const linkAttemptSequenceRef = useRef(0);

  const startLinkAttempt = useCallback((): LinkAttempt => {
    linkAttemptRef.current?.controller.abort();
    const attempt = { controller: new AbortController(), sequence: ++linkAttemptSequenceRef.current };
    linkAttemptRef.current = attempt;
    return attempt;
  }, []);

  const cancelLinkAttempt = useCallback(() => {
    linkAttemptSequenceRef.current += 1;
    linkAttemptRef.current?.controller.abort();
    linkAttemptRef.current = null;
  }, []);

  const isCurrentLinkAttempt = (attempt: LinkAttempt): boolean => linkAttemptRef.current?.sequence === attempt.sequence && !attempt.controller.signal.aborted;

  // Cancelling the sheet abandons the attempt, so late responses cannot recreate its state.
  const closeSheet = () => { cancelLinkAttempt(); dispatch({ type: "sheet-closed" }); };

  const loadCandidates = async () => {
    const attempt = startLinkAttempt();
    dispatch({ type: "candidates-loading" });
    try {
      const result = await requestLinkJson<unknown>(apiBase, "/api/link/candidates", { signal: attempt.controller.signal });
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "candidates-loaded", candidates: parseCandidates(result) });
    } catch (error) {
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "candidates-failed", error: linkActionError(error) });
    } finally {
      if (isCurrentLinkAttempt(attempt)) dispatch({ type: "busy-set", busy: null });
    }
  };
  const openSheet = async () => {
    dispatch({ type: "sheet-opened" });
    await loadCandidates();
  };
  const runProbe = async (requestedAlias = alias.trim(), attempt = linkAttemptRef.current ?? startLinkAttempt()) => {
    const value = requestedAlias.trim();
    if (!value) return;
    dispatch({ type: "probe-started" });
    try {
      const result = await requestLinkJson<unknown>(apiBase, "/api/link/probe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ alias: value }), signal: attempt.controller.signal });
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "probe-loaded", probe: parseProbe(result) });
    } catch (error) {
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "action-failed", error: linkActionError(error), failedAction: { phase: "probe", alias: value } });
    } finally {
      if (isCurrentLinkAttempt(attempt)) dispatch({ type: "busy-set", busy: null });
    }
  };
  const confirmHost = async () => {
    if (!probe || !checkedFingerprint) return;
    const attempt = linkAttemptRef.current;
    if (!attempt) return;
    dispatch({ type: "confirm-started" });
    const confirmBody = role === "home"
      ? { alias: probe.alias, fingerprint: probe.fingerprint, allowMissing: true }
      : { alias: probe.alias, fingerprint: probe.fingerprint };
    try {
      const result = await requestLinkJson<unknown>(apiBase, "/api/link/confirm-host", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(confirmBody), signal: attempt.controller.signal });
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "confirmed", confirmation: parseRemoteLinkConfirmation(result) });
    } catch (error) {
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "action-failed", error: linkActionError(error) });
    } finally {
      if (isCurrentLinkAttempt(attempt)) dispatch({ type: "busy-set", busy: null });
    }
  };
  const applyLink = async (attempt = linkAttemptRef.current) => {
    const confirmed = confirmation;
    if (!confirmed || !attempt) return;
    dispatch({ type: "apply-started" });
    const applyBody = confirmed.runtimeKind === "missing" ? { alias: confirmed.alias, plant: true } : { alias: confirmed.alias };
    try {
      await requestLinkJson<{ linkId: string }>(apiBase, "/api/link/apply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(applyBody), signal: attempt.controller.signal });
      if (!isCurrentLinkAttempt(attempt)) return;
      closeSheet();
      void refreshStatus();
    } catch (error) {
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "action-failed", error: linkActionError(error), failedAction: { phase: "apply", alias: confirmed.alias } });
    } finally {
      if (isCurrentLinkAttempt(attempt)) dispatch({ type: "busy-set", busy: null });
    }
  };

  const joinLink = async (requestedAlias = confirmation?.alias, attempt = linkAttemptRef.current ?? startLinkAttempt()) => {
    const value = requestedAlias?.trim();
    if (!value || !childSelectable) return;
    dispatch({ type: "join-started" });
    try {
      // The pid before the restart, so the wait below reloads only onto the new Child runtime.
      restartPidRef.current = (await readRuntimeHealth(apiBase, attempt.controller.signal))?.pid ?? null;
      if (!isCurrentLinkAttempt(attempt)) return;
      await requestLinkJson<{ linkId: string; alias: string; restarting: true }>(apiBase, "/api/link/join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ alias: value }), signal: attempt.controller.signal });
      if (!isCurrentLinkAttempt(attempt)) return;
      restartingRef.current = true;
      abortStatusRequest();
      closeSheet(); onRestartWaiting(); dispatch({ type: "ui-set", uiState: "restart-waiting" });
    } catch (error) {
      if (!isCurrentLinkAttempt(attempt)) return;
      dispatch({ type: "action-failed", error: linkActionError(error), failedAction: { phase: "join", alias: value } });
    } finally {
      if (isCurrentLinkAttempt(attempt)) dispatch({ type: "busy-set", busy: null });
    }
  };

  // Retry on a failed or reconnecting Home link restarts its tunnel now instead of only re-reading
  // status, which never changed a link the supervisor had given up on.
  const reconnectLinks = async () => {
    const rows = (status?.links ?? []).filter(row => row.direction === "hub-initiated" && (row.state === "failed" || row.state === "reconnecting"));
    if (rows.length === 0) { await refreshStatus(); return; }
    dispatch({ type: "reconnect-started" });
    try {
      const results = await Promise.allSettled(rows.map(row => requestLinkJson<{ linkId: string }>(apiBase, `/api/link/${encodeURIComponent(row.id)}/reconnect`, { method: "POST" })));
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected) dispatch({ type: "action-error-set", error: linkActionError(rejected.reason) });
    } finally {
      await refreshStatus();
      dispatch({ type: "busy-set", busy: null });
    }
  };

  const retryFailedAction = () => {
    if (!failedAction) { void reconnectLinks(); return; }
    const attempt = startLinkAttempt();
    if (failedAction.phase === "probe") { dispatch({ type: "alias-set", alias: failedAction.alias }); void runProbe(failedAction.alias, attempt); return; }
    if (failedAction.phase === "join") { void joinLink(failedAction.alias, attempt); return; }
    void applyLink(attempt);
  };

  return { cancelLinkAttempt, closeSheet, loadCandidates, openSheet, runProbe, confirmHost, applyLink, joinLink, retryFailedAction };
}
