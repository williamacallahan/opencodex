import { type TKey, useI18n } from "../i18n/shared";
import { labSupplement } from "../i18n/lab-translations";
import { DataSurfaceStatus } from "../components/data-surface";
import { Notice, Select } from "../ui";
import { ProtocolPairFilters } from "./compatibility-protocol-filter";
import type { ProtocolPairFilter } from "../protocol-deep-links";
import type { CommunityEvidenceContextDto, LabPageData, VerdictDetailData } from "./compatibility-matrix-api";
import { ARTIFACT_STATUS_LABEL, LAYER_LABEL, VERDICT_LABEL } from "./compatibility-matrix-labels";
import {
  COMPATIBILITY_VERDICTS,
  EVIDENCE_LAYERS,
  formatAsOf,
  shortSubjectId,
  type CompatibilityVerdict,
  type EvidenceLayer,
  type SubjectListItemDto,
  type VerdictDto,
  type VerdictFilters,
} from "./compatibility-matrix-shared";

export function StatusCards({ data, t, locale }: {
  data: LabPageData;
  t: (key: TKey, vars?: Record<string, string | number>) => string;
  locale: string;
}) {
  const { status } = data;
  const cards: Array<{ label: string; value: string }> = [
    { label: t("lab.subjectCount"), value: String(status.subjectCount ?? 0) },
    { label: t("lab.verdictCount"), value: String(status.verdictCount ?? 0) },
    { label: t("lab.observationCount"), value: String(status.observationCount ?? 0) },
    { label: t("lab.eventCount"), value: String(status.eventCount ?? 0) },
  ];
  if (status.builtAtMs) cards.push({ label: t("lab.builtAt"), value: formatAsOf(status.builtAtMs, locale) });
  return (
    <div className="lab-status-grid" aria-label={t("lab.statusTitle")}>
      {cards.map(card => (
        <div className="lab-status-card" key={card.label}>
          <span className="label">{card.label}</span>
          <span className="value">{card.value}</span>
        </div>
      ))}
    </div>
  );
}

export function CommunityEvidencePanel({ community, locale }: {
  community: CommunityEvidenceContextDto | null;
  locale: Parameters<typeof labSupplement>[0];
}) {
  if (!community || community.evidence.length === 0) return null;
  const activeRecords = community.evidence.reduce((total, row) => total + row.activeRecordCount, 0);
  const revokedRecords = community.evidence.reduce((total, row) => total + row.revokedRecordCount, 0);
  return (
    <section className="lab-matrix-block" data-testid="lab-community-evidence">
      <h3 className="lab-matrix-title">{labSupplement(locale, "community.title")}</h3>
      <p className="muted">{labSupplement(locale, "community.notLocalVerdict")}</p>
      <dl className="lab-detail-meta">
        <div><dt>{labSupplement(locale, "community.bundles")}</dt><dd>{community.evidence.length}</dd></div>
        <div><dt>{labSupplement(locale, "community.activeRecords")}</dt><dd>{activeRecords}</dd></div>
        <div><dt>{labSupplement(locale, "community.revokedRecords")}</dt><dd>{revokedRecords}</dd></div>
      </dl>
    </section>
  );
}

export function DetailPane({ verdict, detail, loading, error, t, locale, onClose }: {
  verdict: VerdictDto;
  detail: VerdictDetailData | null;
  loading: boolean;
  error: string | null;
  t: (key: TKey, vars?: Record<string, string | number>) => string;
  locale: Parameters<typeof labSupplement>[0];
  onClose: () => void;
}) {
  const expectedEventCount = new Set([
    ...verdict.contributingEventIds,
    ...verdict.contradictingEventIds,
  ]).size;

  return (
    <aside className="lab-detail-pane" aria-label={t("lab.detailTitle")}>
      <div className="lab-detail-head">
        <h3>{shortSubjectId(verdict.subjectId)}</h3>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>{t("lab.detailClose")}</button>
      </div>
      <dl className="lab-detail-meta">
        <div><dt>{t("lab.col.layer")}</dt><dd>{t(LAYER_LABEL[verdict.evidenceLayer])}</dd></div>
        <div><dt>{t("lab.col.suite")}</dt><dd className="mono">{verdict.suiteId}</dd></div>
        <div><dt>{t("lab.col.verdict")}</dt><dd>{t(VERDICT_LABEL[verdict.verdict])}</dd></div>
        <div><dt>{t("lab.col.asOf")}</dt><dd>{formatAsOf(verdict.asOf, locale)}</dd></div>
      </dl>
      {loading && <DataSurfaceStatus busy>{t("common.loading")}</DataSurfaceStatus>}
      {error && <Notice tone="err">{error}</Notice>}
      {detail && (
        <>
          <section className="lab-detail-section">
            <h4>{t("lab.detailSubject")}</h4>
            <p className="mono">{detail.subject.subjectKind}</p>
          </section>
          {detail.production && (
            <section className="lab-detail-section" data-testid="lab-production-signals">
              <h4>{t("lab.production.title")}</h4>
              <p className="muted">{t("lab.production.notVerification")}</p>
              <dl className="lab-detail-meta">
                <div><dt>{t("lab.production.attempts")}</dt><dd>{detail.production.summary.recentProductionAttempts}</dd></div>
                <div><dt>{t("lab.production.successes")}</dt><dd>{detail.production.summary.recentSuccessfulAttempts}</dd></div>
                <div><dt>{t("lab.production.routeErrors")}</dt><dd>{detail.production.summary.recentRouteErrorSignals}</dd></div>
                {detail.production.summary.lastObservedProductionAttempt !== undefined && (
                  <div><dt>{t("lab.production.lastObserved")}</dt><dd>{formatAsOf(detail.production.summary.lastObservedProductionAttempt, locale)}</dd></div>
                )}
              </dl>
            </section>
          )}
          {detail.observations.length > 0 && (
            <section className="lab-detail-section">
              <h4>{t("lab.detailObservations")}</h4>
              <ul className="lab-detail-list">
                {detail.observations.map(obs => (
                  <li key={obs.eventId}>
                    <span className="mono">{obs.scenarioId}</span>
                    <span>{obs.outcome}</span>
                    <span className="muted">{formatAsOf(obs.completedAt, locale)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {(detail.events.length > 0 || expectedEventCount > 0) && (
            <section className="lab-detail-section">
              <h4>
                {t("lab.detailEvents")}
                {detail.events.length < expectedEventCount ? ` (${detail.events.length}/${expectedEventCount})` : ""}
              </h4>
              <ul className="lab-detail-list">
                {detail.events.map(event => (
                  <li key={event.eventId}>
                    <span className="mono">{event.eventId}</span>
                    <span>{event.eventKind}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {detail.artifacts.length > 0 && (
            <section className="lab-detail-section">
              <h4>{t("lab.detailArtifacts")}</h4>
              <ul className="lab-detail-list">
                {detail.artifacts.map(artifact => (
                  <li key={artifact.digest}>
                    <span className="mono" title={artifact.digest}>{shortSubjectId(artifact.digest)}</span>
                    <span>{artifact.artifactClass ?? "-"}</span>
                    <span>{labSupplement(locale, ARTIFACT_STATUS_LABEL[artifact.status])}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </aside>
  );
}

export function MatrixFilters({ filters, subjects, onChange, pair, onPairChange }: {
  filters: VerdictFilters;
  subjects: SubjectListItemDto[];
  onChange: (updater: (current: VerdictFilters) => VerdictFilters) => void;
  pair: ProtocolPairFilter;
  onPairChange: (next: ProtocolPairFilter) => void;
}) {
  const { t } = useI18n();
  const layerOptions = [
    { value: "", label: t("lab.filter.all") },
    ...EVIDENCE_LAYERS.map(layer => ({ value: layer, label: t(LAYER_LABEL[layer]) })),
  ];
  const verdictOptions = [
    { value: "", label: t("lab.filter.all") },
    ...COMPATIBILITY_VERDICTS.map(verdict => ({ value: verdict, label: t(VERDICT_LABEL[verdict]) })),
  ];
  const subjectOptions = [
    { value: "", label: t("lab.filter.all") },
    ...subjects.map(subject => ({
      value: subject.subjectId,
      label: `${shortSubjectId(subject.subjectId)} · ${subject.subjectKind}`,
    })),
  ];
  return (
  <div className="lab-filters">
    <div className="lab-filter-field">
      <label htmlFor="lab-filter-layer">{t("lab.filter.layer")}</label>
      <Select
        id="lab-filter-layer"
        value={filters.layer}
        options={layerOptions}
        onChange={value => onChange(current => ({ ...current, layer: value as EvidenceLayer | "" }))}
        label={t("lab.filter.layer")}
        portal={false}
      />
    </div>
    <div className="lab-filter-field">
      <label htmlFor="lab-filter-verdict">{t("lab.filter.verdict")}</label>
      <Select
        id="lab-filter-verdict"
        value={filters.verdict}
        options={verdictOptions}
        onChange={value => onChange(current => ({ ...current, verdict: value as CompatibilityVerdict | "" }))}
        label={t("lab.filter.verdict")}
        portal={false}
      />
    </div>
    <div className="lab-filter-field">
      <label htmlFor="lab-filter-subject">{t("lab.filter.subject")}</label>
      <Select
        id="lab-filter-subject"
        value={filters.subjectQuery}
        options={subjectOptions}
        onChange={value => onChange(current => ({ ...current, subjectQuery: value }))}
        label={t("lab.filter.subject")}
        portal={false}
      />
    </div>
    <ProtocolPairFilters value={pair} onChange={onPairChange} />
  </div>
  );
}
