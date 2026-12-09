import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useKeyedClientResource } from "../client-resource";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import type { AccountSelectionTarget, useProviderAccountPools } from "../hooks/useProviderAccountPools";
import { anthropicInstanceRowShapeMatches } from "../../../src/providers/anthropic-instance-id";
import type { ProvidersConfig } from "./providers-shared";
import { useAccountSelectionEvents } from "./use-account-selection-events";

type AccountPools = ReturnType<typeof useProviderAccountPools>;

/**
 * Keeps account rosters current: the selection event stream, its recovery poll, the Codex pool
 * refresh when the OpenAI provider is reopened, and the one-off read for an unmeasured account.
 */
export function useProviderRosterSync({
  apiBase, draftTargetKey, config, workspaceSelected, pools, codexPool, selectionStreamRef, skippedCodexPollRef,
}: {
  apiBase: string;
  draftTargetKey: string;
  config: ProvidersConfig | null;
  workspaceSelected: string | null;
  pools: Pick<AccountPools, "oauthCardProviders" | "keyCardProviders" | "refreshAccountRosters" | "accountSets" | "fetchAccountSets">;
  codexPool: CodexAccountPoolController;
  selectionStreamRef: RefObject<{ isHealthy: () => boolean }>;
  skippedCodexPollRef: RefObject<boolean>;
}) {
  const { oauthCardProviders, keyCardProviders, refreshAccountRosters, accountSets, fetchAccountSets } = pools;
  const failedRosterRefresh = useRef<{ targetKey: string } | null>(null);
  const refreshSelection = useCallback(async (target?: AccountSelectionTarget) => {
    if (target && !(target.kind === "oauth" ? oauthCardProviders : keyCardProviders).includes(target.provider)) return true;
    const refreshed = await refreshAccountRosters(target, undefined, true);
    if (!refreshed) failedRosterRefresh.current = { targetKey: draftTargetKey };
    return refreshed;
  }, [refreshAccountRosters, oauthCardProviders, keyCardProviders, draftTargetKey]);
  const selectionStream = useAccountSelectionEvents(apiBase, draftTargetKey, config !== null, refreshSelection);
  useLayoutEffect(() => { selectionStreamRef.current = selectionStream; }, [selectionStream, selectionStreamRef]);
  const refreshCodexPool = codexPool.load;
  const previousWorkspaceSelectedRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousWorkspaceSelectedRef.current;
    previousWorkspaceSelectedRef.current = workspaceSelected;
    if (workspaceSelected === "openai" && ((previous !== null && previous !== "openai") || skippedCodexPollRef.current)) {
      skippedCodexPollRef.current = false;
      void refreshCodexPool();
      return;
    }
    if (workspaceSelected === "openai") skippedCodexPollRef.current = false;
  }, [refreshCodexPool, skippedCodexPollRef, workspaceSelected]);
  const selectedProvider = workspaceSelected ? config?.providers[workspaceSelected] : undefined;
  const selectedAccount = workspaceSelected ? accountSets[workspaceSelected]?.accounts.find(row => row.active) : undefined;
  const unmeasuredAccount = selectedAccount?.quotaMode === "probe" && selectedAccount.quota === undefined
    && !selectedAccount.quotaPending && !selectedAccount.quotaUnavailable && !selectedAccount.paused
    && !selectedAccount.needsReauth ? selectedAccount.id : undefined;
  const unmeasuredProvider = workspaceSelected && selectedProvider?.authMode === "oauth" && unmeasuredAccount
    && anthropicInstanceRowShapeMatches(workspaceSelected, selectedProvider) ? workspaceSelected : undefined;
  // An unmeasured account has no quota reading until its roster is read again; reading it is the
  // load this resource owns, re-run whenever the row or the loader changes, as the effect it replaced did.
  useKeyedClientResource(
    `provider-unmeasured-account:${apiBase}:${unmeasuredProvider ?? ""}:${unmeasuredAccount ?? ""}`,
    [fetchAccountSets, selectedProvider, unmeasuredAccount, unmeasuredProvider],
    async () => {
      if (unmeasuredProvider) await fetchAccountSets([unmeasuredProvider]);
      return true;
    },
    { enabled: unmeasuredProvider !== undefined },
  );
  const rosterKey = JSON.stringify([draftTargetKey, apiBase, oauthCardProviders.toSorted(), keyCardProviders.toSorted()]);
  const rosterRecoveryKeyRef = useRef<string | null>(null);
  useKeyedClientResource(`provider-rosters:${rosterKey}`, [rosterKey], async signal => {
    // Existing bootstrap effects own the first enriched reads. This resource is recovery only.
    if (rosterRecoveryKeyRef.current !== rosterKey) { rosterRecoveryKeyRef.current = rosterKey; return true; }
    const failed = failedRosterRefresh.current;
    const healthy = selectionStream.isHealthy();
    if (!healthy || failed?.targetKey === draftTargetKey) {
      if (!healthy) selectionStream.recover();
      const refreshed = await refreshAccountRosters(undefined, signal, true);
      if (refreshed && failedRosterRefresh.current === failed) failedRosterRefresh.current = null;
      return refreshed;
    }
    // Selection events do not announce changes to usage observed on inference responses.
    const passive = oauthCardProviders.filter(provider => accountSets[provider]?.accounts.some(account => account.quotaMode === "passive"));
    const refreshed = await Promise.all(passive.map(provider => refreshAccountRosters({ provider, kind: "oauth" }, signal, true)));
    return refreshed.every(Boolean);
  }, { enabled: config !== null, pollMs: 30_000 });
}
