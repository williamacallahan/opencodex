import { useMemo, useState } from "react";
import { readJsonIfOk } from "../fetch-json";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { isDesktopStatus, type DesktopStatus } from "./claude-desktop-model";

/**
 * The status poll is a separate resource: visibility pauses it without unmounting the
 * profile editor, which keeps its drafts intact across Code/Desktop tab switches.
 */
export function useClaudeDesktopStatus(apiBase: string, active: boolean) {
  const statusCacheKey = `ocx.claude-desktop.status.v1:${apiBase}`;
  const statusResourceKey = `claude-desktop-status:${apiBase}`;
  const cachedStatusEntry = readSessionListCacheEntry<DesktopStatus>(statusCacheKey);
  const cachedStatus = cachedStatusEntry && isDesktopStatus(cachedStatusEntry.data)
    ? cachedStatusEntry.data
    : null;
  const statusResource = useDataSurface<DesktopStatus>(
    statusResourceKey,
    [apiBase],
    async (signal) => {
      const response = await fetch(`${apiBase}/api/claude-desktop/status`, { signal });
      const next = await readJsonIfOk<unknown>(response);
      if (!isDesktopStatus(next)) throw new Error("Claude Desktop status unavailable");
      writeSessionListCacheEntry(statusCacheKey, next);
      return next;
    },
    // Polled, so no staleAfterMs: the cadence already keeps it fresh.
    { isEmpty: () => false, pollMs: 5000, enabled: active, initialData: cachedStatus ?? undefined },
  );
  const statusState = statusResource.state;
  const status = statusState.data ?? cachedStatus;
  const statusFailed = statusState.showError;

  // Post-PUT mirror: the bindings endpoint returns the full map, so the card renders
  // it immediately instead of waiting on the 5s status poll. A status payload whose
  // bindings differ (another writer, or the poll confirming the save) retakes ownership.
  const statusBindings = status?.firstParty?.modelBindings;
  const statusBindingsJson = statusBindings ? JSON.stringify(statusBindings) : null;
  const [bindingsOverride, setBindingsOverride] = useState<Record<string, string> | null>(null);
  const [seenBindingsJson, setSeenBindingsJson] = useState(statusBindingsJson);
  if (seenBindingsJson !== statusBindingsJson) {
    setSeenBindingsJson(statusBindingsJson);
    setBindingsOverride(null);
  }
  const firstPartyBindings = bindingsOverride ?? statusBindings ?? {};
  const pickerSuggestions = useMemo(() => status?.firstParty?.pickerSuggestions ?? [], [status]);

  return { statusResource, status, statusFailed, firstPartyBindings, setBindingsOverride, pickerSuggestions };
}
