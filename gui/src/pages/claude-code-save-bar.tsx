import { useT } from "../i18n/shared";

/** Save, revert, and dirty-state readout pinned below the page. */
export function ClaudeCodeSaveBar({ dirty, saving, saveError, onRevert, onSave }: {
  dirty: boolean;
  saving: boolean;
  saveError: string;
  onRevert: () => void;
  onSave: () => void;
}) {
  const t = useT();
  return (
    <div className="ccw-savebar" role="region" aria-label={t("claude.saveBar.label")}>
      {saveError && <span className="ccw-savebar-error" role="alert">{saveError}</span>}
      <span className={`ccw-savebar-state${dirty ? " dirty" : ""}`} aria-live="polite" aria-atomic="true">
        {dirty ? t("claude.saveBar.dirty") : t("claude.saveBar.clean")}
      </span>
      <button type="button" className="btn btn-ghost btn-sm" disabled={!dirty || saving} onClick={onRevert}>
        {t("claude.saveBar.revert")}
      </button>
      <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={onSave}>
        {t("common.save")}
      </button>
    </div>
  );
}
