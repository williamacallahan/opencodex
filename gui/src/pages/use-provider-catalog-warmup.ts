import { useKeyedClientResource } from "../client-resource";
import type { CatalogPreset } from "../components/provider-catalog/provider-presets";
import { readUsageResponseJson, usageSummary30dResourceKey } from "../usage-summary-resource";

/** Presets and 30-day usage the Add Provider catalog reads, fetched while the page is open. */
export function useProviderCatalogWarmup(apiBase: string, draftTargetKey: string) {
  // Warm the Add Provider catalog cache while the page is open so opening the
  // modal does not wait on a cold /api/provider-presets round-trip (~same key as
  // AddProviderModal). Prefetch usage too so the catalog does not paint alpha then
  // re-rank when the slow usage probe (~5s cold) finally returns.
  const presetResource = useKeyedClientResource(
    `add-provider-presets:${draftTargetKey}`,
    [apiBase, draftTargetKey],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/provider-presets`, { signal });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json() as { providers?: CatalogPreset[] };
      return Array.isArray(data.providers) && data.providers.length > 0 ? data.providers : null;
    },
  );
  useKeyedClientResource(
    usageSummary30dResourceKey(apiBase, "all", draftTargetKey),
    [apiBase],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/usage?range=30d`, { signal });
      return await readUsageResponseJson<{ providers?: Array<{ provider: string; requests: number }> }>(res);
    },
    { deadlineMs: 60_000 }, // shared usage-summary key: all four subscribers raise the deadline together
  );
  return presetResource;
}
