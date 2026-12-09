import { useT } from "../i18n/shared";
import ModelsModalDialog from "./ModelsModalDialog";

/** The "?" explanation of the sub-agent surface (multi_agent_v2) switch. */
export default function ModelsV2HelpDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <ModelsModalDialog label={t("models.v2Label")} onDismiss={onClose}>
    <div className="modal-head">
      <h3>{t("models.v2Label")}</h3>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => onClose()} aria-label={t("common.close")}>&times;</button>
    </div>
    <div className="modal-desc leading-relaxed" style={{ whiteSpace: "pre-line" }}>
      {t("models.v2Help")}
    </div>
    <div className="models-help-link">
      <a className="text-control" href="https://opencodex.me/guides/sub-agent-surface/" target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
        {t("models.v2DocsLink")}
      </a>
    </div>
    <div className="modal-actions">
      <button type="button" className="btn btn-primary" onClick={() => onClose()}>{t("common.ok")}</button>
    </div>
    </ModelsModalDialog>
  );
}
