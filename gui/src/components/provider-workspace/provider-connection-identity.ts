import type { CodexAccountPoolController } from "../../hooks/useCodexAccountPool";
import type { ApiKeyRow, OAuthAccountRow } from "./types";

/**
 * Fingerprint of everything that decides which credential a provider talks with. A change
 * invalidates cached probe results, because they were measured against another credential.
 */
export function providerConnectionIdentity({ usesCodexPool, codexController, accounts, keys, oauth, oauthEmail }: {
  usesCodexPool: boolean;
  codexController?: CodexAccountPoolController;
  accounts?: OAuthAccountRow[];
  keys?: ApiKeyRow[];
  oauth?: { loggedIn: boolean; needsReauth?: boolean };
  oauthEmail?: string;
}): string {
  return JSON.stringify([
    usesCodexPool ? (codexController?.activeId ?? "") : "",
    usesCodexPool
      ? (codexController?.accounts ?? []).map(account => [
          account.id,
          account.isMain === true,
          account.paused === true,
          account.priority ?? 0,
          account.hasCredential === true,
        ])
      : [],
    accounts?.find(account => account.active)?.id ?? "",
    (accounts ?? []).map(account => [
      account.id,
      account.active,
      account.paused === true,
      account.needsReauth === true,
      account.expiresAt ?? null,
    ]),
    keys?.find(entry => entry.active)?.id ?? "",
    (keys ?? []).map(entry => [
      entry.id,
      entry.active,
      entry.disabled === true,
    ]),
    oauth?.loggedIn === undefined ? "" : String(oauth.loggedIn),
    oauth?.needsReauth === undefined ? "" : String(oauth.needsReauth),
    oauthEmail ?? "",
  ]);
}
