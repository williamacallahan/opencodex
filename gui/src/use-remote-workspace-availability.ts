import { useEffect, useState } from "react";

/** Whether the hub offers Remote Workspace, re-read on every page change while the shared session is usable. */
export function useRemoteWorkspaceAvailability(page: string, sharedSessionReady: boolean, sharedBase: string): boolean {
  const [remoteWorkspaceAvailableState, setRemoteWorkspaceAvailable] = useState(false);
  useEffect(() => {
    if (!sharedSessionReady) return;
    const controller = new AbortController();
    void fetch(`${sharedBase}/api/remote-workspace`, { signal: controller.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() as Promise<{ available?: unknown }> : Promise.reject(new Error("unavailable")))
      .then(value => { if (!controller.signal.aborted) setRemoteWorkspaceAvailable(value.available === true); })
      .catch(() => { if (!controller.signal.aborted) setRemoteWorkspaceAvailable(false); });
    return () => controller.abort();
  }, [page, sharedSessionReady, sharedBase]);
  const remoteWorkspaceAvailable = sharedSessionReady && remoteWorkspaceAvailableState;
  return remoteWorkspaceAvailable;
}
