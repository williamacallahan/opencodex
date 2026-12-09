import { useEffect, useState } from "react";
import { createBoundedFetch } from "../../bounded-fetch";
import { readJsonIfOk } from "../../fetch-json";
import { startVisibilityPoll } from "../../visibility-poll";
import type { PacingStatus } from "./ProviderPacingSettings";

/** Polls the provider's live request-pacing queue while the page is visible. */
export function useProviderPacingStatus(apiBase: string | undefined, providerName: string): PacingStatus | null {
  const [pacingStatus, setPacingStatus] = useState<PacingStatus | null>(null);
  useEffect(() => {
    if (apiBase === undefined) return;
    let active = true;
    let inFlight = false;
    const load = () => {
      // Guarded + bounded: a hung pacing read must never stack or pin the panel.
      if (inFlight) return;
      inFlight = true;
      const bounded = createBoundedFetch(10_000);
      fetch(`${apiBase}/api/provider-request-pacing?name=${encodeURIComponent(providerName)}`, { signal: bounded.signal })
        .then(r => readJsonIfOk<PacingStatus>(r))
        .then(status => { if (active && status) setPacingStatus(status); })
        .catch(() => undefined)
        .finally(() => { bounded.clear(); inFlight = false; });
    };
    load();
    const stop = startVisibilityPoll(load, 2_000);
    return () => { active = false; stop(); };
  }, [apiBase, providerName]);
  return pacingStatus;
}
