import { useEffect, useEffectEvent, useState } from "react";
import { readJsonIfOk } from "../../fetch-json";
import type { CatalogPreset } from "../provider-catalog/provider-presets";

export type ChoicesStatus = "idle" | "loading" | "ready" | "error";

/**
 * Loads the provider preset's endpoint choices (for example the Qwen Cloud endpoint picker).
 * `onChoices` runs once per successful read so the form can select the choice that matches
 * its current base URL without re-fetching when that URL changes.
 */
export function useProviderPresetChoices(
  apiBase: string | undefined,
  providerId: string,
  onChoices: (choices: CatalogPreset["baseUrlChoices"]) => void,
) {
  const [baseUrlChoices, setBaseUrlChoices] = useState<CatalogPreset["baseUrlChoices"]>();
  // "" is the same-origin dashboard and must load like any other server base.
  const [choicesStatus, setChoicesStatus] = useState<ChoicesStatus>(apiBase !== undefined ? "loading" : "idle");
  const applyChoices = useEffectEvent(onChoices);
  useEffect(() => {
    if (apiBase === undefined) return;
    let cancelled = false;
    fetch(`${apiBase}/api/provider-presets`)
      .then(r => readJsonIfOk<{ providers?: CatalogPreset[] }>(r))
      .then((d) => {
        if (cancelled) return;
        if (!d) {
          setBaseUrlChoices(undefined);
          setChoicesStatus("error");
          return;
        }
        const preset = (d.providers ?? []).find(p => p.id === providerId);
        const choices = preset?.baseUrlChoices;
        setBaseUrlChoices(choices);
        setChoicesStatus("ready");
        applyChoices(choices);
      })
      .catch(() => {
        if (cancelled) return;
        setBaseUrlChoices(undefined);
        setChoicesStatus("error");
      });
    return () => { cancelled = true; };
    // Remount per target/provider; the form's current draft base URL picks the endpoint choice.
  }, [apiBase, providerId]);
  return { baseUrlChoices, choicesStatus };
}
