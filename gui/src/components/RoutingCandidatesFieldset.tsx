import { Select } from "../ui";
import { useT } from "../i18n/shared";
import {
  modelOptionsForProvider,
  newDraftCandidate,
  type ModelOption,
  type RoutingProfileDraft,
} from "../routing-profile-editor-data";

/** The ordered provider/model candidates of a routing profile. */
export default function RoutingCandidatesFieldset({
  candidates,
  providerNames,
  models,
  defaultModelFor,
  onDraft,
}: {
  candidates: RoutingProfileDraft["candidates"];
  providerNames: string[];
  models: ModelOption[];
  /** The model a candidate gets when its provider changes or when it is first added. */
  defaultModelFor: (provider: string) => string;
  onDraft: (update: (current: RoutingProfileDraft) => RoutingProfileDraft) => void;
}) {
  const t = useT();
  const updateCandidate = (
    index: number,
    field: "provider" | "model",
    value: string,
  ) => {
    onDraft(current => {
      const next = current.candidates.map((candidate, candidateIndex) => {
        if (candidateIndex !== index) return candidate;
        if (field === "provider") {
          return { ...candidate, provider: value, model: defaultModelFor(value) };
        }
        return { ...candidate, model: value };
      });
      return { ...current, candidates: next };
    });
  };

  const addCandidate = () => {
    const firstProvider = providerNames[0] ?? "";
    onDraft(current => ({
      ...current,
      candidates: [
        ...current.candidates,
        newDraftCandidate(firstProvider, defaultModelFor(firstProvider)),
      ],
    }));
  };

  const removeCandidate = (index: number) => {
    onDraft(current => ({
      ...current,
      candidates: current.candidates.filter((_, candidateIndex) => candidateIndex !== index),
    }));
  };

  return (
  <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
    <legend className="field-label">{t("routing.candidates")}</legend>
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {candidates.map((candidate, index) => {
        const candidateProviders = [...new Set([candidate.provider, ...providerNames])].filter(Boolean);
        const listId = `routing-model-options-${index}`;
        return (
          <div key={candidate.key} className="model-card">
            <div className="model-grid">
              <label className="field-label">
                <code>provider</code>
                <Select
                  fullWidth
                  required
                  value={candidate.provider}
                  onChange={provider => updateCandidate(index, "provider", provider)}
                  options={[
                    { value: "", label: t("routing.none"), disabled: true },
                    ...candidateProviders.map(provider => ({ value: provider, label: provider })),
                  ]}
                />
              </label>
              <label className="field-label">
                <code>model</code>
                <input
                  className="input"
                  required
                  list={listId}
                  value={candidate.model}
                  onChange={event => updateCandidate(index, "model", event.target.value)}
                />
                <datalist id={listId}>
                  {modelOptionsForProvider(models, candidate.provider).map(model => <option key={model.id} value={model.id} />)}
                </datalist>
              </label>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={candidates.length === 1}
              onClick={() => removeCandidate(index)}
              aria-label={t("routing.removeCandidate", { provider: candidate.provider, model: candidate.model })}
            >
              {t("common.remove")}
            </button>
          </div>
        );
      })}
      <button type="button" className="btn btn-ghost btn-sm" onClick={addCandidate}>
        <span aria-hidden="true">+</span> {t("routing.candidate")}
      </button>
    </div>
  </fieldset>

  );
}
