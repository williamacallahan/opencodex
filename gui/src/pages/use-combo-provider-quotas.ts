import { useCallback, useEffect, useState } from "react";
import { nextProviderQuotaStateExpiration, providerQuotaStatesFromReports } from "../combo-workspace-data";
import { useDataSurface } from "../data-surface";
import { hostDocumentHidden, onHostVisibilityChange } from "../host-visibility";

type ProviderQuotasDto = { reports?: unknown };

/** Provider quota states for the combo workspace, re-evaluated when a state's window expires. */
export function useComboProviderQuotas(apiBase: string, active: boolean) {
  const [quotaNow, setQuotaClock] = useState(() => Date.now());
  const loadProviderQuotas = useCallback(async (signal?: AbortSignal): Promise<ProviderQuotasDto> => {
    const response = await fetch(`${apiBase}/api/provider-quotas`, { signal });
    if (!response.ok) throw new Error("combo quota load failed");
    const payload = await response.json() as unknown;
    if (!signal?.aborted) setQuotaClock(Date.now());
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as ProviderQuotasDto
      : {};
  }, [apiBase]);
  const quotaResource = useDataSurface<ProviderQuotasDto>(
    `ocx.combos.provider-quotas.v1:${apiBase}`,
    [apiBase],
    loadProviderQuotas,
    {
      isEmpty: () => false,
      pollMs: 60_000,
      pauseWhenHidden: true,
      enabled: active,
    },
  );
  const quotaReports = active && quotaResource.lastAttemptOk ? quotaResource.data?.reports : undefined;
  const providerQuotaStates = providerQuotaStatesFromReports(quotaReports, quotaNow);
  const quotaExpiry = nextProviderQuotaStateExpiration(quotaReports, quotaNow);
  useEffect(() => {
    if (!active) return;
    const recheck = () => setQuotaClock(Date.now());
    // The render may cross this boundary before effects run. Keep its deadline and wake now.
    // A new snapshot may be newer than this clock, so unknown state also gets one immediate check.
    const timer = window.setTimeout(recheck,
      quotaExpiry === undefined ? 0 : Math.max(0, quotaExpiry - Date.now()));
    const onVisible = () => { if (!hostDocumentHidden()) recheck(); };
    const unsubscribeVisibility = onHostVisibilityChange(onVisible);
    return () => {
      window.clearTimeout(timer);
      unsubscribeVisibility();
    };
  }, [active, apiBase, quotaResource.data, quotaResource.lastAttemptOk, quotaExpiry]);

  return { states: providerQuotaStates, refresh: quotaResource.refresh };
}
