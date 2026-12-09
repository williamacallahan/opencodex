import { useState, type Dispatch } from "react";
import { useT } from "../../i18n/shared";
import { positiveInteger, positiveRpm, type ProviderSettingsDraft } from "../../provider-workspace/target-drafts";
import { ProviderKeyPacing, type KeyPacingStatus } from "./ProviderKeyPacing";
import type { PatchProviderDraft, ProviderDraftAction } from "./provider-settings-draft";
import type { SettingsMessage } from "./ProviderBehaviorFields";

export type PacingStatus = { enabled: boolean; queued: number; nextSlotInMs: number; lastStartedAt?: number; lastModelId?: string; keys?: KeyPacingStatus[] };

/** Request pacing card of the provider Settings form: provider-wide limits, key limits and per-model overrides. */
export default function ProviderPacingSettings({
  providerName, availableModels, draft, patchDraft, dispatchDraft, pacingStatus, onMessage,
}: {
  providerName: string;
  availableModels: string[];
  draft: ProviderSettingsDraft;
  patchDraft: PatchProviderDraft;
  dispatchDraft: Dispatch<ProviderDraftAction>;
  pacingStatus: PacingStatus | null;
  onMessage: (message: SettingsMessage) => void;
}) {
  const t = useT();
  const { authMode, pacingEnabled, keyPacing, pacingRpm, pacingDelay, pacingConcurrency, pacingModels } = draft;
  const [pacingModelId, setPacingModelId] = useState("");
  const [pacingModelRpm, setPacingModelRpm] = useState("");
  const [pacingModelDelay, setPacingModelDelay] = useState("");
  const [pacingModelConcurrency, setPacingModelConcurrency] = useState("");

  const addPacingModel = () => {
    const modelId = pacingModelId.trim();
    const rpm = positiveRpm(pacingModelRpm);
    const delay = positiveInteger(pacingModelDelay);
    const cap = positiveInteger(pacingModelConcurrency);
    if ((pacingModelRpm.trim() !== "" && (rpm === undefined || Number(pacingModelRpm) > 60_000))
      || (pacingModelDelay.trim() !== "" && (delay === undefined || Number(pacingModelDelay) > 3_600_000))
      || (pacingModelConcurrency.trim() !== "" && cap === undefined)) {
      onMessage({ ok: false, text: pacingModelConcurrency.trim() !== "" && cap === undefined ? t("pws.pacingCapInvalid") : t("pws.pacingValueInvalid") });
      return;
    }
    if (!modelId || (rpm === undefined && delay === undefined && cap === undefined)) return;
    dispatchDraft({
      type: "pacingModel",
      model: modelId,
      rule: {
        ...(rpm !== undefined ? { requestsPerMinute: rpm } : {}),
        ...(delay !== undefined ? { minIntervalMs: delay } : {}),
        ...(cap !== undefined ? { maxConcurrentRequests: cap } : {}),
      },
    });
    setPacingModelId(""); setPacingModelRpm(""); setPacingModelDelay(""); setPacingModelConcurrency("");
  };

  return (
    <section className="pwi-pacing-card" aria-labelledby="pwi-pacing-title">
      <div className="pwi-pacing-head">
        <div><h3 id="pwi-pacing-title">{t("pws.pacingTitle")}</h3><p>{t("pws.pacingDesc")}</p></div>
        <label className="pwi-pacing-toggle"><input type="checkbox" checked={pacingEnabled} onChange={e => patchDraft({ pacingEnabled: e.target.checked })} /> {t("pws.pacingEnabled")}</label>
      </div>
      <div className="pwi-pacing-grid">
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingRpm")}</span><input className="input" type="number" min="0.016667" step="any" value={pacingRpm} onChange={e => patchDraft({ pacingRpm: e.target.value })} placeholder="38" /></label>
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingDelay")}</span><input className="input" type="number" min="1" step="1" value={pacingDelay} onChange={e => patchDraft({ pacingDelay: e.target.value })} placeholder="1600" /></label>
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingConcurrency")}</span><input className="input" type="number" min="1" step="1" value={pacingConcurrency} onChange={e => patchDraft({ pacingConcurrency: e.target.value })} placeholder="8" /></label>
      </div>
      <p className="pwi-settings-hint">{t("pws.pacingSlowerWins")}</p>
      <div className="pwi-pacing-status" aria-live="polite">
        <span><strong>{pacingStatus?.queued ?? 0}</strong> {t("pws.pacingQueued")}</span>
        <span><strong>{pacingStatus?.nextSlotInMs ?? 0} ms</strong> {t("pws.pacingNextSlot")}</span>
        <span><strong>{pacingStatus?.lastModelId ?? t("pws.pacingNone")}</strong> {t("pws.pacingLastModel")}</span>
      </div>
      {authMode !== "oauth" && authMode !== "forward" && <ProviderKeyPacing value={keyPacing} onChange={value => patchDraft({ keyPacing: value })} status={pacingStatus?.keys} />}
      <h4>{t("pws.pacingModelOverrides")}</h4>
      <div className="pwi-pacing-grid pwi-pacing-grid--model">
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingModel")}</span><input className="input" list={`pacing-models-${providerName}`} value={pacingModelId} onChange={e => setPacingModelId(e.target.value)} /><datalist id={`pacing-models-${providerName}`}>{availableModels.map(model => <option key={model} value={model} />)}</datalist></label>
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingRpm")}</span><input className="input" type="number" min="0.016667" step="any" value={pacingModelRpm} onChange={e => setPacingModelRpm(e.target.value)} /></label>
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingDelay")}</span><input className="input" type="number" min="1" step="1" value={pacingModelDelay} onChange={e => setPacingModelDelay(e.target.value)} /></label>
        <label className="pwi-settings-field"><span className="pwi-settings-label">{t("pws.pacingConcurrency")}</span><input className="input" type="number" min="1" step="1" value={pacingModelConcurrency} onChange={e => setPacingModelConcurrency(e.target.value)} /></label>
        <button type="button" className="btn btn-ghost btn-sm" onClick={addPacingModel}>{t("pws.pacingAdd")}</button>
      </div>
      {Object.entries(pacingModels).length > 0 && <div className="pwi-pacing-overrides">{Object.entries(pacingModels).map(([model, rule]) => <div key={model} className="pwi-pacing-row"><code>{model}</code><span>{[
        rule.requestsPerMinute !== undefined ? `${rule.requestsPerMinute} ${t("pws.pacingRpmUnit")}` : undefined,
        rule.minIntervalMs !== undefined ? `${rule.minIntervalMs} ms` : undefined,
        rule.maxConcurrentRequests !== undefined ? `${rule.maxConcurrentRequests} ${t("pws.pacingCapUnit")}` : undefined,
      ].filter(part => part !== undefined).join(" · ")}</span><button type="button" className="btn btn-ghost btn-sm" onClick={() => dispatchDraft({ type: "pacingModel", model, rule: null })} aria-label={t("pws.pacingRemoveModel", { model })}>{t("pws.pacingRemove")}</button></div>)}</div>}
    </section>
  );
}
