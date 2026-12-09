import { useCallback } from "react";
import { isAccountProvider } from "../provider-workspace/catalog";
import type { ProvidersConfig } from "./providers-shared";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";

/** Forced quota reads for one provider or for the whole overview, settled when the read really lands. */
export function useProviderQuotaRefreshers({ config, codexPool, fetchAccountSets, fetchKeyPools, beginQuotaRefresh }: {
  config: ProvidersConfig | null;
  codexPool: CodexAccountPoolController;
  fetchAccountSets: (providers: string[], refresh?: boolean) => Promise<boolean>;
  fetchKeyPools: (providers: string[], refresh?: boolean) => Promise<boolean>;
  beginQuotaRefresh: (readAccounts?: () => Promise<boolean>) => Promise<boolean>;
}) {
  /**
   * Force a fresh quota read for one provider and resolve with what actually happened.
   *
   * Declared here because it needs `fetchAccountSets` from the account-pool hook above.
   * Per-account bars come from a different read (`&quota=1` inside `fetchAccountSets`),
   * so both must fire or the rows beside each account keep their old numbers. That read's
   * forced enrichment must settle as well as the matching provider-report epoch.
   */
  const refreshProviderQuota = useCallback((provider: string): Promise<boolean> => {
    const configured = config?.providers[provider];
    const mode = configured?.authMode;
    const readAccounts = configured && isAccountProvider(provider, configured)
      ? () => codexPool.load(true, { validatePending: true })
      : mode === "oauth"
        ? () => fetchAccountSets([provider], true)
        : mode === "forward" || mode === "local"
          ? undefined
          : () => fetchKeyPools([provider], true);
    return beginQuotaRefresh(readAccounts);
  }, [config, codexPool, fetchAccountSets, fetchKeyPools, beginQuotaRefresh]);

  /**
   * Force a fresh read of EVERY provider's quota, for the overview where no provider
   * is selected.
   *
   * Deliberately without `fetchAccountSets`: that is the per-account enrichment read
   * the account panels use, it costs two upstream requests per OAuth provider, and the
   * overview renders provider-level bars from `quotaReports` rather than account sets.
   * `/api/provider-quotas?refresh=1` already fans out across every configured provider
   * server-side, so this is one request that answers exactly what the overview shows.
   */
  const refreshAllProviderQuotas = useCallback((): Promise<boolean> => {
    return beginQuotaRefresh();
  }, [beginQuotaRefresh]);

  return { refreshProviderQuota, refreshAllProviderQuotas };
}
