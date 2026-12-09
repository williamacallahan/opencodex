import type { Dispatch, SetStateAction } from "react";
import { useT, type TKey } from "../i18n/shared";
import { Select } from "../ui";
import { CUSTOM_OPTION, REASONING_EFFORT_LEVELS, type ModelRow } from "../pages/models-shared";

/** The modalities the API accepts. `video` is absent: the wire carries text and image parts. */
const MODALITIES = ["text", "image", "audio"] as const;

/** The editable capability fields of the per-model settings dialog. */
export function ModelSettingsFields({
  row,
  busy,
  contextDraft,
  customContext,
  modalities,
  reasoning,
  ladder,
  defaultEffort,
  onContextDraftChange,
  onCustomContextChange,
  onModalitiesChange,
  onToggleReasoning,
  onToggleLevel,
  onDefaultEffortChange,
}: {
  row: ModelRow;
  busy: boolean;
  contextDraft: string;
  customContext: boolean;
  modalities: string[];
  reasoning: boolean;
  ladder: string[];
  defaultEffort: string;
  onContextDraftChange: (value: string) => void;
  onCustomContextChange: (custom: boolean) => void;
  onModalitiesChange: Dispatch<SetStateAction<string[]>>;
  onToggleReasoning: (next: boolean) => void;
  onToggleLevel: (level: string, on: boolean) => void;
  onDefaultEffortChange: (value: string) => void;
}) {
  const t = useT();
  const inheritedModalities = Array.isArray(row.inputModalities) ? row.inputModalities.join(", ") : "";
  const inheritedModalityList = Array.isArray(row.inputModalities)
    ? row.inputModalities.filter((value): value is string => (MODALITIES as readonly string[]).includes(value))
    : [];

  return (
    <div className="models-field-stack">
      <div className="text-label models-field">
        {t("models.customFieldModelId")}
        <code className="mono text-control">{row.namespaced}</code>
      </div>

      <label className="text-label models-field">
        {t("models.customFieldContext")}
        <div className="row models-field-row">
          <Select
            value={customContext ? CUSTOM_OPTION : contextDraft}
            options={[
              { value: "", label: "—" },
              { value: "100000", label: "100k" },
              { value: "128000", label: "128k" },
              { value: "200000", label: "200k" },
              { value: "256000", label: "256k" },
              { value: "352000", label: "352k" },
              { value: "500000", label: "500k" },
              { value: "1000000", label: "1M" },
              { value: CUSTOM_OPTION, label: t("models.custom") },
            ]}
            onChange={value => {
              if (value === CUSTOM_OPTION) { onCustomContextChange(true); return; }
              onCustomContextChange(false);
              onContextDraftChange(value);
            }}
            disabled={busy}
            label={t("models.customFieldContext")}
            // A portaled menu lands under the modal's top layer, where the backdrop takes its clicks.
            portal={false}
          />
          {customContext && (
            <input
              className="input"
              style={{ width: 120 }}
              inputMode="numeric"
              value={contextDraft}
              onChange={event => onContextDraftChange(event.target.value)}
              disabled={busy}
              placeholder={t("models.customPlaceholder")}
              aria-label={t("models.customFieldContext")}
            />
          )}
        </div>
        {row.contextWindowDeclared === undefined && (
          <span className="muted text-caption">{t("models.settingsContextInherit", {
            value: row.contextWindow ? String(row.contextWindow) : t("models.settingsContextUnknown"),
          })}</span>
        )}
      </label>

      <div className="text-label models-field">
        {t("models.customFieldModalities")}
        <div className="row models-field-row">
          {MODALITIES.map(modality => (
            <label key={modality} className="row models-modality-option">
              <input
                type="checkbox"
                checked={modalities.includes(modality)}
                onChange={event => {
                  const checked = event.target.checked;
                  onModalitiesChange(prev => {
                    if (!checked) return prev.filter(value => value !== modality);
                    // An empty set means "follow the upstream declaration". The first tick
                    // starts from what the row already follows, so adding image to a text
                    // model does not silently declare it image-only.
                    const start = prev.length > 0 ? prev : inheritedModalityList;
                    return [...new Set([...start, modality])];
                  });
                }}
                disabled={busy}
              />
              <span className="text-control">{modality}</span>
            </label>
          ))}
        </div>
        {modalities.length === 0 && (
          // No box ticked is a real state — undeclared — not an empty model. Say what is
          // being followed instead, or the blank row reads as "this model accepts nothing".
          <span className="muted text-caption">
            {t("models.settingsModalitiesInherit", {
              modalities: inheritedModalities || t("models.settingsModalitiesUnknown"),
            })}
          </span>
        )}
      </div>

      <div className="text-label models-field">
        {t("models.customFieldReasoning")}
        <div className="row models-field-row">
          <label className="row models-modality-option">
            <input
              type="checkbox"
              checked={reasoning}
              onChange={event => onToggleReasoning(event.target.checked)}
              disabled={busy}
            />
            <span className="text-control">{t("models.customFieldReasoningOverride")}</span>
          </label>
        </div>
        {reasoning && (
          <div className="row models-field-row" style={{ flexWrap: "wrap" }}>
            {REASONING_EFFORT_LEVELS.map(level => (
              <label key={level} className="row models-modality-option">
                <input
                  type="checkbox"
                  checked={ladder.includes(level)}
                  onChange={event => onToggleLevel(level, event.target.checked)}
                  disabled={busy}
                />
                <span className="text-control">{t(("models.reasoningEffort." + level) as TKey)}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {reasoning && (
        <label className="text-label models-field">
          {t("models.settingsDefaultEffort")}
          <div className="row models-field-row">
            <Select
              value={defaultEffort}
              options={[
                { value: "", label: "—" },
                ...ladder.map(level => ({ value: level, label: t(("models.reasoningEffort." + level) as TKey) })),
              ]}
              onChange={onDefaultEffortChange}
              disabled={busy}
              label={t("models.settingsDefaultEffort")}
              portal={false}
            />
          </div>
        </label>
      )}
    </div>
  );
}
