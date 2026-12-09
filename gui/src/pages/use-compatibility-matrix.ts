import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n/shared";
import { useDataSurface } from "../data-surface";
import { replaceHash } from "../hash-routing";
import {
  compatibilityPairHash,
  EMPTY_PROTOCOL_PAIR,
  readCompatibilityPair,
  type ProtocolPairFilter,
} from "../protocol-deep-links";
import { useSubjectProtocolPairs } from "./compatibility-protocol-pairs";
import {
  fetchLabPageData,
  fetchMoreVerdicts,
  fetchVerdictDetail,
  type LabPageData,
  type VerdictDetailData,
} from "./compatibility-matrix-api";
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

export function localizedFetchError(e: unknown, fallback: string): string {
  if (!(e instanceof Error)) return fallback;
  const msg = e.message;
  if (msg === "Failed to fetch" || msg.includes("NetworkError") || msg.includes("network error")) {
    return fallback;
  }
  return msg || fallback;
}

/**
 * Loads and filters the compatibility matrix. The Models page owns this hook, not the
 * panel, so the tab badge derives its count from the same rows the panel renders and a
 * mount that finds fresh data in the resource store (and so skips the fetch) still counts.
 */
export function useCompatibilityMatrix(apiBase: string, active: boolean) {
  const { t } = useI18n();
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
  const pageHasMore = validExtraPage ? validExtraPage.hasMore : (surface.data?.hasMore ?? false);

  return {
    active, filters, pair, surface, selectedVerdict, detail, detailLoading, detailError, loadingMore,
    reportedCount, matrixRows, visibleVerdicts, pairEvidence, pairResolution, visibleLoadMoreError, pageHasMore,
    updateFilters, updatePair, clearDetail, selectVerdict, loadMore, refreshMatrix,
  };
}

export type CompatibilityMatrixState = ReturnType<typeof useCompatibilityMatrix>;
