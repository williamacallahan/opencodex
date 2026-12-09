import { useCallback } from "react";
import { useDataSurface } from "../../data-surface";
import { loadCursorIntegrationStatus } from "./cursor-api";
import {
  buildOverviewRows,
  countOverviewRows,
  type ApiKeyReadPhase,
} from "./overview-clients";
import {
  loadApiKeyCount,
  loadClaudeCodeStatus,
  loadClaudeDesktopStatus,
  loadCodexRoutingStatus,
  loadGrokFenceStatus,
  loadIntegrationJournal,
  loadIntegrationStates,
  canDisableKiloWithCandidateIssue,
  type IntegrationJournalRow,
  type IntegrationStatus,
} from "./integration-api";
import { loadNativeIntegrations, type NativeStatus } from "./native-api";

export function isApplied(status: IntegrationStatus): boolean {
  return status.state === "current" || status.state === "stale" || canDisableKiloWithCandidateIssue(status);
}

/** Every read behind the integrations overview: the file clients, the journal and the five native surfaces. */
export function useIntegrationsOverviewData(apiBase: string, active: boolean) {
  const fetchStates = useCallback(
    async (signal: AbortSignal) => (await loadIntegrationStates(apiBase, signal)).clients,
    [apiBase],
  );
  const fetchHistory = useCallback(
    async (signal: AbortSignal) => (await loadIntegrationJournal(apiBase, undefined, signal)).operations,
    [apiBase],
  );
  /*
   * The five surfaces that are not file clients. Each is read ONCE per visit
   * and on an explicit refresh — deliberately no `pollMs`: `/api/claude-code`
   * answers ~36 KB to give up two booleans and `/api/keys` measured 466 ms, so
   * a timer would spend that repeatedly to learn nothing new. `enabled: active`
   * keeps all five quiet while the panel is mounted but hidden.
   */
  const fetchCodex = useCallback(
    (signal: AbortSignal) => loadCodexRoutingStatus(apiBase, signal),
    [apiBase],
  );
  const fetchKeyCount = useCallback(
    (signal: AbortSignal) => loadApiKeyCount(apiBase, signal),
    [apiBase],
  );
  const fetchClaude = useCallback(
    (signal: AbortSignal) => loadClaudeCodeStatus(apiBase, signal),
    [apiBase],
  );
  const fetchClaudeDesktop = useCallback(
    (signal: AbortSignal) => loadClaudeDesktopStatus(apiBase, signal),
    [apiBase],
  );
  const fetchGrok = useCallback(
    (signal: AbortSignal) => loadGrokFenceStatus(apiBase, signal),
    [apiBase],
  );
  const fetchCursor = useCallback(
    (signal: AbortSignal) => loadCursorIntegrationStatus(apiBase, signal),
    [apiBase],
  );
  const fetchNative = useCallback(
    async (signal: AbortSignal) => (await loadNativeIntegrations(apiBase, signal))?.clients ?? null,
    [apiBase],
  );

  const statesResource = useDataSurface<IntegrationStatus[]>(
    `integration-states:${apiBase}`,
    [apiBase],
    fetchStates,
    { isEmpty: rows => rows.length === 0, enabled: active, sessionCacheKey: `ocx.integrations.states.v1:${apiBase}` },
  );
  const historyResource = useDataSurface<IntegrationJournalRow[]>(
    `integration-journal-all:${apiBase}`,
    [apiBase],
    fetchHistory,
    { isEmpty: rows => rows.length === 0, enabled: active, sessionCacheKey: `ocx.integrations.journal.v1:${apiBase}` },
  );
  const codexResource = useDataSurface(
    `integration-codex:${apiBase}`,
    [apiBase],
    fetchCodex,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.codex.v1:${apiBase}` },
  );
  const keysResource = useDataSurface(
    `integration-keys:${apiBase}`,
    [apiBase],
    fetchKeyCount,
    // The loader now throws instead of resolving null, so null is not a value
    // it can produce. Leaving the old predicate would outlive its contract.
    { isEmpty: () => false, enabled: active, sessionCacheKey: `ocx.integrations.keys.v1:${apiBase}` },
  );
  const claudeResource = useDataSurface(
    `integration-claude:${apiBase}`,
    [apiBase],
    fetchClaude,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.claude.v1:${apiBase}` },
  );
  const claudeDesktopResource = useDataSurface(
    `integration-claude-desktop:${apiBase}`,
    [apiBase],
    fetchClaudeDesktop,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.claude-desktop.v1:${apiBase}` },
  );
  const grokResource = useDataSurface(
    `integration-grok:${apiBase}`,
    [apiBase],
    fetchGrok,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.grok.v1:${apiBase}` },
  );
  const cursorResource = useDataSurface(
    `integration-cursor:${apiBase}`,
    [apiBase],
    fetchCursor,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.cursor.v1:${apiBase}` },
  );
  const nativeResource = useDataSurface<NativeStatus[] | null>(
    `integration-native:${apiBase}`,
    [apiBase],
    fetchNative,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.native.v1:${apiBase}` },
  );

  const clients = statesResource.state.data ?? [];
  const history = historyResource.state.data ?? [];
  const appliedClients = clients.filter(isApplied);
  const installedFileClients = clients.filter(client => client.installed);
  /*
   * "Settled" is what separates a client the server omitted from one whose
   * list has not answered yet. `undefined` covers both pre-response and cold
   * failures, while a stale-with-error state still holds real rows.
   */
  const clientsSettled = statesResource.state.data !== undefined;
  const native = nativeResource.state.data ?? null;
  // `readOptional` returns null for a failed probe. Only an actual array is a
  // settled contract; an empty array is meaningful and removes both switches.
  const nativeSettled = native !== null;
  /*
   * The three phases the keys row distinguishes, read off the resource rather
   * than guessed from a null — the same idiom as clientsSettled above. A failed
   * read must never reach the count branch: `failed-with-stale` still carries
   * the previous number, and rendering it would report a stale credential
   * inventory as current.
   */
  const keyPhase: ApiKeyReadPhase =
    keysResource.state.kind === "cold" || keysResource.state.kind === "retrying-cold"
      ? "checking"
      : keysResource.state.kind === "failed-cold" || keysResource.state.kind === "failed-with-stale"
        ? "unavailable"
        : "settled";
  const { keysRow, rows } = buildOverviewRows({
    clients,
    clientsSettled,
    codex: codexResource.state.data ?? null,
    keyCount: keysResource.state.data ?? null,
    keyPhase,
    claude: claudeResource.state.data ?? null,
    claudeDesktop: claudeDesktopResource.state.data ?? null,
    grok: grokResource.state.data ?? null,
    cursor: cursorResource.state.data ?? null,
    native,
    nativeSettled,
  });
  const counts = countOverviewRows(rows);

  const lastChange = history[0]?.at;

  /*
   * `refresh()` on the resource layer is deliberately fire-and-forget: it
   * kicks a fetch and stores the error rather than throwing. Awaiting it
   * resolves immediately, so it can only ever repaint the UI — it can never
   * tell a caller whether the new state actually arrived.
   */
  const refresh = () => {
    statesResource.refresh();
    historyResource.refresh();
    codexResource.refresh();
    keysResource.refresh();
    claudeResource.refresh();
    claudeDesktopResource.refresh();
    grokResource.refresh();
    nativeResource.refresh();
  };

  const refreshNativeDetails = () => {
    nativeResource.refresh();
    codexResource.refresh();
    claudeResource.refresh();
    grokResource.refresh();
  };

  return {
    statesResource, historyResource, history, clients, appliedClients, installedFileClients, clientsSettled,
    keysRow, rows, counts, lastChange, refresh, refreshNativeDetails,
  };
}
