import { readUsageResponseJson, usageSummary30dResourceKey, type UsageReadMetadata } from "../usage-summary-resource";
import { useKeyedClientResource } from "../client-resource";
import type { CatalogPreset } from "./provider-catalog/provider-presets";

/** The three reads the add-provider modal shows: OAuth support, the preset catalog, and 30-day usage rank. */
export function useAddProviderResources({ apiBase, suppliedTargetKey, fallbackPresets }: {
  apiBase: string;
  suppliedTargetKey: string | undefined;
  fallbackPresets: CatalogPreset[];
}) {
  const oauthPoll = useKeyedClientResource(
    `add-provider-oauth:${suppliedTargetKey ?? apiBase}`,
    [apiBase, suppliedTargetKey],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/oauth/providers`, { signal });
      if (!res.ok) return [] as string[];
      const data = await res.json() as { providers?: string[] };
      return data.providers ?? [];
    },
  );
  const presetsPoll = useKeyedClientResource(
    `add-provider-presets:${suppliedTargetKey ?? apiBase}`,
    [apiBase, suppliedTargetKey],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/provider-presets`, { signal });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json() as { providers?: CatalogPreset[] };
      return Array.isArray(data.providers) && data.providers.length > 0 ? data.providers : null;
    },
  );
  const usagePoll = useKeyedClientResource(
    usageSummary30dResourceKey(apiBase, "all", suppliedTargetKey),
    [apiBase, suppliedTargetKey],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/usage?range=30d`, { signal });
      return await readUsageResponseJson<UsageReadMetadata & { providers?: Array<{ provider: string; requests: number }> }>(res);
    },
    { deadlineMs: 60_000 }, // shared usage-summary key: all four subscribers raise the deadline together
  );

  return {
    oauthSupported: oauthPoll.data ?? [],
    presets: presetsPoll.data ?? fallbackPresets,
    presetsLoading: presetsPoll.loading,
    usageData: usagePoll.data,
    usageRank: Object.fromEntries((usagePoll.data?.providers ?? []).map(row => [row.provider, row.requests])),
  };
}
