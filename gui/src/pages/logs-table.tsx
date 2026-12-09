import { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { IconChevron } from "../icons";
import { formatProviderDisplayName } from "../provider-icons";
import { cn } from "@/lib/utils";
import { panelBody } from "../components/v2-logs/classes";
import { StatusPill } from "../components/v2-logs/status-pill";
import { ProtocolBadge } from "../components/protocols/ProtocolBadge";
import type { TFn } from "../i18n/shared";
import { classifyRequestOutcome } from "../../../src/usage/request-outcome";
import { LogTokensCell } from "./logs-token-cell";
import { LogsClientChip } from "./logs-client-chip";
import { LOGS_OPTIONAL_COLUMNS, type LogsOptionalColumn } from "./logs-columns";
import { decodeRateLabelKeys } from "./logs-decode-rate";
import { formatEstimatedUsd } from "./logs-cost-format";
import { modelTitle } from "./logs-model-title";
import { speedLabel } from "./logs-speed-label";
import { ServedModelLabel } from "./logs-served-model";
import { cacheSplit, isCursorUsageProvider, tokensTitle } from "./logs-token-title";
import {
  displayContextTokenTotal,
  displayTokenTotal,
  effortLabel,
  formatLogDateParts,
  formatTokPerSecond,
  outcomeKey,
  reasoningWireLabel,
  type LogEntry,
} from "./logs-entry";

type LogsColumnVisibility = Record<LogsOptionalColumn, boolean>;

interface LogsTableRowProps {
  log: LogEntry;
  index: number;
  measureRef: (node: Element | null) => void;
  columns: LogsColumnVisibility;
  locale: string;
  localeTag?: string;
  serverTimeZone?: string;
  t: TFn;
  onOpenDetail: (log: LogEntry) => void;
}

function LogsTableRow({
  log, index, measureRef, columns, locale, localeTag, serverTimeZone, t, onOpenDetail,
}: LogsTableRowProps) {
  const reasoningWire = reasoningWireLabel(log);
  const decodeRate = log.displayMetrics?.decodeTokPerSecond;
  const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
  const when = formatLogDateParts(log.timestamp, localeTag, serverTimeZone);
  const detailLabel = `${t("logs.details")}: ${log.requestId ?? log.status}`;

  return (
  <tr
       data-index={index}
    ref={measureRef}
    className="group cursor-pointer border-b border-line transition-colors last:border-b-0 hover:bg-accent-soft"
    onClick={event => {
      // Opens the detail like the button does; a drag that selected text is a copy, not a click.
      if ((event.target as HTMLElement).closest("button")) return;
      if (window.getSelection?.()?.toString()) return;
      onOpenDetail(log);
    }}
  >
    <td><LogsClientChip client={log.client} t={t} /></td>
    <td>
      <span className="flex flex-col leading-tight">
        <span className="font-mono text-[12.5px] whitespace-nowrap text-fg tabular-nums">{when.time}</span>
        <span className="mt-0.5 text-[11.5px] whitespace-nowrap text-fg-subtle tabular-nums">{when.date}</span>
      </span>
    </td>
    <td>
      <StatusPill status={log.status} outcome={classifyRequestOutcome(log)} label={t(outcomeKey(log))} />
    </td>
    <td title={modelTitle(log, t)}>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="text-fg-muted">{formatProviderDisplayName(log.provider, t)}</span>
          <span aria-hidden className="text-fg-subtle">·</span>
          <span className="min-w-0 font-mono text-[12.5px] break-words text-fg"><ServedModelLabel log={log} /></span>
          {log.shadowCallRewrittenFrom && (
            <span className="badge badge-muted whitespace-nowrap" title={t("logs.badge.interceptedHelperTitle")}>
              {t("logs.badge.interceptedHelper", { model: log.shadowCallRewrittenFrom })}
            </span>
          )}
          {speedLabel(log) && <span className="badge badge-amber">{speedLabel(log)}</span>}
          <ProtocolBadge trace={log.protocolTrace} t={t} />
        </span>
        <span className="log-reqid block max-w-full truncate font-mono text-[11.5px] text-fg-subtle" title={log.requestId}>{log.requestId ?? "-"}</span>
      </span>
    </td>
     {/* The wire field (reasoning_effort=high) stays in the title and the detail
         dialog; as a second line it repeated the label and, in mono, outgrew the
         column and painted over the next cell. */}
     {columns.effort && <td className="mono log-reasoning-cell" title={reasoningWire}>{effortLabel(log)}</td>}
     {columns.tokens && (
     <td className="text-right font-mono tabular-nums" title={tokensTitle(log, t)}>
       {(() => {
         const tokenTotal = displayContextTokenTotal(log);
         const { read, write } = cacheSplit(log);
         return tokenTotal !== undefined
           ? (
               <span className="logs-stack-end">
                 <LogTokensCell requestTotal={displayTokenTotal(log)} contextTotal={tokenTotal} usage={log.usage} estimated={log.usageStatus === "estimated"} locale={locale} />
                 {(log.usageStatus === "estimated" && read === undefined && write === undefined) && (
                   <span className="text-[11.5px] leading-tight text-fg-subtle">
                     {t(isCursorUsageProvider(log.provider) ? "logs.tokens.noCacheCursor" : "logs.tokens.noCache")}
                   </span>
                 )}
               </span>
             )
           : <span className="font-sans text-fg-subtle">{t(`logs.tokens.${log.usageStatus ?? "unreported"}`)}</span>;
       })()}
     </td>
     )}
     {columns.rate && (
     <td className="log-col-rate text-right font-mono tabular-nums">
       <span className="logs-stack-end max-w-full">
         <span>{formatTokPerSecond(log.displayMetrics?.tokPerSecond, localeTag)}</span>
         {/* #4038: decode rate stacked under the end-to-end rate it is easy to mistake
             for delivery speed. Only rendered when it actually resolved — a row whose
             decode window was too short shows the e2e rate alone rather than a blank. */}
         {decodeRate?.kind === "value" && (
           <span className="logs-stack-end logs-decode-rate max-w-full text-fg-subtle" title={t(decodeRateLabels.detail)}>
             <span>{formatTokPerSecond(decodeRate, localeTag)}</span>
             <span className="block max-w-full truncate font-sans text-[11px]">{t(decodeRateLabels.short)}</span>
           </span>
         )}
       </span>
     </td>
     )}
     {columns.cost && (
     <td className={cn("text-right tabular-nums", log.displayMetrics?.cost?.kind === "value" ? "font-mono" : "font-sans text-fg-subtle")}>
       {formatEstimatedUsd(log.displayMetrics?.cost, t, localeTag)}
     </td>
     )}
     {columns.duration && <td className="text-right font-mono whitespace-nowrap text-fg-muted tabular-nums">{log.durationMs}ms</td>}
     <td className="px-1!">
       <button
         type="button"
         className="log-detail-btn ui-v2 inline-grid size-7 cursor-pointer place-items-center rounded-[8px] text-fg-subtle no-underline transition-colors group-hover:text-fg hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-highlight"
         onClick={() => onOpenDetail(log)}
         aria-label={detailLabel}
         title={t("logs.details")}
       >
         <IconChevron aria-hidden className="size-4" />
       </button>
     </td>
   </tr>
   
  );
}

export function LogsTable({ filteredLogs, columns, locale, localeTag, serverTimeZone, t, onOpenDetail }: {
  filteredLogs: LogEntry[];
  columns: LogsColumnVisibility;
  locale: string;
  localeTag?: string;
  serverTimeZone?: string;
  t: TFn;
  onOpenDetail: (log: LogEntry) => void;
}) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const columnCount = 5 + LOGS_OPTIONAL_COLUMNS.filter(column => columns[column.key]).length;

  // TanStack Virtual returns unstable function identities; React Compiler skips this call.
  // eslint-disable-next-line react-hooks/incompatible-library -- known useVirtualizer limitation
  const rowVirtualizer = useVirtualizer({
    count: filteredLogs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 60,
    overscan: 15,
    getItemKey: index => {
      const log = filteredLogs[filteredLogs.length - 1 - index]!;
      return log.requestId ?? `${log.timestamp}:${log.model}:${log.provider}`;
    },
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const paddingBottom = virtualRows.length > 0
    ? rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end
    : 0;

  return (
    <div className={panelBody}>
        <div ref={scrollContainerRef} className="logs-table-wrap max-h-[calc(100dvh-300px)] overflow-auto [overflow-anchor:none]">
          <table
            className={cn(
              "logs-table ui-v2 w-full min-w-[1020px] table-fixed border-collapse text-[13px] font-normal text-fg",
              "[&_th]:h-9 [&_th]:px-3 [&_th]:text-left [&_th]:text-[12px] [&_th]:font-medium [&_th]:whitespace-nowrap [&_th]:text-fg-subtle",
              "[&_td]:px-3 [&_td]:py-2.5 [&_td]:align-middle",
            )}
          >
            <colgroup>
              {/* Keep the protocol badge readable alongside the added client column. */}
              <col className="logs-col-client w-[48px]" />
              <col className="logs-col-time w-[120px]" />
              <col className="logs-col-status w-[80px]" />
              <col className="logs-col-model" style={{ width: 280 }} />
              {columns.effort && <col className="logs-col-effort w-[104px]" />}
              {columns.tokens && <col className="logs-col-tokens w-[84px]" />}
              {columns.rate && <col className="logs-col-rate w-[84px]" />}
              {columns.cost && <col className="logs-col-cost w-[84px]" />}
              {columns.duration && <col className="logs-col-duration w-[84px]" />}
              <col className="logs-col-actions w-[40px]" />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-bg shadow-[inset_0_-1px_0_var(--ocx-line)]">
             <tr>
               <th scope="col"><span className="sr-only">{t("logsV2.client")}</span></th>
               <th scope="col">{t("logs.col.time")}</th>
               <th scope="col">{t("logs.col.status")}</th>
               <th scope="col">{t("logs.col.provider")} · {t("logs.col.model")}</th>
               {columns.effort && <th scope="col">{t("logs.col.effort")}</th>}
               {columns.tokens && <th scope="col" className="text-right!">{t("logs.col.tokens")}</th>}
               {columns.rate && <th scope="col" className="text-right!" title={t("logs.metric.tokPerSecTitle")}>{t("logs.col.tokPerSec")}</th>}
               {columns.cost && <th scope="col" className="text-right!" title={t("logs.metric.estimatedCostTitle")}>{t("logs.col.estimatedCost")}</th>}
               {columns.duration && <th scope="col" className="text-right!">{t("logs.col.duration")}</th>}
               <th scope="col"><span className="sr-only">{t("logs.details")}</span></th>
             </tr>
            </thead>
            <tbody>
              {paddingTop > 0 && (
                <tr>
                  <td colSpan={columnCount} className="logs-virtual-spacer p-0!" style={{ height: paddingTop }} />
                </tr>
              )}
              {virtualRows.map(virtualRow => (
                <LogsTableRow
                  key={virtualRow.key}
                  index={virtualRow.index}
                  log={filteredLogs[filteredLogs.length - 1 - virtualRow.index]}
                  measureRef={rowVirtualizer.measureElement}
                  columns={columns}
                  locale={locale}
                  localeTag={localeTag}
                  serverTimeZone={serverTimeZone}
                  t={t}
                  onOpenDetail={onOpenDetail}
                />
              ))}
              {paddingBottom > 0 && (
                <tr>
                  <td colSpan={columnCount} className="logs-virtual-spacer p-0!" style={{ height: paddingBottom }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
    </div>
  );
}
