import { useMemo } from "react";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import type { OAuthStatus } from "./providers-shared";

/** The openai login status derived from the shared Codex controller (no duplicate /accounts read). */
export function useOauthStatusWithCodex(
  oauthStatus: Record<string, OAuthStatus>,
  codexPool: CodexAccountPoolController,
): Record<string, OAuthStatus> {
  const codexActiveNeedsReauth = codexPool.activeNeedsReauth;
  return useMemo(() => {
    const accounts = codexPool.accounts;
    if (accounts.length === 0 && codexPool.loadState === "loading") return oauthStatus;
    const main = accounts.find(a => a.isMain) ?? accounts[0];
    const mainIsReal = !!main && !!main.email && main.email !== "Codex App login";
    const poolLoggedIn = accounts.some(a => !a.isMain && (a.hasCredential || a.email));
    const codexLoggedIn = mainIsReal || poolLoggedIn;
    const codexEmail = mainIsReal
      ? main?.email
      : (accounts.find(a => !a.isMain && a.email)?.email ?? undefined);
    return {
      ...oauthStatus,
      openai: {
        loggedIn: codexLoggedIn,
        ...(codexEmail ? { email: codexEmail } : {}),
        ...(codexActiveNeedsReauth ? { needsReauth: true } : {}),
      },
    };
  }, [oauthStatus, codexPool.accounts, codexPool.loadState, codexActiveNeedsReauth]);
}
