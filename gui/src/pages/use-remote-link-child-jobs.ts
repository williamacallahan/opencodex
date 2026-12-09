import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteLinkStatusWire } from "../remote-link-api";
import { getChildJob, jobHoldsLink, type ChildJobView } from "../remote-link-child-ops-api";

/** Child jobs this page tracks, and the set of link ids they currently hold. */
export function useRemoteLinkChildJobs(apiBase: string, status: RemoteLinkStatusWire | null, refreshStatus: () => Promise<void>) {
  const [childJobs, setChildJobs] = useState<ChildJobView[]>([]);
  const childJobIds = useRef(new Set<string>());
  const statusRows = status?.links ?? [];
  // A job accepted by this page disables its links' actions and Disconnect at once. The status row's
  // activeJob only appears on the next poll, so the tracked childJobs are the earlier signal.
  const heldLinks = new Set<string>();
  for (const row of statusRows) if (jobHoldsLink(childJobs, row.id)) heldLinks.add(row.id);
  // A job the page did not start itself: running before a reload, in another tab, or started by the scheduler.
  const trackJob = useCallback((job: ChildJobView) => {
    if (childJobIds.current.has(job.jobId)) return;
    childJobIds.current.add(job.jobId);
    setChildJobs(current => [...current, job]);
  }, []);
  const finishJob = useCallback((jobId: string) => {
    setChildJobs(current => current.filter(job => job.jobId !== jobId));
    void refreshStatus();
  }, [refreshStatus]);
  // Each polled snapshot replaces the page's copy, so a row is released when its own item ends, not when the
  // whole bulk job does.
  const updateJob = useCallback((job: ChildJobView) => {
    setChildJobs(current => current.map(item => item.jobId === job.jobId ? job : item));
  }, []);
  useEffect(() => {
    for (const row of status?.links ?? []) {
      const active = row.child?.activeJob;
      if (!active || childJobIds.current.has(active.jobId)) continue;
      childJobIds.current.add(active.jobId);
      getChildJob(apiBase, active.jobId)
        .then(job => setChildJobs(current => current.some(item => item.jobId === job.jobId) ? current : [...current, job]))
        .catch(() => { childJobIds.current.delete(active.jobId); });   // gone since the read; the next status poll retries
    }
  }, [apiBase, status]);
  return { childJobs, heldLinks, trackJob, finishJob, updateJob };
}
