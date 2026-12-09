import { Notice, Select } from "../ui";
import { useI18n, useT } from "../i18n/shared";
import { ROUTING_COMPATIBILITY_FIELD_LABELS } from "../i18n/routing-compatibility-labels";
import type { RoutingProfileDraft, UnknownEvidenceMode } from "../routing-profile-editor-data";
import { suiteSelected, UNKNOWN_EVIDENCE_OPTIONS, type LabCatalogSuiteOption } from "../pages/routing-profile-data";

/** Compatibility-evidence requirements: the enable switch, required suites, and evidence policies. */
export default function RoutingCompatibilityFieldset({
  compatibility,
  catalogSuites,
  catalogError,
  onDraft,
}: {
  compatibility: RoutingProfileDraft["compatibility"];
  catalogSuites: LabCatalogSuiteOption[];
  catalogError: boolean;
  onDraft: (update: (current: RoutingProfileDraft) => RoutingProfileDraft) => void;
}) {
  const { locale } = useI18n();
  const t = useT();
  const compatibilityFieldLabels = ROUTING_COMPATIBILITY_FIELD_LABELS[locale];
  const unknownEvidenceOptions = UNKNOWN_EVIDENCE_OPTIONS.map(mode => ({ value: mode, label: t(`routing.unknownEvidence.${mode}` as const) }));
  return (
  <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
    <legend className="field-label">{t("routing.compatibility.title")}</legend>
    <label className="checkbox">
      <input
        type="checkbox"
        checked={compatibility.enabled}
        onChange={event => onDraft(current => ({
          ...current,
          compatibility: { ...current.compatibility, enabled: event.target.checked },
        }))}
      />
      {t("routing.compatibility.enabled")}
    </label>
    {compatibility.enabled ? (
      <div className="model-grid" style={{ marginTop: 10 }}>
        <div className="field-label" style={{ gridColumn: "1 / -1" }}>
          {t("routing.compatibility.requiredSuites")}
          {catalogError ? (
            <div style={{ marginTop: 6 }}>
              <Notice tone="warn">{t("routing.compatibility.catalogUnavailable")}</Notice>
            </div>
          ) : null}
          {catalogSuites.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
              {catalogSuites.map(suite => (
                <label key={suite.key} className="checkbox">
                  <input
                    type="checkbox"
                    checked={suiteSelected(compatibility.requiredSuites, suite)}
                    onChange={event => {
                      const checked = event.target.checked;
                      onDraft(current => {
                        const requiredSuites = checked
                          ? [...current.compatibility.requiredSuites, { suiteId: suite.suiteId, evidenceLayer: suite.evidenceLayer }]
                          : current.compatibility.requiredSuites.filter(row =>
                            !(row.suiteId === suite.suiteId && row.evidenceLayer === suite.evidenceLayer));
                        return {
                          ...current,
                          compatibility: { ...current.compatibility, requiredSuites },
                        };
                      });
                    }}
                  />
                  <span>
                    {suite.suiteId}
                    {" "}
                    <span className="muted">
                      ({t(`routing.compatibility.layer.${suite.evidenceLayer}` as const)})
                    </span>
                  </span>
                </label>
              ))}
            </div>
          ) : null}
        </div>
        <label className="field-label">
          {t("routing.compatibility.minStatus")}
          <Select
            fullWidth
            value={compatibility.minStatus}
            onChange={value => onDraft(current => ({
              ...current,
              compatibility: {
                ...current.compatibility,
                minStatus: value as RoutingProfileDraft["compatibility"]["minStatus"],
              },
            }))}
            options={[
              { value: "", label: t("routing.none") },
              { value: "PROBED", label: t("lab.verdict.PROBED") },
              { value: "VERIFIED", label: t("lab.verdict.VERIFIED") },
            ]}
          />
        </label>
        <label className="field-label">
          {compatibilityFieldLabels.maxEvidenceAgeMs}
          <input
            className="input"
            type="number"
            min={0}
            value={compatibility.maxEvidenceAgeMs}
            onChange={event => onDraft(current => ({
              ...current,
              compatibility: { ...current.compatibility, maxEvidenceAgeMs: event.target.value },
            }))}
          />
        </label>
        <label className="field-label">
          {compatibilityFieldLabels.unknownEvidence}
          <Select
            fullWidth
            value={compatibility.unknownEvidence}
            onChange={value => onDraft(current => ({
              ...current,
              compatibility: {
                ...current.compatibility,
                unknownEvidence: value as UnknownEvidenceMode,
              },
            }))}
            options={unknownEvidenceOptions}
          />
        </label>
        <label className="field-label">
          {compatibilityFieldLabels.degradedEvidence}
          <Select
            fullWidth
            value={compatibility.degradedEvidence}
            onChange={value => onDraft(current => ({
              ...current,
              compatibility: {
                ...current.compatibility,
                degradedEvidence: value as UnknownEvidenceMode,
              },
            }))}
            options={unknownEvidenceOptions}
          />
        </label>
      </div>
    ) : null}
  </fieldset>

  );
}
