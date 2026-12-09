import { useCallback, useEffect, useReducer, useRef, useState, type ReactElement } from "react";
import { LinkApiError, requestLinkJson, waitForChildRuntime, type ChildRestartWaitDeps, type LinkRowWire } from "../remote-link-api";
import { IconRefresh } from "../icons";
import { type TKey, useT } from "../i18n/shared";
import { isStandaloneRuntime, standaloneApiTargets } from "../api-targets";
import { ConnectPairingForm } from "../connect-pairing";
import FallbackPanel from "../components/FallbackPanel";
import { Button } from "@/components/ui-v2/button";
import { Banner, PageHeader } from "../components/v2-startup/primitives";
import { LinkIntro } from "../components/v2-startup/remote-link-parts";
import { RemoteLinkDisconnectDialog } from "./RemoteLinkDialogs";
import { RemoteLinkDiagnostics } from "./RemoteLinkDiagnostics";
import { RemoteLinkSheet, type LinkActionErrorView } from "./RemoteLinkSheet";
import type { ChildOp } from "../remote-link-child-ops-api";
import { ChildPolicyPanel } from "./RemoteLinkChildActions";
import RemoteLinkListPanel from "./RemoteLinkListPanel";
import RemoteLinkRoleSelect from "./RemoteLinkRoleSelect";
import { JOIN_DENIED_TKEY, errorKey, type RemoteLinkRole } from "./remote-link-model";
import { INITIAL_REMOTE_LINK_STATE, remoteLinkReducer } from "./remote-link-state";
import { useRemoteLinkChildJobs } from "./use-remote-link-child-jobs";
import { useRemoteLinkSetup } from "./use-remote-link-setup";
import { useRemoteLinkStatus } from "./use-remote-link-status";
import "../styles-remote-link.css";

export interface RemoteLinkProps {
  apiBase: string;
  /** Base for this computer's own diagnostics; on a connected Child the machine plane, never the Home relay. */
  diagnosticsApiBase?: string;
  sessionReady: boolean;
  pairingRecoveryAvailable?: boolean;
  onRequestPairing?: () => void;
  workspaceAvailable?: boolean;
  onOpenWorkspace?: () => void;
  /** Called once the Child runtime answers after a join; the page reloads as that runtime. */
  onChildReady?: () => void;
  /** Test seam for the restart wait (fetch, clock, sleep). A caller passes one stable object. */
  restartWait?: Omit<ChildRestartWaitDeps, "onSlow">;
}

// The served document carries the runtime role and a fresh session, so only a reload makes the
// dashboard the Child's.
function reloadDashboard(): void { window.location.reload(); }

export default function RemoteLink({ apiBase, diagnosticsApiBase = apiBase, sessionReady, pairingRecoveryAvailable = false, onRequestPairing, workspaceAvailable = false, onOpenWorkspace, onChildReady = reloadDashboard, restartWait }: RemoteLinkProps): ReactElement {
  const t = useT();
  const [state, dispatch] = useReducer(remoteLinkReducer, INITIAL_REMOTE_LINK_STATE);
  const { uiState, status, statusError, statusAuthorizationFailed, sheetOpen, discovery, candidates, alias, probe, confirmation, checkedFingerprint, busy, actionError, failedAction } = state;
  const [role, setRole] = useState<RemoteLinkRole>("home");
  // Revision 6: child operations and the policy save never enter `busy`, which RemoteLinkSheet types as a closed union.
  const [childOpBusy, setChildOpBusy] = useState<{ linkId: string | "all"; op: ChildOp } | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  // Bumped by the page Refresh so the policy panel re-reads alongside the status; a poll never bumps it.
  const [policyReload, setPolicyReload] = useState(0);
  const [confirming, setConfirming] = useState<{ row: LinkRowWire; force: boolean } | null>(null);
  const [purgeOnDisconnect, setPurgeOnDisconnect] = useState(false);
  const [forceError, setForceError] = useState<TKey | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDialogElement>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const disconnectTriggerRef = useRef<HTMLButtonElement | null>(null);
  // The standalone's pid before the join; the Child runtime that replaces it has another one.
  const restartPidRef = useRef<number | null>(null);
  const [restartSlow, setRestartSlow] = useState(false);
  const pairingRecoveryAction = pairingRecoveryAvailable && onRequestPairing && (!sessionReady || statusAuthorizationFailed)
    ? <button type="button" className="link-btn" onClick={onRequestPairing}>{t("connection.pairing.title")}</button>
    : null;

  const { refreshStatus, abortStatusRequest, restartingRef } = useRemoteLinkStatus(apiBase, sessionReady, failedAction !== null, dispatch);
  const standaloneRuntime = isStandaloneRuntime();
  // The server offers the join to this dashboard session only on a standalone runtime that runs
  // on its configured port, the one port the Child runtime can restart on.
  const childSelectable = standaloneRuntime && status?.joinAvailable === true;
  const { closeSheet, loadCandidates, openSheet, runProbe, confirmHost, applyLink, joinLink, retryFailedAction } = useRemoteLinkSetup({
    apiBase, state, role, childSelectable, dispatch, refreshStatus, abortStatusRequest, restartingRef, restartPidRef,
    onRestartWaiting: () => setRestartSlow(false),
  });
  const { childJobs, heldLinks, trackJob, finishJob, updateJob } = useRemoteLinkChildJobs(apiBase, status, refreshStatus);
  const setActionError = useCallback((error: LinkActionErrorView | null) => dispatch({ type: "action-error-set", error }), []);

  useEffect(() => {
    if (uiState !== "restart-waiting") return;
    const controller = new AbortController();
    // The wait keeps checking past the slow notice, so a late Child still brings the page back.
    void waitForChildRuntime(apiBase, restartPidRef.current, controller.signal, { ...restartWait, onSlow: () => setRestartSlow(true) }).then(outcome => {
      if (outcome === "ready") onChildReady();
    });
    return () => controller.abort();
  }, [apiBase, onChildReady, restartWait, uiState]);

  useEffect(() => {
    if (!sheetOpen) {
      const wasOpen = sheetRef.current?.open;
      sheetRef.current?.close?.();
      if (wasOpen) addButtonRef.current?.focus();
      return;
    }
    const dialog = sheetRef.current;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
    }
    const timer = window.setTimeout(() => dialog?.querySelector<HTMLElement>("input, button")?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [sheetOpen]);

  useEffect(() => {
    const dialog = confirmRef.current;
    if (!confirming) { dialog?.close?.(); return; }
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
    }
  }, [confirming]);

  const joinDeniedKey = status?.joinDenied ? JOIN_DENIED_TKEY[status.joinDenied] : "remoteLink.joinDenied.unavailable";
  // Offer code entry only after the operator opens link setup, and only on the
  // literal same-origin loopback transport accepted by the standalone mint.
  const localPairingTarget = standaloneApiTargets(apiBase).shared;
  const canPairLocally = standaloneRuntime && window.location.protocol === "http:"
    && ["127.0.0.1", "[::1]"].includes(window.location.hostname)
    && localPairingTarget.serverOrigin === window.location.origin;

  const closeConfirmation = () => {
    setConfirming(null);
    setPurgeOnDisconnect(false);
    setForceError(null);
    window.setTimeout(() => disconnectTriggerRef.current?.focus(), 0);
  };

  const removeLink = async () => {
    if (!confirming) return;
    const pending = confirming;
    dispatch({ type: "busy-set", busy: "remove" }); setForceError(null);
    const deleteInit: RequestInit = pending.force
      ? { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ force: true }) }
      : purgeOnDisconnect && pending.row.childKind === "ephemeral"
        ? { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ purge: true }) }
        : { method: "DELETE" };
    try { await requestLinkJson<{ linkId: string }>(apiBase, `/api/link/${encodeURIComponent(pending.row.id)}`, deleteInit); closeConfirmation(); await refreshStatus(); }
    catch (error) {
      if (!pending.force && error instanceof LinkApiError && error.code === "remote_disconnect_failed") setConfirming({ row: pending.row, force: true });
      else setForceError(errorKey(error));
    }
    finally { dispatch({ type: "busy-set", busy: null }); }
  };

  const statusRows = status?.links ?? [];
  // A machine that chose Home but has no link yet still reports standalone; the panel follows the
  // operator's choice so the heading does not contradict the action in front of them.
  const choseHome = role === "home" && (uiState === "adding-child" || uiState === "confirming-host" || uiState === "applying");
  const roleLabel: TKey = status?.role === "home" || choseHome ? "remoteLink.role.home" : status?.role === "child" ? "remoteLink.role.child" : "remoteLink.role.standalone";
  const primaryActionDisabled = role === "child" && !childSelectable;

  const refreshButton = <Button variant="ghost" size="sm" onClick={() => { setPolicyReload(value => value + 1); void refreshStatus(); }} disabled={busy !== null}><IconRefresh />{t("link.refresh")}</Button>;
  if (!sessionReady) return (
    <div className="remote-link-page flex min-w-0 flex-col gap-5 font-sans text-fg">
      <PageHeader title={t("link.title")} subtitle={t("link.subtitle")} />
      <Banner tone="warn" action={pairingRecoveryAction}>{t("link.sessionRequired")}</Banner>
    </div>
  );

  const childHome = role === "child" && standaloneRuntime;
  const showLinks = uiState === "connected" || uiState === "reconnecting" || uiState === "failed" || uiState === "restart-waiting" || status?.role === "child" || statusRows.length > 0 || uiState === "adding-child" || uiState === "confirming-host" || uiState === "applying" || uiState === "joining";
  // Child badges, actions, the bulk bar and the policy panel exist only for a Home that reports a `child` block.
  const showChildOps = status?.role === "home" && statusRows.some(row => row.child);
  const showStatusMessage = !sheetOpen && (uiState === "reconnecting" || (uiState === "failed" && ((failedAction !== null && actionError?.key !== "remoteLink.error.join_restart_failed") || statusRows.some(row => row.state === "failed"))));

  return (
    <div className="remote-link-page flex min-w-0 flex-col gap-5 font-sans text-fg">
      <PageHeader title={t("link.title")} subtitle={t("link.subtitle")} actions={refreshButton} />
      {workspaceAvailable && (
        <Banner tone="info" className="remote-link-workspace-card" action={<Button variant="outline" size="sm" onClick={onOpenWorkspace ?? (() => { window.location.hash = "remote-workspace"; })}>{t("remoteLink.workspaceMoved.open")}</Button>}>
          <strong className="font-semibold">{t("remoteLink.workspaceMoved.title")}</strong>{" "}<span className="text-fg-muted">{t("remoteLink.workspaceMoved.body")}</span>
        </Banner>
      )}
      {statusError && <Banner tone="err" action={pairingRecoveryAction}><span className="remote-link-error">{t(statusError)}</span></Banner>}

      {statusRows.length === 0 && uiState === "off" && <LinkIntro onTurnOn={() => dispatch({ type: "ui-set", uiState: "role-select" })} />}

      {uiState === "role-select" && (
        <RemoteLinkRoleSelect
          role={role}
          childSelectable={childSelectable}
          standaloneRuntime={standaloneRuntime}
          status={status}
          joinDeniedKey={joinDeniedKey}
          continueDisabled={primaryActionDisabled || status?.role === "child"}
          onRoleChange={setRole}
          onTurnOff={() => dispatch({ type: "ui-set", uiState: "off" })}
          onOpenSheet={() => void openSheet()}
        />
      )}
      {uiState === "role-select" && canPairLocally && status?.joinAvailable === false && status.joinDenied === "pairing_required" && (
        <ConnectPairingForm local target={localPairingTarget} onConnected={() => { void refreshStatus(); }} />
      )}

      {showLinks && (
        <RemoteLinkListPanel
          apiBase={apiBase}
          childHome={childHome}
          uiState={uiState}
          roleLabel={roleLabel}
          addButtonRef={addButtonRef}
          busy={busy}
          status={status}
          showChildOps={showChildOps}
          childJobs={childJobs}
          childOpBusy={childOpBusy}
          heldLinks={heldLinks}
          restartSlow={restartSlow}
          showStatusMessage={showStatusMessage}
          sheetOpen={sheetOpen}
          actionError={actionError}
          onOpenSheet={() => void openSheet()}
          onTrackJob={trackJob}
          onFinishJob={finishJob}
          onUpdateJob={updateJob}
          onActionError={setActionError}
          onChildOpBusy={setChildOpBusy}
          onDisconnect={(row, trigger) => { disconnectTriggerRef.current = trigger; setPurgeOnDisconnect(false); setConfirming({ row, force: false }); }}
          onRetry={retryFailedAction}
        />
      )}
      {showChildOps && <ChildPolicyPanel apiBase={apiBase} busy={policyBusy} reloadSignal={policyReload} onBusy={setPolicyBusy} onError={setActionError} />}
      {(status?.role === "child" || statusRows.length > 0) && <FallbackPanel apiBase={apiBase} section="devices" readOnly={status?.role === "child"} />}
      <RemoteLinkDiagnostics apiBase={diagnosticsApiBase} />

      <RemoteLinkSheet
        sheetRef={sheetRef}
        role={role}
        standaloneRuntime={standaloneRuntime}
        childSelectable={childSelectable}
        discovery={discovery}
        candidates={candidates}
        alias={alias}
        onAliasChange={value => dispatch({ type: "alias-set", alias: value })}
        probe={probe}
        checkedFingerprint={checkedFingerprint}
        onCheckedFingerprintChange={checked => dispatch({ type: "fingerprint-checked", checked })}
        confirmation={confirmation}
        busy={busy}
        sheetOpen={sheetOpen}
        actionError={actionError}
        failedAction={failedAction}
        onClose={closeSheet}
        onRescan={() => void loadCandidates()}
        onProbe={() => void runProbe()}
        onConfirmHost={() => void confirmHost()}
        onApplyLink={() => void applyLink()}
        onJoinLink={() => void joinLink()}
        onRetryFailedAction={retryFailedAction}
      />

      <RemoteLinkDisconnectDialog
        confirmRef={confirmRef}
        confirming={confirming}
        purge={purgeOnDisconnect}
        onPurgeChange={setPurgeOnDisconnect}
        forceError={forceError}
        busy={busy === "remove"}
        onClose={closeConfirmation}
        onConfirm={() => void removeLink()}
      />
    </div>
  );
}
