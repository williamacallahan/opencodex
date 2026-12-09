import { useCallback, useEffect, useState } from "react";
import type { PromptProbeDto } from "../../pages/codex-set-prompt";

/**
 * Rendered layer text, fetched lazily on first dialog open. It shells out to
 * `codex debug prompt-input`, so it is not part of the panel load - a user who
 * never opens a layer never pays for it.
 */
export function usePromptProbe(apiBase: string) {
  const [layerText, setLayerText] = useState<PromptProbeDto | null>(null);

  /**
   * Drop the measured text after any write. It describes the configuration that
   * just changed, so keeping it would show a layer's old body and old byte count
   * beside a switch that now reads off. Nulling it re-triggers the fetch.
   */
  const invalidateLayerText = useCallback(() => { setLayerText(null); }, []);

  useEffect(() => {
    // Fetch on panel mount, not on first dialog open: size is what a user needs to
    // DECIDE with, and a prompt-budget page that hides which layer costs 15 KB is
    // asking them to guess.
    if (layerText !== null) return;
    const controller = new AbortController();
    // Two mechanisms, two jobs. The controller aborts the in-flight request so the server can
    // cancel the probe child it spawned for us; the flag is what guards `setState` after an
    // await. `signal.aborted` would read the same at runtime, but the lint rule that catches
    // post-await state updates does not follow it, and losing that check on this effect is a
    // worse trade than carrying one extra variable.
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(apiBase + "/api/codex-prompt/text", { signal: controller.signal });
        // Status first. A 500 body still parses as JSON, and `{}` deserialized
        // into this shape reads as a probe that succeeded and found no layers -
        // so every row would silently lose its byte count and every dialog would
        // claim the layer sent nothing.
        if (!res.ok) {
          if (!cancelled) setLayerText({ ok: false, failure: { kind: "request-failed" } });
          return;
        }
        const body = await res.json() as PromptProbeDto;
        if (!cancelled) setLayerText(body);
      } catch {
        // A failed probe is a missing body, not a broken page. An abort lands here too, and the
        // flag is what keeps it from writing state into an unmounted panel.
        if (!cancelled) setLayerText({ ok: false, failure: { kind: "request-failed" } });
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [layerText, apiBase]);

  return { layerText, setLayerText, invalidateLayerText };
}
