import { IconRefresh } from "../icons";
import { useI18n } from "../i18n/shared";
import { EmptyState, Notice } from "../ui";
import { DataSurfaceSkeleton, DataSurfaceStatus } from "../components/data-surface";
import { ProtocolPairStatus } from "./compatibility-protocol-filter";
import { CommunityEvidencePanel, DetailPane, MatrixFilters, StatusCards } from "./compatibility-matrix-panels";
import { MatrixResults } from "./compatibility-matrix-tables";
import { localizedFetchError, useCompatibilityMatrix, type CompatibilityMatrixState } from "./use-compatibility-matrix";

export default function CompatibilityMatrix({ apiBase, active = true }: { apiBase: string; active?: boolean }) {
  const matrix = useCompatibilityMatrix(apiBase, active);
  return <CompatibilityMatrixView matrix={matrix} />;
}

export function CompatibilityMatrixView({ matrix }: { matrix: CompatibilityMatrixState }) {
  const { t, locale } = useI18n();
  const {
    active, filters, pair, surface, selectedVerdict, detail, detailLoading, detailError, loadingMore, matrixRows, visibleVerdicts,
    pairEvidence, pairResolution, visibleLoadMoreError, pageHasMore, updateFilters, updatePair, clearDetail,
    selectVerdict, loadMore, refreshMatrix,
  } = matrix;
  const visibleSelection = active ? selectedVerdict : null;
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
