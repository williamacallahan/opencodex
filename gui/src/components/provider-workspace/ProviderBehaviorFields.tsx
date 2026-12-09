import type { RefObject } from "react";
import { useT } from "../../i18n/shared";
import { Select } from "../../ui";
import { isCatalogProviderId } from "../../provider-icons";
import { openAiAccountProviderState } from "../../provider-payload";
import { canConfigureResponsesReasoningReplay } from "../../responses-reasoning-replay";
import { providerSupportsLiveModelDiscovery } from "../../provider-workspace/catalog";
import type { ProviderSettingsDraft } from "../../provider-workspace/target-drafts";
import { ResponsesReasoningReplayControl } from "../responses-reasoning-replay-control";
import type { PatchProviderDraft } from "./provider-settings-draft";
import type { WorkspaceItem } from "./types";

type AccountMode = "pool" | "direct";
export type SettingsMessage = { ok: boolean; text: string };

/** Account mode, API-key transport, note and behavior toggles of the provider Settings form. */
export default function ProviderBehaviorFields({
  item, draft, patchDraft, accountMode, accountModeFieldRef, accountModeDisabled, modeSaving, modeMsg, onAccountModeChange,
}: {
  item: WorkspaceItem;
  draft: ProviderSettingsDraft;
  patchDraft: PatchProviderDraft;
  accountMode: AccountMode;
  accountModeFieldRef: RefObject<HTMLLabelElement | null>;
  accountModeDisabled: boolean;
  modeSaving: boolean;
  modeMsg: SettingsMessage | null;
  onAccountModeChange: (next: AccountMode) => void;
}) {
  const t = useT();
  const { adapter, baseUrl, authMode, apiKeyTransport, note, allowPrivateNetwork, preserveReasoningReplay, liveModels } = draft;
  const liveModelDiscoverySupported = providerSupportsLiveModelDiscovery(item.name, item);
  const supportsReasoningReplay = !isCatalogProviderId(item.name)
    && canConfigureResponsesReasoningReplay({ adapter, baseUrl, authMode });
  const supportsApiKeyTransport = adapter.trim() === "anthropic" && authMode === "key";
  const openAiState = item.name === "openai" ? openAiAccountProviderState(item) : "invalid";
  const isCanonicalOpenAi = openAiState === "ready" || openAiState === "disabled";

  return (
    <>
      {isCanonicalOpenAi && (
        <label className="pwi-settings-field" ref={accountModeFieldRef} tabIndex={-1}>
          <span className="pwi-settings-label">{t("codexAuth.accountModeTitle")}</span>
          <Select
            fullWidth
            id="pws-codex-account-mode"
            label={t("codexAuth.accountModeTitle")}
            value={accountMode}
            disabled={accountModeDisabled}
            onChange={value => {
              const next = value as AccountMode;
              if (next === accountMode) return;
              onAccountModeChange(next);
            }}
            options={[
              { value: "pool", label: t("codexAuth.accountModePool") },
              { value: "direct", label: t("codexAuth.accountModeDirect") },
            ]}
          />
          <span className="pwi-settings-hint">
            {accountMode === "direct" ? t("codexAuth.accountModeDirectDesc") : t("codexAuth.accountModePoolDesc")}
          </span>
          {modeSaving && <span className="muted text-label">{t("pws.accountSwitching")}</span>}
          {modeMsg && (
            <span
              role={modeMsg.ok ? "status" : "alert"}
              className={modeMsg.ok ? "pwi-settings-mode-msg pwi-settings-mode-msg--ok" : "pwi-settings-mode-msg pwi-settings-mode-msg--err"}
            >
              {modeMsg.text}
            </span>
          )}
        </label>
      )}
      {supportsApiKeyTransport && (
        <label className="pwi-settings-field">
          <span className="pwi-settings-label">{t("modal.apiKeyTransport")}</span>
          <Select fullWidth label={t("modal.apiKeyTransport")} value={apiKeyTransport}
            onChange={value => patchDraft({ apiKeyTransport: value as "x-api-key" | "bearer" })} options={[
              { value: "x-api-key", label: t("modal.apiKeyTransportNative") },
              { value: "bearer", label: t("modal.apiKeyTransportBearer") },
            ]} />
        </label>
      )}
      <label className="pwi-settings-field">
        <span className="pwi-settings-label">{t("pws.note")}</span>
        <textarea className="input pwi-settings-textarea" value={note} onChange={e => patchDraft({ note: e.target.value })} rows={2} />
      </label>
      <label className="pwi-settings-field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <input type="checkbox" checked={allowPrivateNetwork} onChange={e => patchDraft({ allowPrivateNetwork: e.target.checked })} />
        <span className="pwi-settings-label">{t("pws.allowPrivateNetwork")}</span>
      </label>
      {supportsReasoningReplay && <ResponsesReasoningReplayControl checked={preserveReasoningReplay} onChange={value => patchDraft({ preserveReasoningReplay: value })} />}
      <label className="pwi-settings-field" style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <input
          type="checkbox"
          checked={liveModels}
          disabled={!liveModelDiscoverySupported}
          onChange={e => patchDraft({ liveModels: e.target.checked })}
        />
        <span>
          <span className="pwi-settings-label">{t("pws.liveModels")}</span>
          <span className="muted text-label" style={{ display: "block", marginTop: 2 }}>{t("pws.liveModelsDesc")}</span>
        </span>
      </label>
    </>
  );
}
