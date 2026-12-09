import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n, LOCALES } from "../i18n/shared";
import { statusCodeInfo } from "../status-codes";
import { hashLogConversationQuery } from "../log-conversation-id";
import { cn } from "@/lib/utils";
import { panel, panelBody } from "../components/v2-logs/classes";
import { ColumnsMenu } from "../components/v2-logs/columns-menu";
import { LiveToggle } from "../components/v2-logs/live-toggle";
import { LOGS_OPTIONAL_COLUMNS, useLogsColumns } from "./logs-columns";
import { readSessionListCache } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { EmptyState, Notice } from "../ui";
import Debug from "./Debug";
import { LogsFilterBar } from "./logs-filter-bar";
import { logsClockNow } from "./logs-clock";
import { DEFAULT_LOG_FILTER_STATE, extractLogFilterOptions, filterLogs, hasActiveLogFilters, type LogFilterState } from "./logs-filter";
import "./logs-decode-rate.css";
import {
  fetchLogsPage,
  LOGS_POLL_INTERVAL_MS,
  type LogsFilterClock,
  type LogsPollState,
  type LogsRetryState,
} from "./logs-poll-loader";
import { useLogsPollFailing, useLogsTabState, useServerTimeZone } from "./use-logs-feed";
import { createLogsFilterClockStore, useLogsFilterClockNow } from "./logs-filter-clock-store";
import { LogsTable } from "./logs-table";
import { LogsTabBar } from "./logs-tab-bar";
import { LogsConversationTotals } from "./logs-conversation-totals";
import { LogDetailDialog } from "./logs-detail-dialog";
import { classifyRequestOutcome } from "../../../src/usage/request-outcome";
import { summarizeFilteredLogs, validCachedLogs, type LogEntry } from "./logs-entry";

function logsCacheKey(apiBase: string): string {
  return `ocx.logs.list.v1:${apiBase}`;
}

const EMPTY_LOGS: LogEntry[] = [];

// Relative time filters must advance even when the polled snapshot is unchanged. Keep the
// refresh independent from the network poll so an active 15m/1h/24h window expires rows while
// the proxy is idle.
const LOGS_FILTER_CLOCK_INTERVAL_MS = 30_000;

export default function Logs({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const resourceKey = logsCacheKey(apiBase);
  const cachedLogs = validCachedLogs(readSessionListCache<LogEntry[]>(resourceKey));
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [detail, setDetail] = useState<LogEntry | null>(null);
  const [filters, setFilters] = useState<LogFilterState>(DEFAULT_LOG_FILTER_STATE);
  const [filterClockStore] = useState(createLogsFilterClockStore);
  const filterClockNow = useLogsFilterClockNow(filterClockStore);
  const filterClockRef = useRef<LogsFilterClock>({ key: resourceKey, active: false, request: 0 });
  const logPollRef = useRef<LogsPollState>(
    { key: resourceKey, cursor: null, rows: [] },
  );
  // Invalidate the old resource at commit, before passive resource-loader effects.
  // A late body read must not mutate this page's clock, cache or retry state.
  useLayoutEffect(() => {
    const clock = { key: resourceKey, active: true, request: 0 };
    filterClockRef.current = clock;
    // Cached display rows never establish a cursor, including A -> B -> A.
    logPollRef.current = { key: resourceKey, cursor: null, rows: [] };
    filterClockStore.set(Date.now());
    return () => { clock.active = false; };
  }, [resourceKey, filterClockStore]);
  const readFilterClockNow = useCallback(() => {
    const clock = filterClockRef.current;
    return logsClockNow(clock.key === resourceKey ? clock.anchor : undefined, performance.now(), Date.now());
  }, [resourceKey]);
  const logRetryRef = useRef<LogsRetryState>(
    { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null },
  );
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang;
  const serverTimeZone = useServerTimeZone(apiBase);
  const { tab, debugMounted } = useLogsTabState();

  const loadLogs = useCallback((signal: AbortSignal) => fetchLogsPage({
    apiBase, resourceKey, signal, filterClockRef, logPollRef, logRetryRef, setFilters, filterClockStore,
  }), [apiBase, resourceKey, filterClockStore]);

  // The resource layer owns the request and the 2s base poll. loadLogs backs off actual network
  // attempts after failures while preserving those shared scheduler ticks and held rows.
  const logsResource = useDataSurface<LogEntry[]>(
    resourceKey,
    [apiBase],
    loadLogs,
    {
      isEmpty: rows => rows.length === 0,
      enabled: tab === "logs",
      pollMs: autoRefresh ? LOGS_POLL_INTERVAL_MS : undefined,
      initialData: cachedLogs ?? undefined,
    },
  );
  const logsState = logsResource.state;
  const logs = logsState.data ?? cachedLogs ?? EMPTY_LOGS;
  const fetchLogs = logsResource.refresh;
  const retryLogs = useCallback(() => {
    logRetryRef.current = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
    logPollRef.current = { key: resourceKey, cursor: null, rows: [] };
    fetchLogs({ forceLoading: true });
  }, [fetchLogs, resourceKey]);

  const pollFailing = useLogsPollFailing({
    settledFailure: !logsResource.refreshing && logsState.showError,
    settledSuccess: !logsResource.refreshing && !logsState.showError && logsState.data !== undefined,
    error: logsState.error,
    autoRefresh,
  });

  const detailInfo = detail ? statusCodeInfo(detail.status, locale) : null;
  const conversationQuery = filters.conversationId.trim();

  useEffect(() => {
    if (filters.timeWindow === "all" || tab !== "logs") return;
    filterClockStore.set(readFilterClockNow());
    const timer = window.setInterval(() => filterClockStore.set(readFilterClockNow()), LOGS_FILTER_CLOCK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [filters.timeWindow, tab, readFilterClockNow, filterClockStore]);

  // An emptied query drops its stale hashes in the same render rather than one effect later.
  if (!conversationQuery && filters.conversationQueryHash !== undefined) {
    setFilters(prev => prev.conversationQueryHash === undefined ? prev : { ...prev, conversationQueryHash: undefined });
  }

  useEffect(() => {
    if (!conversationQuery) return;
    let cancelled = false;
    void hashLogConversationQuery(conversationQuery).then(hashes => {
      if (!cancelled) setFilters(prev =>
        prev.conversationQueryHash?.join(" ") === hashes.join(" ")
          ? prev
          : { ...prev, conversationQueryHash: hashes });
    });
    return () => { cancelled = true; };
  }, [conversationQuery]);

  const filterOptions = useMemo(() => extractLogFilterOptions(logs), [logs]);
  const activeFilters = hasActiveLogFilters(filters);
  const filteredLogs = useMemo(() => filterLogs(logs, filters, filterClockNow), [logs, filters, filterClockNow]);
  const conversationTotals = conversationQuery ? summarizeFilteredLogs(filteredLogs) : null;
  const failedInView = useMemo(
    () => filteredLogs.reduce((count, log) => count + (classifyRequestOutcome(log) === "failed" ? 1 : 0), 0),
    [filteredLogs],
  );
  const { columns, toggle: toggleColumn } = useLogsColumns();

  return (
    <div className="logs-page flex min-w-0 flex-col gap-5 font-sans text-fg">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-title font-semibold tracking-[-0.025em]">{t("nav.logs")}</h2>
        <LogsTabBar tab={tab} t={t} />
      </div>

      {debugMounted && (
        <div
          role="tabpanel"
          id="logs-panel-debug"
          aria-labelledby="logs-tab-debug"
          hidden={tab !== "debug"}
        >
          <Debug apiBase={apiBase} embedded active={tab === "debug"} />
        </div>
      )}

      <div
        role="tabpanel"
        id="logs-panel-logs"
        aria-labelledby="logs-tab-logs"
        hidden={tab !== "logs"}
      >
      <section className={panel} aria-labelledby="logs-requests-title">
        <div className="flex min-w-0 flex-col gap-3 px-4 pt-3.5 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
              <h3 id="logs-requests-title" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.01em]">{t("logsV2.requests")}</h3>
              <span className={cn("inline-flex items-center gap-1.5 text-[13px] font-medium", autoRefresh ? "text-fg" : "text-fg-subtle")}>
                <span aria-hidden className={cn("size-1.5 rounded-full", autoRefresh ? "bg-success" : "ring-1 ring-current")} />
                {t(autoRefresh ? "logsV2.live" : "logsV2.paused")}
              </span>
              {logs.length > 0 && (
                <span className="text-[13px] text-fg-subtle tabular-nums">
                  {t("logsV2.countLine", { shown: filteredLogs.length, total: logs.length })}
                  {failedInView > 0 && <span className="text-danger"> · {t("logsV2.failedCount", { count: failedInView })}</span>}
                </span>
              )}
            </div>
            <LiveToggle
              className="logs-auto-refresh"
              checked={autoRefresh}
              onChange={setAutoRefresh}
              label={t("logs.autoRefresh")}
              title={t("logsV2.liveHint")}
            />
          </div>

          <LogsFilterBar
            filters={filters}
            options={filterOptions}
            hasActiveFilters={activeFilters}
            filteredCount={filteredLogs.length}
            totalCount={logs.length}
            t={t}
            onFilterChange={setFilters}
            onResetFilters={() => setFilters(DEFAULT_LOG_FILTER_STATE)}
            trailing={(
              <ColumnsMenu
                options={LOGS_OPTIONAL_COLUMNS.map(column => ({ key: column.key, label: t(column.label) }))}
                visible={columns}
                onToggle={toggleColumn}
                label={t("logsV2.columns")}
                menuLabel={t("logsV2.columnsMenu")}
              />
            )}
          />

          {conversationTotals && (
            <LogsConversationTotals totals={conversationTotals} locale={locale} localeTag={localeTag} t={t} />
          )}

          {/*
            Only a cold failure or a user-initiated retry surfaces here. This tab polls every two
            seconds, so a transient 5xx would otherwise flash the banner on and off under a table
            that is still perfectly readable — noise, not information. A quiet poll failure keeps the
            held rows and waits for the next tick, which is the behaviour the auto-refresh tests pin.
          */}
          {logsState.kind === "failed-cold" && (
            <Notice tone="err">
              {logsState.error instanceof Error ? `${t("logs.loadError")} ${logsState.error.message}` : t("logs.loadError")}{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={retryLogs} disabled={logsState.refreshing}>
                {t("common.retry")}
              </button>
            </Notice>
          )}
          {/* Stale rows after a sustained poll outage, or any settled failure while auto-refresh is
              off (no next tick will recover). Cleared by the first successful fetch. */}
          {pollFailing && logs.length > 0 && (
            <Notice tone="err">
              {t("logs.loadError")}{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={retryLogs} disabled={logsResource.refreshing}>
                {t("common.retry")}
              </button>
            </Notice>
          )}
        </div>

      {/* A cold failure must not also render the empty state: "nothing came back" and "there is
          nothing to show" are different answers, and showing both at once tells the user neither. */}
      {logsState.kind === "failed-cold" ? null : logsState.showSkeleton && logs.length === 0 ? (
        <div className={cn(panelBody, "p-3")}>
          <DataSurfaceSkeleton label={t("common.loading")} rows={6} />
        </div>
      ) : filteredLogs.length === 0 ? (
        <div className={panelBody}>
          <EmptyState title={logs.length > 0 && activeFilters ? t("logs.noMatchingRequests") : t("logs.noRequests")} />
        </div>
      ) : (
        <LogsTable
          filteredLogs={filteredLogs}
          columns={columns}
          locale={locale}
          localeTag={localeTag}
          serverTimeZone={serverTimeZone}
          t={t}
          onOpenDetail={setDetail}
        />
      )}
      </section>

      {detail && (
        <LogDetailDialog
          detail={detail}
          detailInfo={detailInfo}
          localeCode={locale}
          localeTag={localeTag}
          serverTimeZone={serverTimeZone}
          t={t}
          onClose={() => setDetail(null)}
          onFilterConversation={id => {
            setFilters(prev => ({ ...prev, conversationId: id }));
            setDetail(null);
          }}
        />
      )}
      </div>
    </div>
  );
}
