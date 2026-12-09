import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import {
  bootstrapApiSession, configureApiTargets, DEVICE_PROOF_CHANGED_EVENT, hasApiSession, SESSION_CHANGED_EVENT, TARGET_CHANGED_EVENT,
} from "./api";
import { ClientStateChangedError, discoverApiTargets, isConnectedRuntime, type ApiTargets } from "./api-targets";
import { createTargetDiscovery, sameApiTargets } from "./api-target-lifecycle";

/** Discovers the machine and shared API planes and keeps them current as the session, target, or focus changes. */
export function useApiTargetDiscovery(
  initialBase: string,
  initialTargets: ApiTargets,
  setSharedSessionReady: Dispatch<SetStateAction<boolean>>,
) {
  const [targets, setTargets] = useState<ApiTargets>(initialTargets);
  // Standalone starts settled: there is nothing to discover, so nothing to wait for.
  // Gating the page on discovery made a plain install show remote-hub loading copy before
  // its own dashboard, for a feature the operator never enabled.
  const [targetsSettled, setTargetsSettled] = useState(() => !isConnectedRuntime());
  const [targetError, setTargetError] = useState<"unavailable" | "client-state-changed" | null>(null);

  useEffect(() => {
    const discovery = createTargetDiscovery({
      initialBase,
      discover: discoverApiTargets,
      configure: configureApiTargets,
      bootstrap: bootstrapApiSession,
      hasSession: hasApiSession,
      onTargets: next => setTargets(prev => sameApiTargets(prev, next) ? prev : next),
      onSessionReady: setSharedSessionReady,
      onError: setTargetError,
      onSettled: setTargetsSettled,
      isClientStateChanged: error => error instanceof ClientStateChangedError,
    });
    void discovery.refresh();
    const refresh = () => { void discovery.refresh(); };
    const visibility = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener(SESSION_CHANGED_EVENT, refresh);
    window.addEventListener(DEVICE_PROOF_CHANGED_EVENT, refresh);
    window.addEventListener(TARGET_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      discovery.dispose();
      window.removeEventListener(SESSION_CHANGED_EVENT, refresh);
      window.removeEventListener(DEVICE_PROOF_CHANGED_EVENT, refresh);
      window.removeEventListener(TARGET_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [initialBase, setSharedSessionReady]);

  return { targets, targetsSettled, targetError };
}
