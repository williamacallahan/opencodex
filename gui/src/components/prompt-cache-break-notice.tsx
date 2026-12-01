import { useEffect, useState } from "react";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { formatTokens } from "../format-tokens";
import { IconAlert } from "../icons";
import { useI18n, type TKey } from "../i18n/shared";
import { startVisibilityPoll } from "../visibility-poll";
import type { PromptCacheBreakCause } from "../i18n/prompt-cache-break-copy";

type ProviderBreaks = { provider: string; turns: number; lostTokens: number; causes: Partial<Record<PromptCacheBreakCause, number>> };

export function PromptCacheBreakNotice({ apiBase, targetKey }: { apiBase: string; targetKey: string }) {
  const { t, locale } = useI18n();
  const [snapshot, setSnapshot] = useState<{ apiBase: string; targetKey: string; providers: ProviderBreaks[] }>({ apiBase, targetKey, providers: [] });
  // Rows belong to the hub that returned them: another hub on the same relay URL starts with none.
  const providers = snapshot.apiBase === apiBase && snapshot.targetKey === targetKey ? snapshot.providers : [];
  useEffect(() => {
    const setProviders = (next: ProviderBreaks[]) => setSnapshot({ apiBase, targetKey, providers: next });
    let cancelled = false;
    let inFlight = false;
    let refused = false;
    let active: BoundedFetch | null = null;
    const poll = async () => {
      if (inFlight || refused) return;
      inFlight = true;
      const bounded = createBoundedFetch(10_000);
      active = bounded;
      try {
        const response = await fetch(`${apiBase}/api/diagnostics/prompt-cache`, { signal: bounded.signal });
        // A linked child hub may not read this hub-wide view; asking again every 30 seconds changes nothing.
        if (response.status === 403) { refused = true; throw new Error("prompt cache diagnostics refused"); }
        if (!response.ok) throw new Error("prompt cache diagnostics unavailable");
        const body = await response.json() as { providers?: ProviderBreaks[] };
        if (!cancelled) setProviders(Array.isArray(body.providers) ? body.providers : []);
      } catch {
        if (!cancelled) setProviders([]);
      } finally {
        bounded.clear();
        if (active === bounded) active = null;
        inFlight = false;
      }
    };
    void poll();
    const stop = startVisibilityPoll(() => void poll(), 30_000);
    return () => { cancelled = true; active?.controller.abort(); active?.clear(); stop(); };
  }, [apiBase, targetKey]);

  if (!providers.length) return null;
  return <div className="notice notice-err maintenance-notice" role="alert">
    <IconAlert />
    <div>
      <div className="font-semibold">{t("dash.cacheBreak.title")}</div>
      {providers.map(provider => {
        const cause = Object.entries(provider.causes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "ledger";
        return <div key={provider.provider} className="text-control">{t("dash.cacheBreak.row", {
          provider: provider.provider, turns: provider.turns, tokens: formatTokens(provider.lostTokens, locale),
          cause: t(`dash.cacheBreak.${cause}` as TKey),
        })}</div>;
      })}
    </div>
  </div>;
}
