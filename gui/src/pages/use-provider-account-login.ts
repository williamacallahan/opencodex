import type { RefObject } from "react";
import { useT } from "../i18n/shared";
import { ensureOpenAiProvider, openAiAccountProviderState, OpenAiEnableError } from "../provider-payload";
import type { ProvidersConfig } from "./providers-shared";

/** The Add Provider → Accounts login entry: routes a provider row to Codex login or the OAuth gate. */
export function useProviderAccountLogin({
  apiBase, config, oauthProviders, busy, setBusy, aliveRef, notify, fetchConfig, openCodexLogin, requestLoginOAuth,
}: {
  apiBase: string;
  config: ProvidersConfig | null;
  oauthProviders: string[];
  busy: string | null;
  setBusy: (update: string | null | ((current: string | null) => string | null)) => void;
  aliveRef: RefObject<boolean>;
  notify: (message: string, ok?: boolean) => void;
  fetchConfig: () => Promise<void>;
  openCodexLogin: () => void;
  requestLoginOAuth: (provider: string, addAccount?: boolean, accountId?: string) => void;
}) {
  const t = useT();
  return async (provider: string, addAccount = false) => {
    if (!config) return;
    const isForwardProvider = (name: string) => config.providers[name]?.authMode === "forward";
    if (provider === "openai") {
      if (busy === "openai") return;
      const configured = config.providers.openai;
      const state = openAiAccountProviderState(configured);
      if (state === "invalid") {
        notify(t("codexAuth.openaiMissing"), false);
        return;
      }
      if (state === "absent" || state === "disabled") {
        setBusy("openai");
        try {
          await ensureOpenAiProvider(apiBase, state);
          await fetchConfig();
        } catch (error) {
          if (error instanceof OpenAiEnableError) {
            notify(t(error.i18nKey), false);
          } else {
            notify(error instanceof Error ? error.message : t("prov.saveFailed"), false);
          }
          return;
        } finally {
          if (aliveRef.current) setBusy(current => current === "openai" ? null : current);
        }
      }
      openCodexLogin();
      return;
    }
    if (isForwardProvider(provider)) {
      openCodexLogin();
      return;
    }
    // API-key rows have no OAuth login path (catalog hides the button).
    if (config.providers[provider]?.authMode === "oauth" || oauthProviders.includes(provider)) {
      requestLoginOAuth(provider, addAccount);
    }
    };
}
