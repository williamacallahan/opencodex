import { useCallback, useEffect, useEffectEvent, useRef, type Dispatch } from "react";
import { LinkApiError, parseRemoteLinkStatus, requestLinkJson } from "../remote-link-api";
import { errorKey } from "./remote-link-model";
import type { RemoteLinkAction } from "./remote-link-state";

/** Reads link status on mount and every five seconds while the tab is visible. */
export function useRemoteLinkStatus(apiBase: string, sessionReady: boolean, hasFailedAction: boolean, dispatch: Dispatch<RemoteLinkAction>) {
  const statusRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const statusSequenceRef = useRef(0);
  const restartingRef = useRef(false);

  const abortStatusRequest = useCallback(() => {
    statusSequenceRef.current += 1;
    statusRequestRef.current?.controller.abort();
    statusRequestRef.current = null;
  }, []);

  const refreshStatus = useCallback(async () => {
    // While this computer restarts into a Child, the draining standalone cannot answer; the
    // /healthz wait below owns the page until it reloads.
    if (!sessionReady || document.visibilityState === "hidden" || restartingRef.current) return;
    statusRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = ++statusSequenceRef.current;
    statusRequestRef.current = { controller, sequence };
    try {
      const value = parseRemoteLinkStatus(await requestLinkJson<unknown>(apiBase, "/api/link/status?children=1", { signal: controller.signal }));
      if (controller.signal.aborted || statusSequenceRef.current !== sequence) return;
      dispatch({ type: "status-loaded", status: value, hasFailedAction });
    } catch (error) {
      if (controller.signal.aborted || statusSequenceRef.current !== sequence) return;
      dispatch({
        type: "status-failed",
        error: errorKey(error),
        authorizationFailed: error instanceof LinkApiError && (error.status === 401 || error.status === 403),
      });
    } finally {
      if (statusRequestRef.current?.sequence === sequence) statusRequestRef.current = null;
    }
  }, [apiBase, dispatch, hasFailedAction, sessionReady]);

  const refreshStatusOnEffect = useEffectEvent(() => { void refreshStatus(); });

  useEffect(() => {
    if (!sessionReady) return;
    void Promise.resolve().then(refreshStatusOnEffect);
    const poll = window.setInterval(refreshStatusOnEffect, 5_000);
    const onVisibility = () => { if (document.visibilityState === "visible") refreshStatusOnEffect(); else abortStatusRequest(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearInterval(poll); document.removeEventListener("visibilitychange", onVisibility); abortStatusRequest(); };
  }, [abortStatusRequest, sessionReady]);

  return { refreshStatus, abortStatusRequest, restartingRef };
}
