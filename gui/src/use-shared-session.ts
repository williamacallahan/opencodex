import { useEffect, useState } from "react";
import { DEVICE_PROOF_CHANGED_EVENT, hasApiSession, SESSION_CHANGED_EVENT, SESSION_UNAVAILABLE_EVENT } from "./api";

/** Whether the shared dashboard session is usable, plus an epoch that bumps when device proof changes. */
export function useSharedSession() {
  const [sharedSessionReady, setSharedSessionReady] = useState(() => hasApiSession("shared"));
  const [sharedSessionEpoch, setSharedSessionEpoch] = useState(0);

  useEffect(() => {
    const unavailable = (event: Event) => {
      if ((event as CustomEvent<{ plane?: string }>).detail?.plane === "shared" && !hasApiSession("shared")) {
        setSharedSessionReady(false);
      }
    };
    // A change only ever reveals a session (Remember/Forget controls). Target discovery clears the
    // session transiently, and dropping readiness there would cancel the requests that recover it.
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ plane?: string }>).detail?.plane === "shared" && hasApiSession("shared")) {
        setSharedSessionReady(true);
      }
    };
    window.addEventListener(SESSION_UNAVAILABLE_EVENT, unavailable);
    window.addEventListener(SESSION_CHANGED_EVENT, changed);
    const proofChanged = (event: Event) => {
      if ((event as CustomEvent<{ plane?: string }>).detail?.plane === "shared") setSharedSessionEpoch(epoch => epoch + 1);
    };
    window.addEventListener(DEVICE_PROOF_CHANGED_EVENT, proofChanged);
    return () => { window.removeEventListener(SESSION_UNAVAILABLE_EVENT, unavailable); window.removeEventListener(SESSION_CHANGED_EVENT, changed); window.removeEventListener(DEVICE_PROOF_CHANGED_EVENT, proofChanged); };
  }, []);

  return { sharedSessionReady, setSharedSessionReady, sharedSessionEpoch, setSharedSessionEpoch };
}
