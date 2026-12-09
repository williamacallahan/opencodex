import { useMemo } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { ProvidersConfig } from "./providers-shared";

/** Context value for the Codex credits switch: visibility from config, and the refreshes a change triggers. */
export function useCodexCreditsVisibilityValue({ config, setConfig, refreshConfigResult, fetchProviderQuotas, fetchKeyPools, keyPools }: {
  config: ProvidersConfig | null;
  setConfig: Dispatch<SetStateAction<ProvidersConfig | null>>;
  refreshConfigResult: () => unknown;
  fetchProviderQuotas: () => unknown;
  fetchKeyPools: (providers: string[]) => unknown;
  keyPools: Record<string, unknown>;
}) {
  const showCodexCredits = config?.showCodexCredits === true;
  const codexCreditsVisibility = useMemo(() => ({
    visible: showCodexCredits,
    onConfirmed: (visible: boolean) => {
      if (showCodexCredits === visible) return;
      setConfig(current => current ? { ...current, showCodexCredits: visible } : current);
      void refreshConfigResult();
      void fetchProviderQuotas();
      void fetchKeyPools(Object.keys(keyPools));
    },
  }), [showCodexCredits, setConfig, refreshConfigResult, fetchProviderQuotas, fetchKeyPools, keyPools]);
  return codexCreditsVisibility;
}
