import { useT } from "../i18n/shared";
import type { ProviderModelGroup } from "../models-groups";
import { Select, Switch } from "../ui";
import type { useModelContextCaps } from "../pages/use-model-context-caps";
import type { useModelsRowDialogs } from "../pages/use-models-row-dialogs";
import {
  CAP_OPTION_SET, CAP_OPTIONS, CUSTOM_OPTION, fmtK, NATIVE_CAP_OPTION_SET, NATIVE_CAP_OPTIONS, type ModelRow,
} from "../pages/models-shared";

/** One provider's context-window cap switch, its value picker, and the per-model Context dialog opener. */
export default function ModelProviderCapCluster({ group, capOn, capDisplayValue, busy, caps, dialogs }: {
  group: ProviderModelGroup<ModelRow>;
  capOn: boolean;
  capDisplayValue: number;
  busy: boolean;
  caps: ReturnType<typeof useModelContextCaps>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
}) {
  const t = useT();
  const provider = group.provider;
  const {
    toggleProviderCap, onSelectProviderCap, applyProviderCustomCap, setProviderCapCustomDraft, providerCapCustomOpen, providerCapCustomDraft,
  } = caps;
  // The native group offers only the three windows GPT-5.6 actually has contracts for
  // (272k live, 372k legacy, 1.05M measured); routed providers keep the generic ladder.
  // The set has to follow the list, or a saved value outside it loses its option.
  const capOptions = group.nativeProviderGroup ? NATIVE_CAP_OPTIONS : CAP_OPTIONS;
  const capOptionSet = group.nativeProviderGroup ? NATIVE_CAP_OPTION_SET : CAP_OPTION_SET;
  return (
    <div className="models-cap-cluster">
          {/* The label names the FUNCTION. It used to be `models.capValue` -
              "기본 128k" - which is a value masquerading as a name: even a
              screen-reader user was not told this governs the context window.
              The number belongs to the adjacent Select, which is where a value
              goes (020_control_affordances.md). */}
          <Switch on={capOn} onClick={() => toggleProviderCap(provider)} disabled={busy} label={t("models.contextCapLabel")} showLabel />
          {/* Always rendered, disabled when the cap is off. A cap-off provider used to
              drop this control entirely, which is the defect the user reported: openai
              showed 1.05M and anthropic showed nothing, so the two rows started at
              different left edges. Disabled-with-a-value is honest — it says "no
              opinion", which is what an off cap means — and it keeps the slot occupied
              on every card (040_cap_cluster_and_occupied_slot.md). */}
          <>
              <Select
                // A saved cap outside CAP_OPTIONS is still a real selectable option
                // (inserted below), so select it instead of falling back to "Custom";
                // otherwise the trigger hides the persisted 128k value behind the
                // custom-editor label.
               value={providerCapCustomOpen[provider] ? CUSTOM_OPTION : String(capDisplayValue)}
                options={[
                  ...(!capOptionSet.has(capDisplayValue) && !providerCapCustomOpen[provider]
                    ? [{ value: String(capDisplayValue), label: fmtK(capDisplayValue) }] : []),
                  ...capOptions.map(v => ({ value: String(v), label: fmtK(v) })),
                  { value: CUSTOM_OPTION, label: t("models.custom") },
                ]}
                onChange={v => onSelectProviderCap(provider, v)}
                disabled={busy || !capOn}
                label={t("models.capValue", { value: fmtK(capDisplayValue) })}
                title={t("models.contextCapLabel")}
              />
               {/* `capOn &&` is load-bearing now that the Select no longer disappears with
                   the cap. providerCapCustomOpen is independent state: with Custom already
                   open, flipping the cap off used to leave this input and its Apply button
                   standing, and Apply sends enabled: true — turning the cap back on from a
                   field that looks like part of an off cluster. */}
               {capOn && providerCapCustomOpen[provider] && (
                 <>
                   <input
                     className="input"
                     style={{ width: 120 }}
                     inputMode="numeric"
                     placeholder={t("models.customPlaceholder")}
                     value={providerCapCustomDraft[provider] ?? ""}
                     onChange={e => setProviderCapCustomDraft(prev => ({ ...prev, [provider]: e.target.value }))}
                     onKeyDown={e => { if (e.key === "Enter") applyProviderCustomCap(provider); }}
                     disabled={busy}
                     aria-label={t("models.customPlaceholder")}
                   />
                  <button type="button" onClick={() => applyProviderCustomCap(provider)} disabled={busy} className="btn btn-ghost btn-sm">{t("models.customApply")}</button>
                </>
              )}
            </>
          {/* Available on every card, including the native one: the canonical `openai` seed
              check now admits contextWindow/modelContextWindows as user-owned overlays, and
              the native accessors only ever narrow the measured window with them. The cap
              beside it is the coarser sibling — one value for the whole provider.

              It sits in the cluster for VISUAL grouping only. This is deliberately not a
              functional merge: this button opens PER-MODEL overrides while the switch and
              select are the provider-wide default, and two different scopes cannot honestly
              become one control. Three separate tab stops remain. Moving it here from
              beside the alias controls does change tab order — switch, then select when
              enabled, then this — which reads in the order the controls are now seen. */}
          <button
            type="button"
            className="btn btn-ghost btn-sm text-caption"
            onClick={() => dialogs.setContextDialogGroup(group)}
            aria-haspopup="dialog"
          >{t("models.contextSettings")}</button>
    </div>
  );
}
