import { useRef, useState } from "react";
import { readJsonOrThrow } from "../fetch-json";
import { useT } from "../i18n/shared";
import type { ProviderModelGroup } from "../models-groups";
import { ownRecordValue } from "../own-record-value";
import { formatProviderDisplayName } from "../provider-icons";
import { parseContextWindowDraft, type ModelRow } from "../pages/models-shared";
import { Notice, Select } from "../ui";
import ModelsModalDialog from "./ModelsModalDialog";

/**
 * Per-provider context-window overrides. `group` is the snapshot taken when the dialog opened:
 * every payload decision compares against it, never against the live `groups`, because the 10s
 * poll can refresh a value mid-dialog.
 */
export default function ModelContextSettingsDialog({ group, groups, apiBase, load, publishFeedback, onClose }: {
  group: ProviderModelGroup<ModelRow>;
  groups: ProviderModelGroup<ModelRow>[];
  apiBase: string;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const provider = group.provider;
  const [modelIds] = useState(() => [...new Set([
    ...group.rows.map(model => model.id),
    ...group.configuredModels,
    // A model that vanished from live discovery can still hold an override. Without this it
    // would sit in the drafts map, invisible in the picker, with no way to inspect or clear it.
    ...Object.keys(group.modelContextWindows ?? {}),
  ])].sort());
  const [contextModelId, setContextModelId] = useState(modelIds[0] ?? "");
  const [contextDefaultDraft, setContextDefaultDraft] = useState(group.contextWindow ? String(group.contextWindow) : "");
  const [contextModelDrafts, setContextModelDrafts] = useState<Record<string, string>>(() => Object.fromEntries(
    Object.entries(group.modelContextWindows ?? {})
      .map(([model, window]) => [model, String(window)]),
  ));
  // Canonical numbers, not the raw strings. "64,000" and "64_000" and "64000" are the same
  // value, and comparing text would treat a reformat as an edit — then Apply would send a
  // stale number over whatever changed while the dialog was open.
  const [snapshot] = useState(() => ({
    contextWindow: group.contextWindow ?? null,
    modelContextWindows: Object.fromEntries(
      Object.entries(group.modelContextWindows ?? {}).map(([model, window]) => [model, window]),
    ),
  }));
  // Which fields the USER typed into. Touch alone is not enough to send — a value typed and
  // then restored is not a change — but it is what makes an untouched field ineligible.
  const touchedModels = useRef(new Set<string>());
  const defaultTouched = useRef(false);
  const [contextSaving, setContextSaving] = useState(false);
  const [contextError, setContextError] = useState("");

  const saveContextSettings = async () => {
    const providerWindow = parseContextWindowDraft(contextDefaultDraft);
    const liveGroup = groups.find(candidate => candidate.provider === provider);
    if (!liveGroup) {
      setContextError(t("models.contextSaveFailed"));
      return;
    }

    // A field is sent only when the user touched it AND its value actually differs from what
    // the modal opened with. Both halves matter, and each one alone is wrong.
    //
    // Sending only the selected model — what this did before — silently dropped any model
    // edited before switching the picker. No error, no warning, the value just did not save.
    //
    // Sending everything that differs from the LIVE state is wrong the other way: the 10s poll
    // can refresh a field mid-modal, and a stale draft would then look dirty and revert a
    // change the user never made. Comparing against the opening snapshot instead means a value
    // typed and then restored sends nothing at all.
    // Only validate the default when the user touched it. A malformed value inherited from a
    // hand-edited config would otherwise block a save that never intended to touch it.
    if (defaultTouched.current && providerWindow === undefined) {
      setContextError(t("models.contextInvalid"));
      return;
    }
    const modelWindows: Record<string, number | null> = Object.create(null); // null prototype: a "__proto__" model ID must store an entry, not invoke the inherited setter
    for (const modelId of touchedModels.current) {
      const draft = ownRecordValue(contextModelDrafts, modelId) ?? "";
      const parsed = parseContextWindowDraft(draft);
      if (parsed === undefined) {
        setContextError(t("models.contextInvalid"));
        return;
      }
      // Compare VALUES, not text. Retyping 64000 as "64,000" is not a change.
      if (parsed === (ownRecordValue(snapshot.modelContextWindows, modelId) ?? null)) continue;
      modelWindows[modelId] = parsed;
    }
    const defaultChanged = defaultTouched.current
      && providerWindow !== snapshot.contextWindow;

    // Nothing survived the comparison: every edit was reverted before Apply. Writing an
    // unchanged payload would still stamp over concurrent edits.
    if (!defaultChanged && Object.keys(modelWindows).length === 0) {
      onClose();
      // Not "updated" — nothing was. Saying otherwise would be a small lie the user could
      // act on, e.g. believing a value they typed and reverted had been written.
      publishFeedback(true, t("models.contextUnchanged"));
      return;
    }

    setContextSaving(true);
    setContextError("");
    try {
      const body: Record<string, unknown> = {};
      if (defaultChanged) body.contextWindow = providerWindow;
      if (Object.keys(modelWindows).length > 0) body.modelContextWindows = modelWindows;
      const response = await fetch(
        `${apiBase}/api/providers?name=${encodeURIComponent(provider)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      await readJsonOrThrow(response, t("models.contextSaveFailed"));
    } catch (error) {
      setContextError(error instanceof Error ? error.message : t("models.contextSaveFailed"));
      return;
    } finally {
      setContextSaving(false);
    }

    // Past the write boundary: the values ARE saved. A refresh that fails afterwards is a
    // display problem, and reporting it through `contextError` would set an error on a modal
    // that is already closed — invisible to the user, and it contradicts the success they just
    // saw. Let the ordinary load error surface handle it.
    onClose();
    publishFeedback(true, t("models.contextSaved"));
    await load(true);
  };

  return (
    <ModelsModalDialog label={t("models.contextSettings")} dismissDisabled={contextSaving} onDismiss={onClose}>
    <div className="modal-head">
      <h3>{t("models.contextSettingsTitle", {
        provider: formatProviderDisplayName(provider, t),
      })}</h3>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => onClose()}
        disabled={contextSaving}
        aria-label={t("common.close")}
      >&times;</button>
    </div>

    {contextError && <Notice tone="err">{contextError}</Notice>}
    <p className="modal-desc leading-relaxed">{t("models.contextHint")}</p>

    <div className="models-context-fields">
      <label className="text-label models-field">
        {t("models.contextDefault")}
        <input
          className="input"
          inputMode="numeric"
          value={contextDefaultDraft}
          onChange={event => {
            setContextDefaultDraft(event.target.value);
            defaultTouched.current = true;
          }}
          disabled={contextSaving}
          placeholder={t("models.contextAutomatic")}
          data-autofocus
        />
      </label>

      {modelIds.length > 0 && (
        <>
          <div className="text-label models-field">
            {t("models.contextModel")}
            <Select
              value={contextModelId}
              options={modelIds.map(model => ({ value: model, label: model }))}
              onChange={setContextModelId}
              disabled={contextSaving}
              label={t("models.contextModel")}
            />
          </div>
          <label className="text-label models-field">
            {t("models.contextModelOverride")}
            <input
              className="input"
              inputMode="numeric"
              value={ownRecordValue(contextModelDrafts, contextModelId) ?? ""}
              onChange={event => {
                setContextModelDrafts(current => ({
                  ...current,
                  [contextModelId]: event.target.value,
                }));
                touchedModels.current.add(contextModelId);
              }}
              disabled={contextSaving}
              placeholder={t("models.contextAutomatic")}
            />
          </label>
        </>
      )}
    </div>

    <div className="modal-actions">
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => onClose()}
        disabled={contextSaving}
      >{t("common.cancel")}</button>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => void saveContextSettings()}
        disabled={contextSaving}
      >
        {contextSaving ? t("models.customSaving") : t("models.customApply")}
      </button>
    </div>
    </ModelsModalDialog>
  );
}
