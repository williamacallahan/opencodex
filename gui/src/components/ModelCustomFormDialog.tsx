import { useReducer, useRef } from "react";
import { readJsonOrThrow } from "../fetch-json";
import { useT, type TKey } from "../i18n/shared";
import { formatProviderDisplayName } from "../provider-icons";
import {
  customFormReducer, initialCustomFormState, type CustomFormState, type CustomModelSeed,
} from "../pages/models-custom-model-form";
import { CUSTOM_OPTION, parseContextWindowDraft, REASONING_EFFORT_LEVELS, type ModelRow } from "../pages/models-shared";
import { Notice, Select } from "../ui";
import ModelsModalDialog from "./ModelsModalDialog";

/** Add a custom model to a provider, or edit a stored one. `seed` is read once, when the dialog opens. */
export default function ModelCustomFormDialog({ seed, models, apiBase, load, publishFeedback, onClose }: {
  seed: CustomModelSeed;
  models: ModelRow[];
  apiBase: string;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [form, dispatch] = useReducer(customFormReducer, seed, initialCustomFormState);
  const patch = (next: Partial<CustomFormState>) => dispatch({ type: "patch", patch: next });
  const reasoningInitializedRef = useRef(seed.reasoningInitialized);

  const addCustomModel = async (
    provider: string,
    modelId: string,
    displayName?: string,
    contextWindow?: number,
    inputModalities?: string[],
    reasoningEfforts?: string[],
  ) => {
    patch({ saving: true, error: "" });
    try {
      const r = await fetch(`${apiBase}/api/custom-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, modelId, displayName, contextWindow, inputModalities, reasoningEfforts }),
      });
      try {
        await readJsonOrThrow(r, t("models.customSaveFailed"));
        onClose();
        publishFeedback(true, t("models.customAdded"));
        await load(true);
      } catch (e) {
        patch({ error: e instanceof Error ? e.message : t("models.customSaveFailed") });
      }
    } catch {
      patch({ error: t("models.networkError") });
    } finally {
      patch({ saving: false });
    }
  };

  const updateCustomModel = async (id: string, fields: Record<string, unknown>) => {
    patch({ saving: true, error: "" });
    try {
      const r = await fetch(`${apiBase}/api/custom-models/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields),
      });
      try {
        await readJsonOrThrow(r, t("models.customSaveFailed"));
        onClose();
        publishFeedback(true, t("models.customUpdated"));
        await load(true);
      } catch (e) {
        patch({ error: e instanceof Error ? e.message : t("models.customSaveFailed") });
      }
    } catch {
      patch({ error: t("models.networkError") });
    } finally {
      patch({ saving: false });
    }
  };

  return (
    <ModelsModalDialog label={t("models.customAdd")} dismissDisabled={form.saving} onDismiss={onClose}>
    <div className="modal-head">
      <h3>
        {seed.mode === "add"
          ? t("models.customAddTitle", { provider: formatProviderDisplayName(seed.provider, t) })
          : t("models.customEditTitle", { provider: formatProviderDisplayName(seed.provider, t) })}
      </h3>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => onClose()}
        disabled={form.saving}
        aria-label={t("common.close")}
      >&times;</button>
    </div>

    {form.error && <Notice tone="err">{form.error}</Notice>}

    <div className="models-field-stack">
      <label className="text-label models-field">
        {t("models.customFieldModelId")}
        <input
          className="input"
          value={form.modelId}
          onChange={e => patch({ modelId: e.target.value })}
          disabled={form.saving}
          placeholder={t("models.customFieldModelIdPlaceholder")}
          data-autofocus
        />
      </label>

      <label className="text-label models-field">
        {t("models.customFieldDisplayName")}
        <input
          className="input"
          value={form.displayName}
          onChange={e => patch({ displayName: e.target.value })}
          disabled={form.saving}
          placeholder={t("models.customFieldDisplayNamePlaceholder")}
        />
      </label>

      <label className="text-label models-field">
        {t("models.customFieldContext")}
        <div className="row models-field-row">
          <Select
            value={form.showCustomContext ? CUSTOM_OPTION : form.contextWindow}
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
            onChange={v => {
              if (v === CUSTOM_OPTION) {
                patch({ showCustomContext: true });
                return;
              }
              patch({ showCustomContext: false, contextWindow: v });
            }}
            disabled={form.saving}
            label={t("models.customFieldContext")}
          />
          {form.showCustomContext && (
            <input
              className="input"
              style={{ width: 120 }}
              inputMode="numeric"
              value={form.contextWindow}
              onChange={e => patch({ contextWindow: e.target.value })}
              disabled={form.saving}
              placeholder={t("models.customPlaceholder")}
              aria-label={t("models.customFieldContext")}
            />
          )}
        </div>
      </label>

      <div className="text-label models-field">
        {t("models.customFieldModalities")}
        <div className="row models-field-row">
          {(["text", "image", "audio"] as const).map(mod => (
            <label key={mod} className="row models-modality-option">
              <input
                type="checkbox"
                checked={form.modalities.includes(mod)}
                onChange={e => {
                  dispatch({ type: "toggle-modality", modality: mod, on: e.target.checked });
                }}
                disabled={form.saving}
              />
              <span className="text-control">{mod}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="text-label models-field">
        {t("models.customFieldReasoning")}
        <div className="row models-field-row">
          <label className="row models-modality-option">
            <input
              type="checkbox"
              checked={form.reasoning}
              onChange={e => {
                patch({ reasoning: e.target.checked });
                if (e.target.checked && !reasoningInitializedRef.current) {
                  reasoningInitializedRef.current = true;
                  // First enable: seed from the model's advertised ladder when the
                  // row is known (a provider may support only a subset of levels —
                  // preselecting the full shared list would persist levels the model
                  // does not accept). Unknown model ids fall back to the full set:
                  // the common intent of enabling the override is "allow every known
                  // step", and the wire clamp still bounds what is actually sent.
                  const row = models.find(m => m.provider === seed.provider && m.id === form.modelId);
                  const advertised = Array.isArray(row?.reasoningEfforts)
                    ? row.reasoningEfforts
                    : undefined;
                  patch({ reasoningEfforts: advertised ?? [...REASONING_EFFORT_LEVELS] });
                }
              }}
              disabled={form.saving}
            />
            <span className="text-control">{t("models.customFieldReasoningOverride")}</span>
          </label>
        </div>
        {form.reasoning && (
          <div className="row models-field-row" style={{ flexWrap: "wrap" }}>
            {REASONING_EFFORT_LEVELS.map(effort => (
              <label key={effort} className="row models-modality-option">
                <input
                  type="checkbox"
                  checked={form.reasoningEfforts.includes(effort)}
                  onChange={e => {
                    dispatch({ type: "toggle-effort", effort, on: e.target.checked });
                  }}
                  disabled={form.saving}
                />
                <span className="text-control">{t(`models.reasoningEffort.${effort}` as TKey)}</span>
              </label>
            ))}
          </div>
        )}
      </div>
    </div>

    <div className="modal-actions">
      <button type="button" className="btn btn-ghost" onClick={() => onClose()} disabled={form.saving}>
        {t("common.cancel")}
      </button>
      <button
        type="button"
        className="btn btn-primary"
        disabled={form.saving || !form.modelId.trim()}
        onClick={() => {
          const modelId = form.modelId.trim();
          const displayName = form.displayName.trim();
          const parsedContextWindow = parseContextWindowDraft(form.contextWindow); // "350k" -> undefined, never "omitted / cleared"
          if (parsedContextWindow === undefined) { patch({ error: t("models.contextInvalid") }); return; }
          if (seed.mode === "add") {
            const reasoningEfforts = form.reasoning ? form.reasoningEfforts : undefined;
            void addCustomModel(
              seed.provider,
              modelId,
              displayName || undefined,
              parsedContextWindow ?? undefined,
              form.modalities.length > 0 ? form.modalities : undefined,
              reasoningEfforts,
            );
          } else {
            // `null` clears a stored override back to "inherit from the provider row";
            // an explicit empty ladder stays stored as "no reasoning".
            void updateCustomModel(seed.customId, {
              modelId,
              displayName,
              contextWindow: parsedContextWindow,
              inputModalities: form.modalities,
              reasoningEfforts: form.reasoning ? form.reasoningEfforts : null,
            });
          }
        }}
      >
        {form.saving
          ? t("models.customSaving")
          : (seed.mode === "add" ? t("models.customAddBtn") : t("models.customEditBtn"))}
      </button>
    </div>
    </ModelsModalDialog>
  );
}
