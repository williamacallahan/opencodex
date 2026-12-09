import { useEffect, useRef } from "react";
import { subscribeKiroDeviceFinal } from "../kiro-device-login-finalizer";

/** First config and OAuth reads for a target, issued once per target even under StrictMode. */
export function useProvidersBootstrap({ apiBase, draftTargetKey, fetchConfig, fetchOauth }: {
  apiBase: string;
  draftTargetKey: string;
  fetchConfig: () => Promise<void>;
  fetchOauth: () => unknown;
}) {
  // Which target this instance has already bootstrapped. StrictMode double-invokes the mount
  // effect and its deferred load is deliberately uncancellable, so the guard lives here.
  const bootstrapKeyRef = useRef<string | null>(null);
  useEffect(() => {
    // Deferred by a microtask, not a timer. A timer had to be cancelled in cleanup, so navigating
    // away within the same tick dropped both requests with nothing to retry them and the page came
    // back empty on the next visit. A microtask cannot be cancelled, so the requests always go out.
    // Guarded per identity because StrictMode double-invokes this effect on mount and an
    // uncancellable microtask would otherwise bootstrap the page twice.
    // Quotas: the workspace shell owns this page's /api/provider-quotas read, including the
    // forced ?refresh=1 fan-out — do not double-fetch on mount. The header QuotaSummaryBar
    // keeps its own separate, passive 60s read of the same endpoint.
    if (bootstrapKeyRef.current === draftTargetKey) return;
    bootstrapKeyRef.current = draftTargetKey;
    void Promise.resolve().then(() => {
      void fetchConfig();
      void fetchOauth();
    });
  }, [apiBase, draftTargetKey, fetchConfig, fetchOauth]);
}

/** Routes the Kiro device-login completion event to the page's native-login settle handler. */
export function useKiroDeviceFinalSettlement(
  apiBase: string,
  onNativeLoginSettled: (provider: string, outcome: "added" | "ended" | "failed") => Promise<unknown>,
) {
  const nativeSettledRef = useRef(onNativeLoginSettled);
  useEffect(() => { nativeSettledRef.current = onNativeLoginSettled; }, [onNativeLoginSettled]);
  useEffect(() => subscribeKiroDeviceFinal(apiBase, outcome => {
    void nativeSettledRef.current("kiro", outcome).catch(() => {
      // The handler owns the outcome notice and catches expected roster errors;
      // an unexpected callback failure must not become an unhandled rejection.
    });
  }), [apiBase]);
}
