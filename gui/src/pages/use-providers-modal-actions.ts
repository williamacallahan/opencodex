import type { Dispatch, SetStateAction } from "react";
import type { CodexAccountMutationCompletion } from "../codex-account-mutation";
import type { AddProviderIntent } from "../components/provider-workspace/ProviderWorkspaceShell";
import type { useProviderModelsNotice } from "./use-provider-models-notice";
import type { ProvidersConfig } from "./providers-shared";

type PendingOauthTos = { provider: string; addAccount: boolean; accountId?: string };

/** The callbacks the Providers page hands to its modals: add, Codex login, remove, JSON leave, and ToS gate. */
export function useProvidersModalActions({
  config, busy, jsonSaving, oauthTosPending, removeConfirmName, modelsNotice,
  setAdding, setAddIntent, setWorkspaceSelected, setCodexLoginOpen, setRemoveConfirmName, setOauthTosPending, setJsonLeaveOpen,
  clearStatus, notifyCodexCompletion, fetchConfig, fetchOauth, fetchProviderQuotas, bumpModelsRefresh,
  cancelLoginOAuth, loginOAuth, logoutOAuth, confirmRemoveProvider, discardJsonEditor, saveConfig, revealProviderAccounts,
}: {
  config: ProvidersConfig | null;
  busy: string | null;
  jsonSaving: boolean;
  oauthTosPending: PendingOauthTos | null;
  removeConfirmName: string | null;
  modelsNotice: ReturnType<typeof useProviderModelsNotice>;
  setAdding: Dispatch<SetStateAction<boolean>>;
  setAddIntent: Dispatch<SetStateAction<AddProviderIntent | null>>;
  setWorkspaceSelected: Dispatch<SetStateAction<string | null>>;
  setCodexLoginOpen: Dispatch<SetStateAction<boolean>>;
  setRemoveConfirmName: Dispatch<SetStateAction<string | null>>;
  setOauthTosPending: Dispatch<SetStateAction<PendingOauthTos | null>>;
  setJsonLeaveOpen: (open: boolean) => void;
  clearStatus: () => void;
  notifyCodexCompletion: (completion: CodexAccountMutationCompletion) => void;
  fetchConfig: () => Promise<void>;
  fetchOauth: () => unknown;
  fetchProviderQuotas: (refresh?: boolean) => unknown;
  bumpModelsRefresh: () => void;
  cancelLoginOAuth: (provider: string) => unknown;
  loginOAuth: (provider: string, addAccount?: boolean, accountId?: string) => unknown;
  logoutOAuth: (provider: string) => unknown;
  confirmRemoveProvider: (name: string | null) => unknown;
  discardJsonEditor: () => void;
  saveConfig: () => unknown;
  revealProviderAccounts: (provider: string) => void;
}) {
  return {
    onCloseAdd: () => {
      if (busy) void cancelLoginOAuth(busy);
      setAdding(false);
      setAddIntent(null);
    },
    onAdded: (name: string) => {
      setAdding(false);
      setAddIntent(null);
      clearStatus();
      setWorkspaceSelected(current => current ?? name);
      modelsNotice.open(name, !config?.providers[name]);
      void fetchConfig();
      void fetchOauth();
      void fetchProviderQuotas(true);
      bumpModelsRefresh();
    },
    onAccountCancelLogin: (provider: string) => { void cancelLoginOAuth(provider); },
    onAccountLogout: (provider: string) => { void logoutOAuth(provider); },
    onAccountManage: revealProviderAccounts,
    onCloseCodexLogin: () => setCodexLoginOpen(false),
    onCodexAdded: (completion: CodexAccountMutationCompletion) => {
      setCodexLoginOpen(false);
      notifyCodexCompletion(completion);
      if (!completion.validationPending) {
        setWorkspaceSelected(current => current ?? "openai");
        modelsNotice.open("openai", !config?.providers.openai, completion.catalogRefreshPending);
      }
      void fetchConfig();
      void fetchOauth();
      void fetchProviderQuotas(true);
      bumpModelsRefresh();
    },
    onCancelRemove: () => setRemoveConfirmName(null),
    onConfirmRemove: () => { void confirmRemoveProvider(removeConfirmName); },
    onCancelJsonLeave: () => { if (!jsonSaving) setJsonLeaveOpen(false); },
    onDiscardJson: discardJsonEditor,
    onSaveJson: () => { void saveConfig(); },
    onCancelOauthTos: () => setOauthTosPending(null),
    onContinueOauthTos: () => {
      const pending = oauthTosPending;
      if (!pending) return;
      setOauthTosPending(null);
      void loginOAuth(pending.provider, pending.addAccount, pending.accountId);
    },
  };
}
