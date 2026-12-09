import { useCallback, useEffect, useState } from "react";
import type { TFn } from "../i18n/shared";
import { readJsonIfOk } from "../fetch-json";
import { editModelAlias, editProviderAlias } from "./models-alias-editing";

export interface AliasView {
  providers: Record<string, string>;
  models: Record<string, Record<string, { alias: string; source: "user" | "builtin"; stale?: boolean }>>;
  defaults: { global: boolean; providers: Record<string, boolean> };
}

async function fetchAliases(apiBase: string, signal?: AbortSignal) {
  const response = await fetch(`${apiBase}/api/aliases`, { signal });
  return await readJsonIfOk<AliasView>(response);
}

/** Provider and model aliases, the default-alias switches, and the aliases table toggle. */
export function useModelAliases({ apiBase, t, publishFeedback }: {
  apiBase: string;
  t: TFn;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const [aliases, setAliases] = useState<AliasView>({ providers: {}, models: {}, defaults: { global: false, providers: {} } });
  const [showAliases, setShowAliases] = useState(false);

  const reloadAliases = useCallback(async (signal?: AbortSignal) => {
    const data = await fetchAliases(apiBase, signal);
    if (data && !signal?.aborted) setAliases(data);
  }, [apiBase]);
  useEffect(() => {
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const data = await fetchAliases(apiBase, controller.signal);
        if (data && !controller.signal.aborted) setAliases(data);
      } catch {
        // An unreachable server keeps the aliases already on screen.
      }
    };
    void refresh();
    return () => controller.abort();
  }, [apiBase]);

  const aliasEditingDeps = { apiBase, t, reloadAliases, publishFeedback };
  const saveProviderAlias = (provider: string) =>
    editProviderAlias(provider, aliases.providers[provider] ?? "", aliasEditingDeps);
  const saveModelAlias = (provider: string, model: string) =>
    editModelAlias(provider, model, aliases.models[provider]?.[model]?.alias ?? "", aliasEditingDeps);

  const setDefaultAliases = async (enabled: boolean, provider?: string) => {
    const response = await fetch(`${apiBase}/api/default-aliases`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled, ...(provider ? { provider } : {}) }),
    });
    if (response.ok) await reloadAliases();
  };
  return { aliases, showAliases, setShowAliases, saveProviderAlias, saveModelAlias, setDefaultAliases };
}
