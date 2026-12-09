import { useI18n } from "../i18n/shared";
import { DESKTOP_MODES, type DesktopMode } from "../pages/claude-desktop-model";

/** Gateway or first-party: the mode the next apply uses, unchecked until /status answers. */
export default function ClaudeDesktopModePicker({
  disabled,
  modePickable,
  modeKnown,
  selectedMode,
  effectiveMode,
  modeDirty,
  onChoose,
}: {
  disabled: boolean;
  modePickable: boolean;
  modeKnown: boolean;
  selectedMode: DesktopMode;
  effectiveMode: DesktopMode;
  modeDirty: boolean;
  onChoose: (mode: DesktopMode) => void;
}) {
  const { t } = useI18n();
  return (
    <fieldset className="claude-mode-picker" disabled={disabled}>
      <legend>{t("claudeDesktop.mode.legend")}</legend>
      {DESKTOP_MODES.map(mode => (
        <label key={mode} className={`claude-mode-option${modePickable && selectedMode === mode ? " active" : ""}`}>
          <input
            type="radio"
            name="claude-desktop-mode"
            value={mode}
            checked={modePickable && selectedMode === mode}
            onChange={() => onChoose(mode)}
          />
          <span className="claude-mode-title">
            {mode === "first-party" ? t("claudeDesktop.mode.firstParty") : t("claudeDesktop.mode.gateway")}
            {mode === "gateway" && <span className="claude-mode-default">{t("claudeDesktop.mode.defaultBadge")}</span>}
            {modeKnown && effectiveMode === mode && <span className="claude-mode-current">{t("claudeDesktop.mode.current")}</span>}
          </span>
          <span className="claude-mode-hint">
            {mode === "first-party" ? t("claudeDesktop.mode.firstPartyHint") : t("claudeDesktop.mode.gatewayHint")}
          </span>
        </label>
      ))}
      {selectedMode === "first-party" && <p className="claude-mode-risk" role="note">{t("claudeDesktop.mode.firstPartyRisk")}</p>}
      {modeDirty && <span className="claude-mode-switch-note">{t("claudeDesktop.mode.switchNote")}</span>}
    </fieldset>
  );
}
