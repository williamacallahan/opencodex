import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconRefresh } from "../icons";
import { useI18n } from "../i18n/shared";
import { EmptyState, Notice } from "../ui";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton, DataSurfaceStatus } from "../components/data-surface";
import { replaceHash } from "../hash-routing";
import {
  compatibilityPairHash,
  EMPTY_PROTOCOL_PAIR,
  readCompatibilityPair,
  type ProtocolPairFilter,
} from "../protocol-deep-links";
import { ProtocolPairStatus } from "./compatibility-protocol-filter";
import { useSubjectProtocolPairs } from "./compatibility-protocol-pairs";
import {
  fetchLabPageData,
  fetchMoreVerdicts,
  fetchVerdictDetail,
  type LabPageData,
  type VerdictDetailData,
} from "./compatibility-matrix-api";
import { CommunityEvidencePanel, DetailPane, MatrixFilters, StatusCards } from "./compatibility-matrix-panels";
import { MatrixResults } from "./compatibility-matrix-tables";
import {
  buildMatrixRows,
  filterMatrixRowsByProtocol,
  protocolFilterActive,
  protocolPairEvidence,
  verdictQueryFromFilters,
  type VerdictDto,
  type VerdictFilters,
} from "./compatibility-matrix-shared";

type ExtraVerdictPage = {
  baseData: LabPageData;
  queryKey: string;
  verdicts: VerdictDto[];
  nextCursor?: string;
  hasMore: boolean;
};

type LoadMoreFailure = {
  baseData: LabPageData;
  queryKey: string;
  message: string;
};

function localizedFetchError(e: unknown, fallback: string): string {
  if (!(e instanceof Error)) return fallback;
  const msg = e.message;
  if (msg === "Failed to fetch" || msg.includes("NetworkError") || msg.includes("network error")) {
    return fallback;
  }
  return msg || fallback;
}

export default function CompatibilityMatrix({ apiBase, active = true, onCountChange }: {
  apiBase: string;
  active?: boolean;
  onCountChange?: (count: number | null) => void;
}) {
  const { t, locale } = useI18n();
  const [filters, setFilters] = useState<VerdictFilters>({ layer: "", verdict: "", subjectQuery: "", suiteId: "" });
  // The protocol pair lives in the hash (`#models/compatibility?inbound=…&upstream=…`) so a
  // deep link from the plan preview or a log row survives refresh and Back/Forward.
  const [pair, setPair] = useState<ProtocolPairFilter>(() => readCompatibilityPair() ?? EMPTY_PROTOCOL_PAIR);
  const [extraPage, setExtraPage] = useState<ExtraVerdictPage | null>(null);
  const [loadMoreFailure, setLoadMoreFailure] = useState<LoadMoreFailure | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedVerdict, setSelectedVerdict] = useState<VerdictDto | null>(null);
  const [detail, setDetail] = useState<VerdictDetailData | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const loadMoreRef = useRef<AbortController | null>(null);
  const detailRequestRef = useRef<AbortController | null>(null);
  const selectedKeyRef = useRef<string | null>(null);

  const queryFilters = useMemo(() => verdictQueryFromFilters(filters), [filters]);
  const queryKey = JSON.stringify(queryFilters);
  const fetchPage = useCallback(
    (signal: AbortSignal) => fetchLabPageData(apiBase, queryFilters, signal),
    [apiBase, queryFilters],
  );
  const resourceKey = `lab-matrix:${apiBase}:${queryKey}`;
  const surface = useDataSurface(resourceKey, [apiBase, queryKey], fetchPage, {
    isEmpty: (data: LabPageData) => data.verdicts.length === 0,
    pollMs: 60_000,
    enabled: active,
    pauseWhenHidden: true,
  });

  const resetPagination = useCallback(() => {
    loadMoreRef.current?.abort();
    loadMoreRef.current = null;
    setExtraPage(null);
    setLoadMoreFailure(null);
    setLoadingMore(false);
  }, []);

  const clearDetail = useCallback(() => {
    selectedKeyRef.current = null;
    detailRequestRef.current?.abort();
    detailRequestRef.current = null;
    setSelectedVerdict(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  }, []);

  useEffect(() => { loadMoreRef.current?.abort(); }, [surface.data]);
  useEffect(() => () => {
    loadMoreRef.current?.abort();
    detailRequestRef.current?.abort();
  }, []);

  const updateFilters = useCallback((updater: (current: VerdictFilters) => VerdictFilters) => {
    clearDetail();
    resetPagination();
    setFilters(updater);
  }, [clearDetail, resetPagination]);

  // Pair filtering is client-side over the loaded rows, so only the open detail resets.
  const updatePair = useCallback((next: ProtocolPairFilter) => {
    clearDetail();
    setPair(next);
    // Passive: a filter edit replaces the entry, so Back leaves the page instead of undoing it.
    if (active) replaceHash(compatibilityPairHash(next));
  }, [active, clearDetail]);

  useEffect(() => {
    const sync = () => {
      const next = readCompatibilityPair();
      if (!next) return;
      setPair(current => current.inbound === next.inbound && current.upstream === next.upstream ? current : next);
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  const validExtraPage = extraPage !== null
    && extraPage.baseData === surface.data
    && extraPage.queryKey === queryKey
    ? extraPage
    : null;
  const visibleLoadMoreError = loadMoreFailure !== null
    && loadMoreFailure.baseData === surface.data
    && loadMoreFailure.queryKey === queryKey
    ? loadMoreFailure.message
    : null;

  const reportedCount = useMemo(() => {
    if (!active || !surface.data?.status.projectionAvailable) return null;
    const total = surface.data.status.verdictCount;
    return typeof total === "number" ? total : surface.data.verdicts.length + (validExtraPage?.verdicts.length ?? 0);
  }, [active, surface.data, validExtraPage]);

  useEffect(() => { onCountChange?.(reportedCount); }, [onCountChange, reportedCount]);

  const allVerdicts = useMemo(
    () => surface.data ? [...surface.data.verdicts, ...(validExtraPage?.verdicts ?? [])] : [],
    [surface.data, validExtraPage],
  );
  const unfilteredRows = useMemo(
    () => surface.data ? buildMatrixRows(allVerdicts, surface.data.subjects) : [],
    [allVerdicts, surface.data],
  );
  const pairActive = protocolFilterActive(pair);
  const rowSubjectIds = useMemo(() => unfilteredRows.map(row => row.subjectId), [unfilteredRows]);
  const pairResolution = useSubjectProtocolPairs(apiBase, rowSubjectIds, active && pairActive);
  const matrixRows = useMemo(
    () => filterMatrixRowsByProtocol(unfilteredRows, pairResolution.pairs, pair),
    [pair, pairResolution.pairs, unfilteredRows],
  );
  const visibleVerdicts = useMemo(() => {
    if (!pairActive) return allVerdicts;
    const subjects = new Set(matrixRows.map(row => row.subjectId));
    return allVerdicts.filter(verdict => subjects.has(verdict.subjectId));
  }, [allVerdicts, matrixRows, pairActive]);
  const pairEvidence = protocolPairEvidence(pair, matrixRows);

  const loadMore = useCallback(async () => {
    const cursor = validExtraPage?.nextCursor ?? surface.data?.nextCursor;
    const baseData = surface.data;
    if (!cursor || !baseData || loadingMore) return;
    loadMoreRef.current?.abort();
    const controller = new AbortController();
    loadMoreRef.current = controller;
    const startedKey = queryKey;
    setLoadMoreFailure(null);
    setLoadingMore(true);
    try {
      const page = await fetchMoreVerdicts(apiBase, queryFilters, cursor, controller.signal);
      if (controller.signal.aborted) return;
      setExtraPage(current => {
        const existing = current?.baseData === baseData && current.queryKey === startedKey ? current.verdicts : [];
        return {
          baseData,
          queryKey: startedKey,
          verdicts: [...existing, ...page.verdicts],
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        };
      });
    } catch (e) {
      if (!controller.signal.aborted) {
        setLoadMoreFailure({
          baseData,
          queryKey: startedKey,
          message: localizedFetchError(e, t("lab.loadFailed")),
        });
      }
    } finally {
      if (loadMoreRef.current === controller) loadMoreRef.current = null;
      // A newer request that replaced this one keeps the flag set until it settles.
      setLoadingMore(loadMoreRef.current !== null);
    }
  }, [apiBase, loadingMore, queryFilters, queryKey, surface.data, t, validExtraPage]);

  const selectVerdict = useCallback(async (verdict: VerdictDto) => {
    if (!active) return;
    detailRequestRef.current?.abort();
    const controller = new AbortController();
    detailRequestRef.current = controller;
    selectedKeyRef.current = verdict.projectionKey;
    setSelectedVerdict(verdict);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const loaded = await fetchVerdictDetail(apiBase, verdict, controller.signal);
      if (!controller.signal.aborted && selectedKeyRef.current === verdict.projectionKey) setDetail(loaded);
    } catch (e) {
      if (!controller.signal.aborted && selectedKeyRef.current === verdict.projectionKey) {
        setDetailError(localizedFetchError(e, t("lab.detailLoadFailed")));
      }
    } finally {
      if (detailRequestRef.current === controller) detailRequestRef.current = null;
      // A newer selection that replaced this one keeps the flag set until it settles.
      setDetailLoading(detailRequestRef.current !== null);
    }
  }, [active, apiBase, t]);

  const refreshSurface = surface.refresh;
  const refreshMatrix = useCallback(() => {
    clearDetail();
    resetPagination();
    refreshSurface({ forceLoading: true });
  }, [clearDetail, refreshSurface, resetPagination]);

  const visibleSelection = active ? selectedVerdict : null;
  const pageHasMore = validExtraPage ? validExtraPage.hasMore : (surface.data?.hasMore ?? false);
  if (surface.state.showSkeleton) return <DataSurfaceSkeleton label={t("lab.loading")} rows={5} />;

  const loadError = surface.state.showError ? localizedFetchError(surface.error, t("lab.loadFailed")) : null;
  const status = surface.data?.status;
  const projectionUnavailable = status && !status.projectionAvailable;
  const projectionIncompatible = status?.projectionIncompatible === true;

  return (
    <div className="lab-page">
      <div className="lab-toolbar">
        <button type="button" className="btn btn-ghost" onClick={refreshMatrix} disabled={surface.refreshing}>
          <IconRefresh />
          {t("lab.refresh")}
        </button>
      </div>

      {surface.refreshing && !surface.state.showSkeleton && (
        <DataSurfaceStatus busy live={!loadError}>{t("common.loading")}</DataSurfaceStatus>
      )}
      {loadError && <Notice tone="err">{loadError}</Notice>}
      {projectionIncompatible && <Notice tone="err">{t("lab.projectionIncompatible")}</Notice>}
      {projectionUnavailable && !projectionIncompatible && <EmptyState title={t("lab.projectionUnavailable")} />}
      {projectionUnavailable && !projectionIncompatible && (
        <ProtocolPairStatus filter={pair} evidence="unverified" resolution={{ loading: false, unresolved: 0 }} />
      )}
      {surface.data && <CommunityEvidencePanel community={surface.data.community} locale={locale} />}

      {surface.data && status?.projectionAvailable && !projectionIncompatible && (
        <div className="lab-layout">
          <div className="lab-main">
            <StatusCards data={surface.data} t={t} locale={locale} />

            <MatrixFilters
              filters={filters}
              subjects={surface.data.subjects}
              onChange={updateFilters}
              pair={pair}
              onPairChange={updatePair}
            />
            <ProtocolPairStatus filter={pair} evidence={pairEvidence} resolution={pairResolution} />

            <MatrixResults
              rows={matrixRows}
              verdicts={visibleVerdicts}
              selectedKey={visibleSelection?.projectionKey ?? null}
              onSelect={verdict => { void selectVerdict(verdict); }}
              loadMoreError={visibleLoadMoreError}
              hasMore={pageHasMore}
              loadingMore={loadingMore}
              onLoadMore={() => { void loadMore(); }}
            />
          </div>

          {visibleSelection && (
            <DetailPane
              verdict={visibleSelection}
              detail={detail}
              loading={detailLoading}
              error={detailError}
              t={t}
              locale={locale}
              onClose={clearDetail}
            />
          )}
        </div>
      )}
    </div>
  );
}
