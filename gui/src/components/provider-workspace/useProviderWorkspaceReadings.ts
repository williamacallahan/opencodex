import { useEffect, useRef, useState } from "react";
import { observeClientResourceData, useKeyedClientResource } from "../../client-resource";
import { createBoundedFetch } from "../../bounded-fetch";
import { readUsageMetadata, readUsageResponseJson, usageSummary30dResourceKey, type UsageReadMetadata } from "../../usage-summary-resource";
import { readJsonIfOk } from "../../fetch-json";
import { readSessionListCache, writeSessionListCache } from "../../session-list-cache";
import { buildProviderModelUsage, buildProviderUsageTotals } from "../../provider-workspace/usage";
import {
  freshQuotaReportRecord,
  freshQuotaReportsFromResponse,
  poolReportDeadline,
  providerQuotaSnapshotKey,
  withoutExpiredPoolReports,
  type ProviderQuotaReportView,
  type ProviderQuotaSnapshot,
} from "../../provider-workspace/report";
import type { ProviderModelUsageRow, ProviderUsageTotals } from "./types";

// The freshness predicate itself lives in provider-workspace/report.ts so it can be unit
// tested; this module exports only its component, so a predicate defined here would be
// reachable only through a full DOM render.
function readFreshQuotaReportCache(key: string): Record<string, ProviderQuotaReportView> | null {
  return freshQuotaReportRecord(readSessionListCache<unknown>(key));
}

/** 30-day usage totals and per-provider quota reports, session-cached per dashboard target. */
export function useProviderWorkspaceReadings({
  apiBase, targetKey, cacheTarget, quotaRefreshEpoch, quotaForceRefresh, onQuotaRefreshSettled,
}: {
  apiBase: string;
  targetKey?: string;
  cacheTarget: string;
  quotaRefreshEpoch: number;
  quotaForceRefresh: boolean;
  onQuotaRefreshSettled?: (ok: boolean, epoch: number) => void;
}) {
  const quotasCacheKey = `ocx.providers.quotas.v1:${cacheTarget}`;
  const usageCacheKey = `ocx.providers.usage.v2:${cacheTarget}`;
  const [usageMetadata, setUsageMetadata] = useState<UsageReadMetadata>(() => (
    readUsageMetadata(readSessionListCache(usageCacheKey))
  ));
  const [usageTotals, setUsageTotals] = useState<Record<string, ProviderUsageTotals>>(() => (
    readSessionListCache<{ totals: Record<string, ProviderUsageTotals> }>(usageCacheKey)?.totals ?? {}
  ));
  const [usageModels, setUsageModels] = useState<Record<string, ProviderModelUsageRow[]>>(() => (
    readSessionListCache<{ models: Record<string, ProviderModelUsageRow[]> }>(usageCacheKey)?.models ?? {}
  ));
  const [quotaReports, setQuotaReports] = useState<Record<string, ProviderQuotaReportView>>(() => (
    readFreshQuotaReportCache(quotasCacheKey) ?? {}
  ));
  const lastWorkspaceQuotaRead = useRef(0);
  const [usageLoading, setUsageLoading] = useState(() => !readSessionListCache(usageCacheKey));
  const [quotasLoading, setQuotasLoading] = useState(() => {
    const cached = readFreshQuotaReportCache(quotasCacheKey);
    return !cached || Object.keys(cached).length === 0;
  });
  // Shared usage-summary key: all four subscribers raise the deadline together (30d usage is ~5s cold).
  const usageResource = useKeyedClientResource(usageSummary30dResourceKey(apiBase, "all", targetKey), [apiBase, targetKey], async (signal) => {
    const res = await fetch(apiBase + "/api/usage?range=30d", { signal });
    return await readUsageResponseJson(res);
  }, { deadlineMs: 60_000 });

  useEffect(() => {
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      const data = usageResource.data as { providers?: Array<ProviderUsageTotals & { provider: string }>; models?: Array<ProviderModelUsageRow & { provider: string }> } | undefined;
      if (cancelled) return;
      if (!data) {
        if (usageResource.loading) setUsageLoading(!readSessionListCache(usageCacheKey));
        return;
      }
      const byProvider = buildProviderUsageTotals(data.providers ?? []);
      setUsageTotals(byProvider);
      const byProviderModels = buildProviderModelUsage(data.models ?? [], byProvider);
      setUsageModels(byProviderModels);
      const metadata = readUsageMetadata(data);
      setUsageMetadata(metadata);
      writeSessionListCache(usageCacheKey, { totals: byProvider, models: byProviderModels, ...metadata });
      setUsageLoading(false);
    }, 0);
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [apiBase, usageCacheKey, usageResource.data, usageResource.loading]);

  useEffect(() => {
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      lastWorkspaceQuotaRead.current = Date.now();
      const cached = readFreshQuotaReportCache(quotasCacheKey);
      if (!cached || Object.keys(cached).length === 0) setQuotasLoading(true);
      // A forced bump means a mutation just changed the answer, so the server's TTL has to
      // be bypassed. The old derived-key effect always read the cached view, which is why a
      // switch could leave the bars showing the previous account's quota.
      const bounded = createBoundedFetch(20_000);
      abortRead = () => { bounded.controller.abort(); bounded.clear(); };
      void fetch(`${apiBase}/api/provider-quotas${quotaForceRefresh ? "?refresh=1" : ""}`, { signal: bounded.signal })
        .then(r => readJsonIfOk<{ reports?: Array<{ provider: string; label?: string; source?: string; updatedAt?: number; quota?: unknown; observed?: boolean; aggregation?: unknown }> }>(r))
        .then((data) => {
          if (cancelled) return;
          // `readJsonIfOk` resolves undefined on a non-OK response rather than rejecting.
          // That is a FAILED refresh, and it must be reported: returning silently here
          // would leave an operator's button spinning until the component unmounted.
          if (!data) {
            if (quotaForceRefresh) onQuotaRefreshSettled?.(false, quotaRefreshEpoch);
            return;
          }
          // A successful endpoint response is authoritative, including an empty report list.
          const next = freshQuotaReportsFromResponse(data.reports);
          setQuotaReports(next);
          writeSessionListCache(quotasCacheKey, next);
          // Report only for a forced read: an ordinary revalidation has no operator waiting on it.
          if (quotaForceRefresh) onQuotaRefreshSettled?.(true, quotaRefreshEpoch);
        })
        .catch(() => {
          if (cancelled) return;
          // Keep last-good only inside the same server freshness bound.
          setQuotaReports(prev => {
            const next = freshQuotaReportRecord(prev) ?? {};
            writeSessionListCache(quotasCacheKey, next);
            return next;
          });
          if (quotaForceRefresh) onQuotaRefreshSettled?.(false, quotaRefreshEpoch);
        })
        .finally(() => { bounded.clear(); if (!cancelled) setQuotasLoading(false); });
    }, 0);
    let abortRead: (() => void) | undefined;
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      abortRead?.();
    };
    // Keyed on the explicit revision: account arrival is silent, real mutations re-read.
  }, [apiBase, quotaRefreshEpoch, quotaForceRefresh, quotasCacheKey, onQuotaRefreshSettled]);

  // Reuse the header's existing poll for native Antigravity. The workspace still owns
  // manual refreshes and account changes; this observer starts no requests.
  useEffect(() => observeClientResourceData<ProviderQuotaSnapshot>(providerQuotaSnapshotKey(apiBase), snapshot => {
    if (snapshot.fetchedAt < lastWorkspaceQuotaRead.current) return;
    const now = Date.now();
    const pool = withoutExpiredPoolReports(snapshot.reports, now)["google-antigravity"];
    setQuotaReports(previous => {
      if (pool?.source === "google-antigravity:agy-pool") return { ...previous, "google-antigravity": pool };
      if (previous["google-antigravity"]?.source !== "google-antigravity:agy-pool") return previous;
      const { "google-antigravity": _expired, ...current } = previous;
      return current;
    });
  }), [apiBase]);

  useEffect(() => {
    const deadline = poolReportDeadline(quotaReports);
    if (deadline === undefined) return;
    const timeout = window.setTimeout(() => {
      setQuotaReports(previous => withoutExpiredPoolReports(previous, Date.now()));
    }, Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
    return () => window.clearTimeout(timeout);
  }, [quotaReports]);

  return { usageMetadata, usageTotals, usageModels, quotaReports, usageLoading, quotasLoading };
}
