import { useT, type TKey } from "../i18n/shared";
import type { ModelPresetView } from "../pages/models-shared";

/**
 * #2465: Preset / All / Custom. Only providers with a shipped preset get the
 * control — a provider with nothing to curate would show a dead switch.
 */
export default function ModelPresetControl({ provider, preset, busy, presetBusy, selectionPending, applyPreset }: {
  provider: string;
  preset: ModelPresetView;
  busy: boolean;
  presetBusy: string | null;
  selectionPending: boolean;
  applyPreset: (provider: string, mode: "preset" | "all", replacing?: { presetCount: number }) => Promise<void>;
}) {
  const t = useT();
  const busyHere = busy || presetBusy !== null;
  const stale = preset.mode === "custom"
    && preset.appliedVersion !== undefined
    && preset.appliedVersion < preset.availableVersion;
  return (
    <>
      <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.presetLabel")}>
        {(["preset", "all"] as const).map(mode => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={preset.mode === mode}
            className={`btn btn-sm${preset.mode === mode ? " btn-primary" : " btn-ghost"}`}
            style={{
              background: preset.mode === mode ? undefined : "transparent",
              color: preset.mode === mode ? undefined : "var(--muted)",
            }}
            disabled={busy || busyHere || selectionPending}
           onClick={(e) => {
             e.stopPropagation();
             // Switching from a custom selection destroys it, so consent first.
             void applyPreset(provider, mode, mode === "preset" && preset.mode === "custom" ? preset : undefined);
           }}
          >
            {t(`models.presetMode_${mode}` as TKey)}
          </button>
        ))}
        {/* Custom is a STATE, not a destination: it activates on edit. Shown as a
            disabled segment so the current mode is never ambiguous. */}
        {preset.mode === "custom" && (
          <button
            type="button"
            role="radio"
            aria-checked
            className="btn btn-sm btn-primary"
            disabled
          >{t("models.presetMode_custom")}</button>
        )}
      </div>
      {preset.mode === "preset" && (
        <span className="muted mono text-label">
          {t("models.presetSummary", {
            count: String(preset.presetCount),
            total: String(preset.totalCount),
            version: String(preset.availableVersion),
          })}
        </span>
      )}
      {stale && (
        <span className="badge badge-amber" role="status">
          {t("models.presetUpdateAvailable", { version: String(preset.availableVersion) })}
        </span>
      )}
    </>
  );
}
