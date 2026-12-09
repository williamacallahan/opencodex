import { useT } from "../../i18n/shared";
import type { SettingsMessage } from "./ProviderBehaviorFields";

/** Conflict prompt, unsaved-changes bar and save result line at the foot of the provider Settings form. */
export default function ProviderSettingsActionBars({
  conflict, pacingConflictPaths, dirty, saving, modeSaving, targetLabel, msg, onUseSaved, onKeepDraft, onDiscard, onSave,
}: {
  conflict: boolean;
  pacingConflictPaths: string[];
  dirty: boolean;
  saving: boolean;
  modeSaving: boolean;
  targetLabel: string;
  msg: SettingsMessage | null;
  onUseSaved: () => void;
  onKeepDraft: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const t = useT();
  return (
    <>
      {conflict && (
        <div className="pwi-settings-conflict" role="alert">
          <p>{t("pws.draftConflict")}</p>
          {pacingConflictPaths.length > 0 && (
            <div className="pwi-settings-conflict-fields">
              <p>{t("pws.draftConflictFields")}</p>
              <ul>{pacingConflictPaths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
            </div>
          )}
          <div className="pwi-settings-sticky-bar-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={onUseSaved} disabled={saving}>{t("pws.draftConflictUseSaved")}</button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onKeepDraft} disabled={saving}>{t("pws.draftConflictKeepDraft")}</button>
          </div>
        </div>
      )}
      {dirty && (
        <div className="pwi-settings-sticky-bar">
          <span className="muted">{t("pws.settingsUnsavedBar")} <span className="pwi-settings-target">{t("pws.draftTarget", { target: targetLabel })}</span></span>
          <div className="pwi-settings-sticky-bar-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={onDiscard} disabled={saving}>{t("pws.discardSettings")}</button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onSave} disabled={saving || modeSaving || conflict}>{saving ? t("pws.saving") : t("pws.saveSettings")}</button>
          </div>
        </div>
      )}
      {msg && (
        <div role={msg.ok ? "status" : "alert"} className={msg.ok ? "pwi-settings-msg pwi-settings-msg--ok" : "pwi-settings-msg pwi-settings-msg--err"}>
          {msg.text}
        </div>
      )}
    </>
  );
}
