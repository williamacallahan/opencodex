import { useEffect, useRef } from "react";
import { IconX } from "../icons";
import { StatusPill } from "../components/v2-logs/status-pill";
import { ProtocolTracePanel } from "../components/protocols/ProtocolTracePanel";
import type { TFn } from "../i18n/shared";
import type { statusCodeInfo } from "../status-codes";
import { classifyRequestOutcome } from "../../../src/usage/request-outcome";
import { failureSummary } from "./logs-failure-summary";
import { outcomeKey, type LogEntry } from "./logs-entry";
import {
  LogDetailAttemptsSection,
  LogDetailBasicSection,
  LogDetailCostSection,
  LogDetailPerformanceSection,
  LogDetailRouteSection,
  LogDetailUsageSection,
} from "./logs-detail-sections";

function useModalDialog(open: boolean) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);
  return ref;
}

export function LogDetailDialog({
  detail, detailInfo, localeCode, localeTag, serverTimeZone, t, onClose, onFilterConversation,
}: {
  detail: LogEntry;
  detailInfo: ReturnType<typeof statusCodeInfo> | null;
  localeCode: string;
  localeTag?: string;
  serverTimeZone?: string;
  t: TFn;
  onClose: () => void;
  onFilterConversation?: (conversationId: string) => void;
}) {
  const dialogRef = useModalDialog(true);
  const summary = failureSummary(detail, detailInfo, t);

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby="log-detail-title"
      onCancel={e => { e.preventDefault(); onClose(); }}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card log-detail-card" onClick={event => event.stopPropagation()} role="document">
        <div className="modal-head">
          <h3 id="log-detail-title" className="flex min-w-0 flex-wrap items-center gap-2.5">
            <StatusPill status={detail.status} outcome={classifyRequestOutcome(detail)} label={t(outcomeKey(detail))} announce={false} className="h-6 text-[13px]" />
            {summary.label && <span className="logs-detail-info m-0">{summary.label}</span>}
          </h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t("common.cancel")}><IconX /></button>
        </div>
        {summary.description && <p className="modal-desc">{summary.description}</p>}

        <LogDetailBasicSection
          detail={detail}
          summary={summary}
          localeTag={localeTag}
          serverTimeZone={serverTimeZone}
          t={t}
          onFilterConversation={onFilterConversation}
        />
        <LogDetailRouteSection detail={detail} t={t} />

        <ProtocolTracePanel trace={detail.protocolTrace} t={t} />

        <LogDetailPerformanceSection detail={detail} localeTag={localeTag} t={t} />
        <LogDetailCostSection detail={detail} localeTag={localeTag} t={t} />
        <LogDetailAttemptsSection detail={detail} localeTag={localeTag} t={t} />
        <LogDetailUsageSection detail={detail} localeCode={localeCode} t={t} />

        <details className="log-detail-raw">
          <summary>{t("logs.detailRaw")}</summary>
          <pre className="log-detail-json">{JSON.stringify(detail, null, 2)}</pre>
        </details>
      </div>
    </dialog>
  );
}
