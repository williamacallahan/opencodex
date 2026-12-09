import { anthropicInstanceRowShapeMatches, isAnthropicInstanceId } from "../../../src/providers/anthropic-instance-id";
import type { AccountLoginRow, AccountLoginStatus } from "../components/provider-catalog/ProviderCatalog";
import type { TFn } from "../i18n/shared";
import { formatProviderDisplayName } from "../provider-icons";
import { codexAccountProviderNames } from "../provider-payload";
import type { OAuthStatus, ProvidersConfig } from "./providers-shared";
import { oauthLabel } from "./providers-shared";
import type { ProviderModelsNoticeProps } from "../components/ProviderModelsNotice";
import { navigateHash } from "../hash-routing";
import type { useProviderModelsNotice } from "./use-provider-models-notice";
import type { useJsonConfigEditor } from "../hooks/useJsonConfigEditor";

export function buildAddModalAccountRows(
  config: ProvidersConfig,
  oauthProviders: string[],
  t: TFn,
): AccountLoginRow[] {
  return [
    ...codexAccountProviderNames(config.providers)
      .map(name => ({
        id: name,
        label: formatProviderDisplayName(name, t),
        kind: "codex" as const,
        href: "#codex-set",
      })),
    ...oauthProviders
      .toSorted((a, b) => a.localeCompare(b))
      .map(id => ({ id, label: oauthLabel(id), kind: "oauth" as const })),
  ];
}

export function buildAccountLoginStatus(
  config: ProvidersConfig,
  oauthStatus: Record<string, OAuthStatus>,
): Record<string, AccountLoginStatus> {
  const accountLoginStatus: Record<string, OAuthStatus> = { ...oauthStatus };
  const codexStatus = oauthStatus.openai;
  if (codexStatus) {
    for (const [name, prov] of Object.entries(config.providers)) {
      if (prov.authMode === "forward") accountLoginStatus[name] = codexStatus;
    }
  }
  for (const [name, status] of Object.entries(accountLoginStatus)) {
    if (!isAnthropicInstanceId(name) || !anthropicInstanceRowShapeMatches(name, config.providers[name])) continue;
    const publicStatus = { ...status };
    delete publicStatus.email;
    accountLoginStatus[name] = publicStatus;
  }
  return accountLoginStatus;
}

/** Props for the registration notice, or null when no registration is being reported. */
export function buildModelsNoticeProps(
  modelsNotice: ReturnType<typeof useProviderModelsNotice>,
  config: ProvidersConfig,
  bumpModelsRefresh: () => void,
): ProviderModelsNoticeProps | null {
  const notice = modelsNotice.notice;
  if (!notice) return null;
  return {
    provider: notice.context.provider,
    initialRegistration: notice.context.initialRegistration,
    catalogRefreshPending: notice.context.catalogRefreshPending,
    loading: notice.loading,
    failed: notice.failed,
    providerKnown: notice.context.providers.every(name => !!config.providers[name]),
    selection: notice.context.providers.length === 1
      ? config.providers[notice.context.provider]?.initialModelSelection
      : notice.context.providers.some(name => config.providers[name]?.initialModelSelection?.status === "pending")
        ? { status: "pending" } : undefined,
    onClose: modelsNotice.close,
    onOpenModels: () => { modelsNotice.close(); navigateHash("models"); },
    onRetry: () => {
      modelsNotice.open(notice.context.providers, notice.context.initialRegistration, notice.context.catalogRefreshPending);
      bumpModelsRefresh();
    },
  };
}

/** The workspace shell's JSON editor slot, read from the page's config editor. */
export function buildShellJsonEditor(editor: ReturnType<typeof useJsonConfigEditor>) {
  return {
    open: editor.jsonEditorOpen,
    draft: editor.draft,
    isDirty: editor.jsonIsDirty,
    onDraftChange: editor.setDraft,
    onSave: () => editor.saveConfig(),
    onClose: editor.requestCloseJsonEditor,
    onRestore: editor.restoreJsonEditor,
    conflict: editor.jsonConflict,
    conflicts: editor.jsonConflicts,
    onUseSaved: editor.useSavedJsonValues,
    onKeepDraft: editor.keepJsonDraft,
  };
}
