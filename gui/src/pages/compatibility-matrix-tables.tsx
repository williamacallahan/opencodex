import { EmptyState, Notice } from "../ui";
import { useI18n, type TKey } from "../i18n/shared";
import { labSupplement } from "../i18n/lab-translations";
import { LAYER_COLUMN, LAYER_LABEL, VERDICT_LABEL } from "./compatibility-matrix-labels";
import {
  EVIDENCE_LAYERS,
  formatAsOf,
  shortSubjectId,
  type CompatibilityVerdict,
  type MatrixRow,
  type VerdictDto,
} from "./compatibility-matrix-shared";

function VerdictBadge({ verdict, caption, label, selected, onSelect }: {
  verdict: CompatibilityVerdict;
  caption: string;
  label: string;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const className = `lab-verdict-badge${selected ? " lab-verdict-badge--selected" : ""}`;
  if (onSelect) {
    return (
      <button type="button" className={className} data-verdict={verdict} title={caption} onClick={onSelect}>
        <span>{label}</span>
        <span className="suite">{caption}</span>
      </button>
    );
  }
  return (
    <span className={className} data-verdict={verdict} title={caption}>
      <span>{label}</span>
      <span className="suite">{caption}</span>
    </span>
  );
}

function VerdictCell({ rows, t, selectedKey, onSelect }: {
  rows: VerdictDto[];
  t: (key: TKey) => string;
  selectedKey: string | null;
  onSelect: (verdict: VerdictDto) => void;
}) {
  if (rows.length === 0) return <span className="muted">-</span>;
  return (
    <div className="lab-verdict-stack">
      {rows.map(row => (
        <VerdictBadge
          key={row.projectionKey}
          verdict={row.verdict}
          caption={row.suiteId}
          label={t(VERDICT_LABEL[row.verdict])}
          selected={selectedKey === row.projectionKey}
          onSelect={() => onSelect(row)}
        />
      ))}
    </div>
  );
}

/** The subject-by-layer matrix, the flat verdict list beneath it, and the load-more control. */
export function MatrixResults({ rows, verdicts, selectedKey, onSelect, loadMoreError, hasMore, loadingMore, onLoadMore }: {
  rows: MatrixRow[];
  verdicts: VerdictDto[];
  selectedKey: string | null;
  onSelect: (verdict: VerdictDto) => void;
  loadMoreError: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const { t, locale } = useI18n();
  return rows.length === 0 ? (
      <EmptyState title={t("lab.empty")} />
    ) : (
      <>
        <div className="lab-matrix-block">
          <h3 className="lab-matrix-title">{t("lab.matrixTitle")}</h3>
          <div className="lab-matrix-scroll">
            <table className="lab-matrix">
              <thead>
                <tr>
                  <th>{t("lab.col.subject")}</th>
                  <th>{t("lab.subjectKind")}</th>
                  {EVIDENCE_LAYERS.map(layer => <th key={layer}>{t(LAYER_COLUMN[layer])}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.subjectId}>
                    <td className="subject" title={row.subjectId}>{shortSubjectId(row.subjectId)}</td>
                    <td className="kind">{row.subjectKind || labSupplement(locale, "subjectKindUnknown")}</td>
                    {EVIDENCE_LAYERS.map(layer => (
                      <td key={layer}>
                        <VerdictCell
                          rows={row.byLayer[layer]}
                          t={t}
                          selectedKey={selectedKey}
                          onSelect={onSelect}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="lab-matrix-block">
          <h3 className="lab-matrix-title">{t("lab.verdictsTitle")}</h3>
          <div className="lab-matrix-scroll">
            <table className="lab-detail-table">
              <thead>
                <tr>
                  <th>{t("lab.col.subject")}</th>
                  <th>{t("lab.col.layer")}</th>
                  <th>{t("lab.col.suite")}</th>
                  <th>{t("lab.col.verdict")}</th>
                  <th>{t("lab.col.asOf")}</th>
                </tr>
              </thead>
              <tbody>
                {verdicts.map(verdict => {
                  const selected = selectedKey === verdict.projectionKey;
                  return (
                    <tr key={verdict.projectionKey} className={selected ? "selected" : ""}>
                      <td className="mono" title={verdict.subjectId}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          data-verdict-detail={verdict.projectionKey}
                          aria-pressed={selected}
                          aria-label={labSupplement(locale, "selectVerdict", { subject: shortSubjectId(verdict.subjectId) })}
                          onClick={() => onSelect(verdict)}
                        >
                          {shortSubjectId(verdict.subjectId)}
                        </button>
                      </td>
                      <td>{t(LAYER_LABEL[verdict.evidenceLayer])}</td>
                      <td className="mono">{verdict.suiteId}</td>
                      <td>
                        <VerdictBadge
                          verdict={verdict.verdict}
                          caption={verdict.suiteId}
                          label={t(VERDICT_LABEL[verdict.verdict])}
                        />
                      </td>
                      <td>{formatAsOf(verdict.asOf, locale)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {loadMoreError && <Notice tone="err">{loadMoreError}</Notice>}
        {hasMore && (
          <div className="lab-load-more">
            <button type="button" className="btn btn-ghost" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore ? t("common.loading") : t("lab.loadMore")}
            </button>
          </div>
        )}
      </>
  );
}
