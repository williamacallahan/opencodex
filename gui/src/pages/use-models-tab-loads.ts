import { useEffect, type MutableRefObject } from "react";
import { startVisibilityPoll } from "../visibility-poll";

/** The catalog tab's side loads: reviewer settings while hidden, and the v2 poll and one-shot reads while shown. */
export function useModelsTabLoads({
  apiBase, catalogActive, v2BusyRef, loadShadowCall, loadAutoReview, loadV2, loadPresets, loadModelDiscovery,
}: {
  apiBase: string;
  catalogActive: boolean;
  v2BusyRef: MutableRefObject<boolean>;
  loadShadowCall: () => Promise<unknown>;
  loadAutoReview: () => Promise<unknown>;
  loadV2: () => Promise<unknown>;
  loadPresets: () => Promise<unknown>;
  loadModelDiscovery: () => Promise<unknown>;
}) {
  useEffect(() => {
    if (catalogActive) return;
    // A hidden mounted panel may still hold the previous server's reviewer settings.
    void loadAutoReview();
  }, [apiBase, catalogActive, loadAutoReview]);
  // Shadow/v2 controls must not wait on the models catalog (live discovery can be slow).
  useEffect(() => {
    // Both belong to the catalog tab; a hidden panel polling /api/v2 every ten seconds
    // is the same leak as the catalog poll above.
    if (!catalogActive) return;
    const timeout = window.setTimeout(() => {
      void loadShadowCall();
      void loadAutoReview();
      void loadV2();
      // Preset previews belong to the same tab. Loaded once rather than polled: the rules are
      // shipped code and the catalog poll above already refreshes the rows they describe.
      void loadPresets();
      void loadModelDiscovery();
    }, 0);
    // Hidden tab: no timer, no /api/v2 traffic; the make-up tick refreshes on return.
    const stop = startVisibilityPoll(() => {
      if (!v2BusyRef.current) void loadV2();
    }, 10_000);
    return () => {
      window.clearTimeout(timeout);
      stop();
    };
  }, [catalogActive, v2BusyRef, loadShadowCall, loadAutoReview, loadV2, loadPresets, loadModelDiscovery]);
}
