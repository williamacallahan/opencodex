import {
  type ComboItem,
  type ProviderQuotaStates,
  COMBO_STRATEGY_HINT_KEYS,
  COMBO_TARGETS_HINT_KEYS,
  comboModelId,
  comboPublicModelId,
  intersectComboEfforts,
  updateComboAliasDraft,
} from "../combo-workspace-data";
import { useT } from "../i18n/shared";
import { Switch } from "../ui";
import type { ModelOption, ProviderOption } from "./combo-workspace-types";
import { ComboCapabilities, EffortSelect, StrategySeg, TargetEditor } from "./combo-workspace-controls";
import { ComboJevDecisionSection } from "./combo-workspace-jev-decision";
import { clampedNumberInput } from "./combo-workspace-utils";

/** The editable field grid of a combo detail panel (config tab). */
export function ComboConfigForm({
  apiBase,
  draft,
  busy,
  isCreate,
  combos,
  providers,
  models,
  capabilityModels,
  providerQuotaStates,
  visionEnabled,
  allowedEfforts,
  updateDraft,
}: {
  apiBase?: string;
  draft: ComboItem;
  busy: boolean;
  isCreate: boolean;
  combos: readonly ComboItem[];
  providers: ProviderOption[];
  models: ModelOption[];
  capabilityModels: ModelOption[];
  providerQuotaStates: ProviderQuotaStates;
  visionEnabled?: boolean;
  allowedEfforts: ReturnType<typeof intersectComboEfforts>;
  updateDraft: (updater: (prev: ComboItem) => ComboItem) => void;
}) {
  const t = useT();
  return (
    <div className="cwi-form-grid">
      <div className="cwi-field">
        <label htmlFor="cwi-edit-id">{t("cws.field.id")}</label>
        <input
          id="cwi-edit-id"
          className="input mono"
          value={draft.id}
          disabled={busy}
          onChange={(e) => updateDraft((d) => ({
            ...d,
            id: e.target.value,
            model: comboPublicModelId(e.target.value, d.alias),
          }))}
        />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {isCreate
            ? t("cws.field.idInternalHint")
            : t("cws.field.idHintEdit", { model: comboPublicModelId(draft.id, draft.alias) })}
        </p>
      </div>
      <div className="cwi-field">
        <label htmlFor="cwi-edit-alias">{t("cws.field.alias")}</label>
        <input
          id="cwi-edit-alias"
          className="input mono"
          value={draft.alias ?? ""}
          placeholder={comboModelId(draft.id.trim() || "…")}
          disabled={busy}
          onChange={(e) => updateDraft((d) => updateComboAliasDraft(d, e.target.value))}
        />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {t("cws.field.aliasHint")}
        </p>
      </div>
      <div className="cwi-field">
        <Switch on={draft.nativeAlias} disabled={busy} label={t("cws.field.nativeAlias")} showLabel onClick={() => updateDraft((d) => ({ ...d, nativeAlias: !d.nativeAlias }))} />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {t("cws.field.nativeAliasHint")}
        </p>
      </div>
      <div className="cwi-field">
        <label htmlFor="cwi-edit-display-name">{t("cws.field.displayName")}</label>
        <input
          id="cwi-edit-display-name"
          className="input"
          value={draft.displayName ?? ""}
          maxLength={128}
          disabled={busy}
          onChange={(e) => updateDraft((d) => ({ ...d, displayName: e.target.value || null }))}
        />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {t("cws.field.displayNameHint")}
        </p>
      </div>
      <div className="cwi-field">
        <span className="field-label">{t("cws.strategy")}</span>
        <StrategySeg
          value={draft.strategy}
          disabled={busy}
          onChange={(strategy) => updateDraft((d) => ({ ...d, strategy }))}
        />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {t(COMBO_STRATEGY_HINT_KEYS[draft.strategy])}
        </p>
      </div>
      {draft.strategy === "jev" && (
        <ComboJevDecisionSection
          idPrefix="cwi-edit"
          apiBase={apiBase}
          combo={draft}
          combos={combos}
          providers={providers}
          models={models}
          decisionProvider={draft.decisionProvider ?? null}
          decisionModel={draft.decisionModel ?? null}
          decisionTimeoutMs={draft.decisionTimeoutMs ?? null}
          sessionPin={draft.sessionPin}
          disabled={busy}
          onChange={(patch) => updateDraft((d) => ({ ...d, ...patch }))}
        />
      )}
      <div className="cwi-field">
        <label htmlFor="cwi-effort">{t("cws.field.defaultEffort")}</label>
        <EffortSelect
          id="cwi-effort"
          value={draft.defaultEffort}
          disabled={busy}
          allowedEfforts={allowedEfforts}
          onChange={(defaultEffort) => updateDraft((d) => ({ ...d, defaultEffort }))}
        />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {t("cws.field.defaultEffortHint")}
        </p>
      </div>
      {draft.strategy === "round-robin" && (
        <div className="cwi-field">
          <label htmlFor="cwi-sticky">{t("cws.field.stickyLimit")}</label>
          <input
            id="cwi-sticky"
            className="input mono"
            type="number"
            min={1}
            max={100}
            value={draft.stickyLimit}
            disabled={busy}
            onChange={(e) => {
              const stickyLimit = clampedNumberInput(e.target.value, 1, 100);
              if (stickyLimit === undefined) return;
              updateDraft((d) => ({ ...d, stickyLimit }));
            }}
          />
        </div>
      )}
      <div className="cwi-field">
        <span className="field-label">{t("cws.targets")}</span>
        <TargetEditor
          targets={draft.targets}
          strategy={draft.strategy}
          providers={providers}
          models={models}
          capabilityModels={capabilityModels}
          providerQuotaStates={providerQuotaStates}
          onChange={(targets) => updateDraft((d) => ({ ...d, targets }))}
        />
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          {t(COMBO_TARGETS_HINT_KEYS[draft.strategy])}
        </p>
      </div>
      <ComboCapabilities
        targets={draft.targets}
        models={capabilityModels}
        imageInput={draft.imageInput ?? "auto"}
        reasoningEffortMode={draft.reasoningEffortMode ?? "strict"}
        visionEnabled={visionEnabled}
        disabled={busy}
        onChange={(patch) => updateDraft((d) => ({ ...d, ...patch }))}
      />
    </div>
  );
}
