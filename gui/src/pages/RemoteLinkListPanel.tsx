import type { ReactElement, RefObject } from "react";
import { IconPlus, IconTrash } from "../icons";
import { useT, type TKey } from "../i18n/shared";
import type { LinkRowWire, RemoteLinkStatusWire } from "../remote-link-api";
import { Button } from "@/components/ui-v2/button";
import { Banner, StateBadge } from "../components/v2-startup/primitives";
import { LinkStatus, Monogram } from "../components/v2-startup/remote-link-parts";
import { LinkErrorNotice, type LinkActionErrorView } from "./RemoteLinkSheet";
import type { ChildJobView, ChildOp } from "../remote-link-child-ops-api";
import { ChildBulkBar, ChildJobProgress, ChildRowActions, ChildRowBadges } from "./RemoteLinkChildActions";
import { REASON_TKEY, STATUS_LABEL, paritySynced, type RemoteLinkBusy, type RemoteLinkUiState } from "./remote-link-model";

/** The linked machines: one row each with status, child actions, and Disconnect. */
export default function RemoteLinkListPanel({
  apiBase,
  childHome,
  uiState,
  roleLabel,
  addButtonRef,
  busy,
  status,
  showChildOps,
  childJobs,
  childOpBusy,
  heldLinks,
  restartSlow,
  showStatusMessage,
  sheetOpen,
  actionError,
  onOpenSheet,
  onTrackJob,
  onFinishJob,
  onUpdateJob,
  onActionError,
  onChildOpBusy,
  onDisconnect,
  onRetry,
}: {
  apiBase: string;
  childHome: boolean;
  uiState: RemoteLinkUiState;
  roleLabel: TKey;
  addButtonRef: RefObject<HTMLButtonElement | null>;
  busy: RemoteLinkBusy;
  status: RemoteLinkStatusWire | null;
  showChildOps: boolean;
  childJobs: ChildJobView[];
  childOpBusy: { linkId: string | "all"; op: ChildOp } | null;
  heldLinks: ReadonlySet<string>;
  restartSlow: boolean;
  showStatusMessage: boolean;
  sheetOpen: boolean;
  actionError: LinkActionErrorView | null;
  onOpenSheet: () => void;
  onTrackJob: (job: ChildJobView) => void;
  onFinishJob: (jobId: string) => void;
  onUpdateJob: (job: ChildJobView) => void;
  onActionError: (error: LinkActionErrorView | null) => void;
  onChildOpBusy: (running: { linkId: string | "all"; op: ChildOp } | null) => void;
  onDisconnect: (row: LinkRowWire, trigger: HTMLButtonElement) => void;
  onRetry: () => void;
}): ReactElement {
  const t = useT();
  const statusRows = status?.links ?? [];
  return (
    <section className="remote-link-panel flex min-w-0 flex-col rounded-[12px] bg-surface p-1 ring-1 ring-line" aria-labelledby="remote-link-list-title">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 id="remote-link-list-title" className="m-0 text-[15px] leading-6 font-semibold tracking-[-0.01em]">{childHome ? t("remoteLink.findHome.title") : t("link.children")}</h3>
          <span className="text-[13px] leading-5 text-fg-muted">{uiState === "restart-waiting" ? t("remoteLink.restart.waiting") : t(roleLabel)}</span>
        </div>
        <Button ref={addButtonRef} variant="primary" size="sm" onClick={onOpenSheet} disabled={busy !== null || uiState === "applying" || uiState === "joining" || uiState === "restart-waiting" || status?.role === "child"}>
          <IconPlus />{childHome ? t("remoteLink.findHome.action") : t("link.addChild")}
        </Button>
      </div>
      <div className="flex min-w-0 flex-col rounded-[8px] bg-bg ring-1 ring-line">
        {showChildOps && (
          <>
            <ChildBulkBar apiBase={apiBase} rows={statusRows} onJob={onTrackJob} onError={onActionError} onRun={onChildOpBusy} />
            {childJobs.map(job => <ChildJobProgress key={job.jobId} apiBase={apiBase} job={job} onDone={() => onFinishJob(job.jobId)} onJobUpdate={onUpdateJob} />)}
          </>
        )}
        {uiState === "restart-waiting" ? (
          <div className="remote-link-restart flex flex-col gap-1.5 px-4 py-4" aria-live="polite">
            <strong className="text-[14px] font-semibold">{t("remoteLink.restart.title")}</strong>
            <p className="m-0 text-[13px] leading-5 text-fg-muted">{t("remoteLink.restart.body")}</p>
            {restartSlow && <Banner tone="warn" className="mt-1">{t("remoteLink.restart.slow")}</Banner>}
          </div>
        ) : status?.role === "child" ? (
          <ul className="remote-link-children m-0 list-none p-0" aria-live="polite">
            <li className="remote-link-row flex min-w-0 items-center gap-3 px-4 py-3">
              <Monogram name={status.child?.alias ?? t("remoteLink.role.child")} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-[14px] font-semibold">{status.child?.alias ?? t("remoteLink.role.child")}</span>
                {status.child && <LinkStatus state={status.child.state}>{t(STATUS_LABEL[status.child.state])}</LinkStatus>}
              </div>
            </li>
          </ul>
        ) : statusRows.length > 0 ? (
          <ul className="remote-link-children m-0 flex list-none flex-col divide-y divide-line p-0" aria-live="polite">
            {statusRows.map(row => {
              const synced = paritySynced(status?.homeCodexSettingsDigest ?? null, row.appliedCodexSettingsDigest ?? null);
              return (
                <li className="remote-link-row flex min-w-0 items-center gap-3 px-4 py-3" key={row.id}>
                  <Monogram name={row.alias} />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="truncate text-[14px] font-semibold">{row.alias}</span>
                      {row.childKind && <StateBadge tone={row.childKind === "ephemeral" ? "ok" : "neutral"}>{t(row.childKind === "ephemeral" ? "remoteLink.badge.ephemeral" : "remoteLink.badge.full")}</StateBadge>}
                      {synced !== null && <StateBadge tone={synced ? "ok" : "warn"}>{t(synced ? "remoteLink.parity.synced" : "remoteLink.parity.outdated")}</StateBadge>}
                      {row.child && <ChildRowBadges row={row.child} />}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] leading-5 text-fg-muted">
                      <LinkStatus state={row.state}>{t(STATUS_LABEL[row.state])}</LinkStatus>
                      <span>{row.direction === "hub-initiated" ? t("remoteLink.direction.hub") : t("remoteLink.direction.client")}</span>
                      {row.reason && <span className="remote-link-error text-danger">{row.reason in REASON_TKEY ? t(REASON_TKEY[row.reason]) : <>{t("remoteLink.reason.generic")} <code className="font-mono">{row.reason}</code></>}</span>}
                    </div>
                  </div>
                  {row.child && row.direction === "hub-initiated" && (
                    <ChildRowActions apiBase={apiBase} link={row} disabled={childOpBusy !== null || heldLinks.has(row.id)}
                      onJob={onTrackJob} onError={onActionError} onDialog={open => onChildOpBusy(open ? { linkId: row.id, op: "observe" } : null)}
                      onRun={onChildOpBusy} />
                  )}
                  <Button variant="ghost" size="sm" className="hover:bg-danger-soft hover:text-danger" onClick={event => onDisconnect(row, event.currentTarget)} disabled={busy !== null || row.child?.activeJob != null || heldLinks.has(row.id)} title={row.child?.activeJob || heldLinks.has(row.id) ? t("remoteLink.child.disconnectBlocked") : undefined}>
                    <IconTrash />{t("link.disconnect")}
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="m-0 px-4 py-6 text-center text-[13px] text-fg-muted">{t(childHome ? "remoteLink.findHome.empty" : "link.noChildren")}</p>
        )}
      </div>
      {(showStatusMessage || uiState === "joining" || (!sheetOpen && actionError)) && (
        <div className="flex flex-col gap-2 px-3 py-2.5">
          {showStatusMessage && (
            <div className="remote-link-status-message flex items-center justify-between gap-3" aria-live="polite">
              <LinkStatus state={uiState === "failed" ? "failed" : "reconnecting"}>{t(STATUS_LABEL[uiState === "failed" ? "failed" : "reconnecting"])}</LinkStatus>
              <Button variant="outline" size="sm" onClick={onRetry} disabled={busy !== null}>{t("link.retry")}</Button>
            </div>
          )}
          {uiState === "joining" && <p className="m-0 text-[13px] text-fg-muted" aria-live="polite">{t("remoteLink.joining")}</p>}
          {!sheetOpen && actionError && <LinkErrorNotice error={actionError} />}
        </div>
      )}
    </section>
  );
}
