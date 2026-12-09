import { useMemo } from "react";
import { baseUrlForChoice } from "../../base-url-choice";
import { useT } from "../../i18n/shared";
import { IconLock } from "../../icons";
import { Select } from "../../ui";
import { isCatalogProviderId } from "../../provider-icons";
import type { ProviderSettingsDraft } from "../../provider-workspace/target-drafts";
import type { CatalogPreset } from "../provider-catalog/provider-presets";
import { ProviderProtocolPanel } from "./ProviderProtocolPanel";
import { authModeLabel } from "../../provider-workspace/rail-labels";
import type { PatchProviderDraft } from "./provider-settings-draft";
import type { WorkspaceItem } from "./types";

const ADAPTERS = ["openai-responses", "openai-chat", "anthropic", "google", "azure-openai", "cursor"] as const;

type CursorHttpVersion = ProviderSettingsDraft["cursorHttpVersion"];

/** Identity, endpoint, model and auth-mode fields of the provider Settings form. */
export default function ProviderConnectionFields({
  item, apiBase, availableModels, draft, patchDraft, baseUrlChoices, hasEndpointPicker, plainBaseUrlLocked,
  endpointChoice, onEndpointChoiceChange, vertexSettings,
}: {
  item: WorkspaceItem;
  apiBase?: string;
  availableModels: string[];
  draft: ProviderSettingsDraft;
  patchDraft: PatchProviderDraft;
  baseUrlChoices: CatalogPreset["baseUrlChoices"];
  hasEndpointPicker: boolean;
  plainBaseUrlLocked: boolean;
  endpointChoice: string;
  onEndpointChoiceChange: (id: string) => void;
  vertexSettings: boolean;
}) {
  const t = useT();
  const { adapter, baseUrl, project, location, defaultModel, authMode, cursorHttpVersion } = draft;
  const isPreset = isCatalogProviderId(item.name);

  const modelOptions = useMemo(() => {
    const set = new Set(availableModels);
    if (defaultModel.trim()) set.add(defaultModel.trim());
    if (item.defaultModel) set.add(item.defaultModel);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [availableModels, defaultModel, item.defaultModel]);

  const adapterOptions = useMemo(() => {
    const list = [...ADAPTERS] as string[];
    if (adapter && !list.includes(adapter)) list.unshift(adapter);
    return list;
  }, [adapter]);

  const endpointLabel = (id: string, fallback: string) => {
    switch (id) {
      case "token-plan": return t("modal.endpoint.tokenPlan");
      case "payg": return t("modal.endpoint.payAsYouGo");
      case "custom": return t("modal.endpoint.custom");
      default: return fallback;
    }
  };

  return (
    <>
      <label className="pwi-settings-field">
        <span className="pwi-settings-label"><IconLock style={{ width: 12, height: 12 }} /> {t("pws.providerId")}</span>
        <input className="input" value={item.name} readOnly disabled />
      </label>
      <label className="pwi-settings-field">
        <span className="pwi-settings-label">{t("modal.adapter")}</span>
        {isPreset ? <input className="input" value={adapter} readOnly disabled /> : (
          <Select fullWidth label={t("modal.adapter")} value={adapter} onChange={value => patchDraft({ adapter: value })}
            options={adapterOptions.map(a => ({ value: a, label: a }))} />
        )}
      </label>
      <ProviderProtocolPanel
        apiBase={apiBase}
        providerName={item.name}
        savedAdapter={item.adapter}
        draftAdapter={adapter.trim()}
        refreshKey={`${item.baseUrl}|${item.authMode ?? ""}`}
      />
      {hasEndpointPicker ? (
        <>
          <label className="pwi-settings-field">
            <span className="pwi-settings-label">{t("modal.endpoint")}</span>
            <Select
              fullWidth
              label={t("modal.endpoint")}
              value={endpointChoice}
              onChange={id => {
                onEndpointChoiceChange(id);
                patchDraft({ baseUrl: baseUrlForChoice(baseUrlChoices, id, baseUrl) });
              }}
              options={baseUrlChoices!.map(c => ({ value: c.id, label: endpointLabel(c.id, c.label) }))}
            />
          </label>
          {endpointChoice === "custom" && (
            <label className="pwi-settings-field">
              <span className="pwi-settings-label">{t("modal.baseUrl")}</span>
              <input className="input" value={baseUrl} onChange={e => patchDraft({ baseUrl: e.target.value })} placeholder={t("modal.baseUrlPlaceholder")} />
            </label>
          )}
        </>
      ) : (
        <label className="pwi-settings-field">
          <span className="pwi-settings-label">{t("modal.baseUrl")}</span>
          <input className="input" value={baseUrl} onChange={e => patchDraft({ baseUrl: e.target.value })} readOnly={plainBaseUrlLocked} disabled={plainBaseUrlLocked} />
        </label>
      )}
      {vertexSettings && <>
        <label className="pwi-settings-field">
          <span className="pwi-settings-label">{t("modal.vertexProject")}</span>
          <input className="input" value={project} onChange={e => patchDraft({ project: e.target.value })} />
        </label>
        <label className="pwi-settings-field">
          <span className="pwi-settings-label">{t("modal.vertexLocation")}</span>
          <input className="input" value={location} onChange={e => patchDraft({ location: e.target.value })} placeholder="us-central1" />
        </label>
      </>}
      {adapter.trim() === "cursor" && (
        <label className="pwi-settings-field">
          <span className="pwi-settings-label">{t("pws.cursorTransport")}</span>
          <Select
            fullWidth
            label={t("pws.cursorTransport")}
            value={cursorHttpVersion}
            onChange={value => patchDraft({ cursorHttpVersion: value as CursorHttpVersion })}
            options={[
              { value: "http2", label: t("pws.cursorTransportHttp2") },
              { value: "http1.1", label: t("pws.cursorTransportHttp1") },
            ]}
          />
          <span className="pwi-settings-hint">{t("pws.cursorTransportDesc")}</span>
        </label>
      )}
      <label className="pwi-settings-field">
        <span className="pwi-settings-label">{t("pws.cell.defaultModel")}</span>
        {modelOptions.length > 0 ? (
          <Select fullWidth label={t("pws.cell.defaultModel")} value={defaultModel} onChange={value => patchDraft({ defaultModel: value })}
            options={[{ value: "", label: t("pws.defaultModelNone") }, ...modelOptions.map(m => ({ value: m, label: m }))]} />
        ) : (
          <input className="input" value={defaultModel} onChange={e => patchDraft({ defaultModel: e.target.value })} placeholder={t("pws.optionalPlaceholder")} />
        )}
      </label>
      <label className="pwi-settings-field">
        <span className="pwi-settings-label">{t("pws.authMode")}</span>
        {isPreset ? <input className="input" value={authModeLabel(item, t)} readOnly disabled /> : (
          <Select fullWidth label={t("pws.authMode")} value={authMode} onChange={value => patchDraft({ authMode: value })} options={[
            { value: "key", label: t("modal.badge.apiKey") },
            { value: "forward", label: t("pws.auth.chatgptPassthrough") },
            { value: "oauth", label: t("modal.badge.oauth") },
            { value: "local", label: t("modal.badge.local") },
          ]} />
        )}
      </label>
    </>
  );
}
