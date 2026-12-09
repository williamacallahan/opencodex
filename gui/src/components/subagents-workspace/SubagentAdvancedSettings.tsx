import { useState } from "react";
import { IconChevron } from "../../icons";
import { useT, type TKey } from "../../i18n/shared";
import { Button } from "../ui-v2/button";
import { HelpTip, SettingRow } from "../v2-subagents/frame";
import type { DelegationPatch, UltraModePatch, UltraModeState } from "../../pages/use-subagent-delegation";

/** Policy tuning behind one closed disclosure: surface mode, prompt-injection guidance and the Ultra mode hint. */
export function SubagentAdvancedSettings({ ultraMode, ultraSaving, ultraLoadFailed, guidanceEnabled, saving, onSave, onUltraModeSave }: {
  ultraMode: UltraModeState;
  ultraSaving: boolean;
  ultraLoadFailed: boolean;
  guidanceEnabled: boolean;
  saving: boolean;
  onSave: (patch: DelegationPatch) => void;
  onUltraModeSave: (patch: UltraModePatch) => void;
}) {
  const t = useT();
  // A present empty/whitespace hint is an upstream override that suppresses the
  // Proactive message, so it must render as OFF (and the toggle can install the
  // preset). Only a nonblank hint is "on".
  const ultraOn = (ultraMode.hintText ?? "").trim().length > 0;
  return (
    <details className="swi-advanced">
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 transition-colors hover:bg-surface/60 [&::-webkit-details-marker]:hidden">
        <IconChevron className="size-4 shrink-0 text-fg-subtle transition-transform duration-200 [details[open]>summary>&]:rotate-90" aria-hidden="true" />
        <span className="text-[14px] font-medium text-fg">{t("sub.advanced")}</span>
        <span className="min-w-0 truncate text-[13px] text-fg-subtle">{t("subagentsV2.advancedHint")}</span>
      </summary>
      <div className="flex flex-col divide-y divide-line border-t border-line">
      {/*
        The multi-agent surface switch (v1 / base / v2). It lived on Models and on the
        dashboard; both were editors for the same /api/v2 value. It is a delegation
        setting, so it sits above the model that gets delegated to. The long help text
        stays reachable from the focusable "?".
      */}
      <SettingRow
        className="swi-delegation-row"
        label={t("models.v2Label")}
        hint={<>
          {t("subagentsV2.surfaceShort")}{" "}
          <a className="text-highlight hover:underline" href="https://opencodex.me/guides/sub-agent-surface/" target="_blank" rel="noreferrer">
            {t("models.v2DocsLink")}
          </a>
        </>}
        help={<HelpTip label={t("models.v2Label")}><span className="whitespace-pre-line">{t("models.v2Help")}</span></HelpTip>}
        control={
          <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.v2Label")}>
            {(["v1", "default", "v2"] as const).map(mode => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={ultraMode.multiAgentMode === mode}
                className={`btn btn-sm${ultraMode.multiAgentMode === mode ? " btn-primary" : " btn-ghost"}`}
                disabled={ultraSaving || ultraLoadFailed}
                onClick={() => { if (ultraMode.multiAgentMode !== mode) onUltraModeSave({ multiAgentMode: mode }); }}
              >
                {t(`models.v2Mode_${mode}` as TKey)}
              </button>
            ))}
          </div>
        }
      />
      <SettingRow
        className="swi-delegation-row"
        label={t("dash.multiAgentGuidance")}
        hint={t("subagentsV2.guidanceShort")}
        help={<HelpTip label={t("dash.multiAgentGuidance")}>{t("dash.multiAgentGuidanceHint")}</HelpTip>}
        control={
          <button
            type="button"
            className={`switch ${guidanceEnabled ? "on" : ""}`}
            onClick={() => onSave({ multiAgentGuidanceEnabled: !guidanceEnabled })}
            disabled={saving}
            aria-label={t("dash.multiAgentGuidance")}
            aria-pressed={guidanceEnabled}
          >
            <span className="knob" />
          </button>
        }
      />

      <SettingRow
        className="swi-delegation-row"
        label={t("sub.ultraMode")}
        hint={!ultraMode.multiAgentV2Enabled
          ? <span className="text-warning">{t("sub.ultraModeV2Required")}</span>
          : t("subagentsV2.ultraShort")}
        help={<HelpTip label={t("sub.ultraMode")}>{t("sub.ultraModeHint")}</HelpTip>}
        control={
          <button
            type="button"
            className={`switch ${ultraOn ? "on" : ""}`}
            onClick={() => {
              if (ultraOn) onUltraModeSave({ multiAgentModeHintText: null });
              else if (ultraMode.recommendation) {
                onUltraModeSave({ multiAgentModeHintText: ultraMode.recommendation.text });
              }
            }}
            // Turning OFF (clear) is always safe, even when v2 is disabled — a stale
            // hint would otherwise silently re-activate on the next v2 enable.
            disabled={saving || ultraSaving || (!ultraOn && (!ultraMode.multiAgentV2Enabled || !ultraMode.recommendation))}
            aria-label={t("sub.ultraMode")}
            aria-pressed={ultraOn}
          >
            <span className="knob" />
          </button>
        }
      />
      {ultraOn && (
        <div className="swi-delegation-row swi-ultra-mode-editor flex flex-col gap-2 px-4 py-3.5">
          <UltraModeEditor
            key={ultraMode.hintText}
            initialHint={ultraMode.hintText ?? ""}
            disabled={saving || ultraSaving}
            onSave={onUltraModeSave}
            preset={ultraMode.recommendation?.text ?? null}
            labels={{
              text: t("sub.ultraModeText"),
              preset: t("sub.ultraModePreset"),
              save: t("common.save"),
            }}
          />
        </div>
      )}
      </div>
    </details>
  );
}

/**
 * Local-draft editor for the Ultra mode hint. Drafts are owned here and committed
 * explicitly; the parent remounts this editor (via `key`) whenever the committed
 * server value changes, so a stale draft never survives a reload or toggle flip.
 */
function UltraModeEditor({
  initialHint,
  disabled,
  onSave,
  preset,
  labels,
}: {
  initialHint: string;
  disabled: boolean;
  onSave: (patch: UltraModePatch) => void;
  preset: string | null;
  labels: { text: string; preset: string; save: string };
}) {
  const [draft, setDraft] = useState(initialHint);
  const commit = () => {
    if (draft.trim().length === 0) return;
    onSave({ multiAgentModeHintText: draft });
  };
  return (
    <>
      <textarea
        className="input swi-ultra-mode-textarea min-h-24 w-full font-mono text-[12px] leading-5"
        value={draft}
        onChange={e => setDraft(e.target.value)}
        disabled={disabled}
        rows={4}
        aria-label={labels.text}
      />
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => { if (preset !== null) setDraft(preset); }}
          disabled={disabled || preset === null}
        >
          {labels.preset}
        </Button>
        <Button
          size="sm"
          variant="primary"
          onClick={commit}
          disabled={disabled || draft.trim().length === 0}
        >
          {labels.save}
        </Button>
      </div>
    </>
  );
}
