import { useT } from "../i18n/shared";
import { CAP_OPTION_SET, CAP_OPTIONS, CUSTOM_OPTION, fmtK } from "../pages/models-shared";
import { InfoHint } from "../pages/models-settings-panel";
import type { useModelContextCaps } from "../pages/use-model-context-caps";
import { Select, Switch } from "../ui";

/** The global context-window cap: its value picker, custom entry, and the apply-to-every-provider switch. */
export default function ModelsContextCapRow({ caps, contextCapValue, busy }: {
  caps: ReturnType<typeof useModelContextCaps>;
  contextCapValue: number;
  busy: boolean;
}) {
  const t = useT();
  const { showCustom, onSelectCap, customCap, setCustomCap, applyCustomCap, allCapped, setAll } = caps;
  return (
  <div className="row models-cap-row">
    <span className="muted text-control">{t("models.contextCapLabel")}</span>
    <Select
      value={showCustom ? CUSTOM_OPTION : String(contextCapValue)}
      options={[
        ...(!CAP_OPTION_SET.has(contextCapValue) && !showCustom
          ? [{ value: String(contextCapValue), label: fmtK(contextCapValue) }] : []),
        ...CAP_OPTIONS.map(v => ({ value: String(v), label: fmtK(v) })),
        { value: CUSTOM_OPTION, label: t("models.custom") },
      ]}
      onChange={v => onSelectCap(v)}
      disabled={busy}
      label={t("models.contextCapLabel")}
    />
    {showCustom && (
      <>
        <input
          className="input"
          style={{ width: 160 }}
          inputMode="numeric"
          placeholder={t("models.customPlaceholder")}
          value={customCap}
          onChange={e => setCustomCap(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") applyCustomCap(); }}
          disabled={busy}
          aria-label={t("models.customPlaceholder")}
        />
        <button type="button" onClick={applyCustomCap} disabled={busy} className="btn btn-ghost btn-sm">{t("models.customApply")}</button>
      </>
    )}
    <Switch on={allCapped} onClick={setAll} disabled={busy} label={t("models.setAll")} />
    <InfoHint text={t("models.setAllHint", { value: fmtK(contextCapValue) })} />
  </div>
  );
}
