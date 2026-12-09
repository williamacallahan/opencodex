import { Select } from "../ui";
import { useT } from "../i18n/shared";
import {
  type ModelOption,
  type OptionalBoolean,
  type RoutingProfileDraft,
  type RoutingProfileDto,
  type UnknownCostCapMode,
  type UnknownEvidenceMode,
} from "../routing-profile-editor-data";
import {
  BOOLEAN_REQUIREMENTS,
  NUMERIC_REQUIREMENTS,
  NUMERIC_REQUIREMENT_SPEC,
  OPTIMIZE_KEYS,
  STRING_REQUIREMENTS,
  UNKNOWN_COST_CAP_OPTIONS,
  UNKNOWN_EVIDENCE_KEYS,
  UNKNOWN_EVIDENCE_OPTIONS,
  type LabCatalogSuiteOption,
} from "../pages/routing-profile-data";
import RoutingCandidatesFieldset from "./RoutingCandidatesFieldset";
import RoutingCompatibilityFieldset from "./RoutingCompatibilityFieldset";

/** Every editable section of one routing profile draft. */
export default function RoutingProfileFields({
  draft,
  selected,
  providerNames,
  models,
  defaultModelFor,
  catalogSuites,
  catalogError,
  onDraft,
}: {
  draft: RoutingProfileDraft;
  selected: RoutingProfileDto | null;
  providerNames: string[];
  models: ModelOption[];
  defaultModelFor: (provider: string) => string;
  catalogSuites: LabCatalogSuiteOption[];
  catalogError: boolean;
  onDraft: (update: (current: RoutingProfileDraft) => RoutingProfileDraft) => void;
}) {
  const t = useT();
  const unknownEvidenceOptions = UNKNOWN_EVIDENCE_OPTIONS.map(mode => ({ value: mode, label: t(`routing.unknownEvidence.${mode}` as const) }));
  return (
    <>
    <div className="page-head">
      <h3>{t("routing.detail")}: {selected?.model ?? <code>policy/…</code>}</h3>
      {selected ? <span className="badge badge-muted">{t("routing.revision")}: {selected.revision}</span> : null}
    </div>

    <div className="model-grid">
      <label className="field-label">
        <code>id</code>
        <input
          className="input"
          required
          disabled={selected !== null}
          value={draft.id}
          onChange={event => onDraft(current => ({ ...current, id: event.target.value }))}
        />
      </label>
      <label className="field-label">
        <code>alias</code>
        <input
          className="input"
          value={draft.alias}
          onChange={event => onDraft(current => ({ ...current, alias: event.target.value }))}
        />
      </label>
    </div>


      <RoutingCandidatesFieldset
        candidates={draft.candidates}
        providerNames={providerNames}
        models={models}
        defaultModelFor={defaultModelFor}
        onDraft={onDraft}
      />

    <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="field-label">{t("routing.require")}</legend>
      <div className="model-grid">
        {NUMERIC_REQUIREMENTS.map(key => (
          <label key={key} className="field-label">
            <code>{key}</code>
            <input
              className="input"
              type="number"
              min={NUMERIC_REQUIREMENT_SPEC[key].min}
              max={NUMERIC_REQUIREMENT_SPEC[key].max}
              step={NUMERIC_REQUIREMENT_SPEC[key].step}
              value={draft.require[key]}
              onChange={event => onDraft(current => ({
                ...current,
                require: { ...current.require, [key]: event.target.value },
              }))}
            />
          </label>
        ))}
        {STRING_REQUIREMENTS.map(key => (
          <label key={key} className="field-label">
            <code>{key}</code>
            <input
              className="input"
              value={draft.require[key]}
              onChange={event => onDraft(current => ({
                ...current,
                require: { ...current.require, [key]: event.target.value },
              }))}
            />
          </label>
        ))}
        {BOOLEAN_REQUIREMENTS.map(key => (
          <label key={key} className="field-label">
            <code>{key}</code>
            <Select
              fullWidth
              value={draft.require[key]}
              onChange={value => onDraft(current => ({
                ...current,
                require: {
                  ...current.require,
                  [key]: value as OptionalBoolean,
                },
              }))}
              options={[
                { value: "", label: t("routing.none") },
                { value: "true", label: t("routing.yes") },
                { value: "false", label: t("routing.no") },
              ]}
            />
          </label>
        ))}
      </div>
    </fieldset>

    <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="field-label">{t("routing.optimize")}</legend>
      <div className="model-grid">
        {OPTIMIZE_KEYS.map(key => (
          <label key={key} className="field-label">
            <code>{key}</code>
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              required
              value={draft.optimize[key]}
              onChange={event => onDraft(current => ({
                ...current,
                optimize: { ...current.optimize, [key]: event.target.value },
              }))}
            />
          </label>
        ))}
      </div>
    </fieldset>

    <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="field-label">{t("routing.limits")}</legend>
      <label className="field-label">
        <code>maxEstimatedCostUsd</code>
        <input
          className="input"
          type="number"
          min={0}
          step="any"
          value={draft.limits.maxEstimatedCostUsd}
          onChange={event => onDraft(current => ({
            ...current,
            limits: { ...current.limits, maxEstimatedCostUsd: event.target.value },
          }))}
        />
      </label>
      <label className="field-label">
        <code>onUnknownCost</code>
        <Select
          fullWidth
          value={draft.limits.onUnknownCost}
          onChange={value => onDraft(current => ({
            ...current,
            limits: {
              ...current.limits,
              onUnknownCost: value as UnknownCostCapMode,
            },
          }))}
          options={UNKNOWN_COST_CAP_OPTIONS.map(mode => ({ value: mode, label: t(`routing.unknownEvidence.${mode}` as const) }))}
        />
      </label>
    </fieldset>

    <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="field-label">{t("routing.unknownEvidence")}</legend>
      <div className="model-grid">
        {UNKNOWN_EVIDENCE_KEYS.map(key => (
          <label key={key} className="field-label">
            <code>{key}</code>
            <Select
              fullWidth
              value={draft.unknownEvidence[key]}
              onChange={value => onDraft(current => ({
                ...current,
                unknownEvidence: {
                  ...current.unknownEvidence,
                  [key]: value as UnknownEvidenceMode,
                },
              }))}
              options={unknownEvidenceOptions}
            />
          </label>
        ))}
      </div>
    </fieldset>


      <RoutingCompatibilityFieldset
        compatibility={draft.compatibility}
        catalogSuites={catalogSuites}
        catalogError={catalogError}
        onDraft={onDraft}
      />
    </>
  );
}
