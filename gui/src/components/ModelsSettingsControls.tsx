import { useT, type TKey } from "../i18n/shared";
import { IconInfo } from "../icons";
import { SUBAGENT_SURFACE_GUIDE_URL, readSubagentSurfaceAdvisory } from "../subagent-surface";
import { Select, Switch, Tooltip } from "../ui";
import { SettingsRow } from "../pages/models-settings-panel";
import { ShadowCallSettingsRow } from "../pages/shadow-call-settings-row";
import type { useAutoReviewSettings } from "../pages/use-auto-review-settings";
import type { useModelAliases } from "../pages/use-model-aliases";
import type { useModelDiscoveryPresets } from "../pages/use-model-discovery-presets";
import type { useModelV2Settings } from "../pages/use-model-v2-settings";
import type { useModelsControlOptions } from "../pages/use-models-control-options";
import type { useShadowCallSettings } from "../pages/use-shadow-call-settings";
import SubagentSurfaceWarningModal from "./SubagentSurfaceWarningModal";

/** The first row of the settings panel: new-model policy, aliases, shadow call, auto review, and the v2 surface. */
export default function ModelsSettingsControls({ presetApi, aliasApi, shadow, autoReviewApi, options, v2Api }: {
  presetApi: ReturnType<typeof useModelDiscoveryPresets>;
  aliasApi: ReturnType<typeof useModelAliases>;
  shadow: ReturnType<typeof useShadowCallSettings>;
  autoReviewApi: ReturnType<typeof useAutoReviewSettings>;
  options: ReturnType<typeof useModelsControlOptions>;
  v2Api: ReturnType<typeof useModelV2Settings>;
}) {
  const t = useT();
  const { modelDiscovery, saveModelDiscovery } = presetApi;
  const { aliases, setDefaultAliases, setShowAliases } = aliasApi;
  const { shadowCall, shadowCallSaving, saveShadowCall } = shadow;
  const { shadowCallOptions, autoReviewOptions } = options;
  const { data: autoReview, saving: autoReviewSaving, save: saveAutoReview } = autoReviewApi;
  const { v2, v2Loading, v2Busy, pendingSurface, setPendingSurface, setV2HelpOpen, setMultiAgentMode, setKeepNativeChatGptOnV1, putV2Setting } = v2Api;
  return (
    <div className="models-control-top-row">
        {modelDiscovery && (
          <SettingsRow label={t("models.newPolicyGlobal")}>
            <Switch on={modelDiscovery.policy === "off"} onClick={() => void saveModelDiscovery(modelDiscovery.policy === "off" ? "on" : "off")} label={t("models.newPolicyGlobal")} />
          </SettingsRow>
        )}
        <SettingsRow label={t("models.useDefaultAliasesGlobal")}>
          <Switch on={aliases.defaults.global} onClick={() => void setDefaultAliases(!aliases.defaults.global)} label={t("models.useDefaultAliasesGlobal")} />
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAliases(value => !value)}>{t("models.aliases")}</button>
        </SettingsRow>
        <ShadowCallSettingsRow shadowCall={shadowCall} saving={shadowCallSaving} modelOptions={shadowCallOptions} onSave={patch => void saveShadowCall(patch)} />

        <SettingsRow label={t("models.autoReviewOverride")} hint={<Tooltip content={t("models.autoReviewOverrideHint")} side="top" maxWidth={320}><span style={{ cursor: "help" }} aria-label={t("models.autoReviewOverrideHint")}>ⓘ</span></Tooltip>} busy={!autoReview}>
          <Switch on={autoReview?.enabled ?? false} onClick={() => void saveAutoReview({ enabled: !autoReview?.enabled })} disabled={!autoReview || autoReviewSaving} label={t("models.autoReviewOverride")} />
          <div className="models-shadow-model-slot">
            <Select value={autoReview?.model ?? ""} options={autoReviewOptions} onChange={v => void saveAutoReview({ model: v })} disabled={!autoReview || autoReviewSaving || !autoReview.enabled} label={t("models.autoReviewOverride")} />
          </div>
        </SettingsRow>

        {(v2Loading || v2) && (
          <SettingsRow label={t("models.v2Label")}>
            <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.v2Label")}>
              {(["v1", "default", "v2"] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={(v2?.multiAgentMode ?? "default") === mode}
                  className={`btn btn-sm${(v2?.multiAgentMode ?? "default") === mode ? " btn-primary" : " btn-ghost"}`}
                  style={{ background: (v2?.multiAgentMode ?? "default") === mode ? undefined : "transparent", color: (v2?.multiAgentMode ?? "default") === mode ? undefined : "var(--muted)" }}
                  disabled={!v2 || v2Busy}
                  onClick={() => void setMultiAgentMode(mode)}
                >
                  {t(`models.v2Mode_${mode}` as TKey)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ width: 24, height: 24, minWidth: 24, flex: "0 0 24px", padding: 0, borderRadius: "var(--radius-pill)", color: "var(--muted)" }}
              disabled={!v2}
              onClick={() => setV2HelpOpen(true)}
              aria-label={t("models.v2Label")}
              aria-haspopup="dialog"
            >
              <IconInfo width={14} height={14} aria-hidden="true" />
            </button>
          </SettingsRow>
        )}
        {v2 && v2.multiAgentMode === "v2" && (
          <div className="models-v2-keep-native-row">
            <div className="models-v2-keep-native">
              <span className="models-v2-keep-native-label text-caption">{t("models.keepNativeOnV1")}</span>
              <Switch
                on={v2.keepNativeChatGptOnV1 === true}
                onClick={() => void setKeepNativeChatGptOnV1(!v2.keepNativeChatGptOnV1)}
                disabled={v2Busy}
                label={t("models.keepNativeOnV1")}
              />
              <Tooltip content={t("models.keepNativeOnV1Hint")} side="top" maxWidth={360}>
                <span className="models-v2-keep-native-info" aria-label={t("models.keepNativeOnV1Hint")}>
                  <IconInfo width={13} height={13} aria-hidden="true" />
                </span>
              </Tooltip>
            </div>
          </div>
        )}
        {pendingSurface && (
          <SubagentSurfaceWarningModal
            reason="selection"
            mode={pendingSurface}
            docsUrl={readSubagentSurfaceAdvisory(v2?.multiAgentSurfaceAdvisory)?.docsUrl ?? SUBAGENT_SURFACE_GUIDE_URL}
            busy={v2Busy}
            onContinue={() => { const next = pendingSurface; setPendingSurface(null); void putV2Setting({ multiAgentMode: next, multiAgentSurfaceAdvisoryAcknowledged: true }); }}
            onChooseV1={() => { setPendingSurface(null); if (v2?.multiAgentMode !== "v1") void putV2Setting({ multiAgentMode: "v1", multiAgentSurfaceAdvisoryAcknowledged: true }); }}
            onDismiss={() => setPendingSurface(null)}
          />
        )}
    </div>
  );
}
