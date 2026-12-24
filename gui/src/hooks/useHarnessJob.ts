/**
 * One kind of runner job (`/api/harness-jobs`): the button's state, starting it, and waiting for it.
 *
 * Nothing is read on a timer unless a job is queued or running. The poll is a chain of single
 * requests, so a slow hub is never asked twice at once. It ends with the job or the component, and it
 * waits while the page is hidden.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { readJsonOrThrow } from "../fetch-json";

export type HarnessJobKind = "recalculate-prices" | "check-resets";
export interface HarnessJob {
  id: string;
  kind: HarnessJobKind;
  state: "queued" | "running" | "done" | "failed" | "expired";
  createdAt: number;
  error?: string;
}
export interface HarnessRunner { online: boolean; lastSeenAt: number | null }
export interface HarnessReset { status: "available" | "none" | "sign_in_needed" | "unknown"; checkedAt: number }
export type HarnessPhase = "idle" | "working" | "offline" | "failed";

interface Feed {
  runners?: Partial<Record<HarnessJobKind, HarnessRunner>>;
  jobs?: Partial<Record<HarnessJobKind, HarnessJob>>;
  resets?: Record<string, HarnessReset>;
}
interface View {
  apiBase: string;
  job: HarnessJob | null;
  runner: HarnessRunner | null;
  resets: Record<string, HarnessReset>;
  starting: boolean;
  requestFailed: boolean;
}

const POLL_MS = 3_000;
/** A hub that stopped answering must not be asked forever. */
const MAX_POLL_FAILURES = 5;

const isOpen = (job: HarnessJob | null | undefined): boolean => job?.state === "queued" || job?.state === "running";
const emptyView = (apiBase: string): View => ({ apiBase, job: null, runner: null, resets: {}, starting: false, requestFailed: false });

async function readFeed(apiBase: string, signal: AbortSignal): Promise<Feed> {
  return await readJsonOrThrow<Feed>(await fetch(`${apiBase}/api/harness-jobs`, { signal })) ?? {};
}

const fromFeed = (feed: Feed, kind: HarnessJobKind, view: View): Partial<View> => ({
  job: feed.jobs?.[kind] ?? null,
  runner: feed.runners?.[kind] ?? view.runner,
  resets: feed.resets ?? view.resets,
});

export function useHarnessJob({ apiBase, kind, readOnOpen = false, onEnded }: {
  apiBase: string;
  kind: HarnessJobKind;
  /** Read the feed once when the surface opens (and `apiBase` changes). */
  readOnOpen?: boolean;
  /** A job this surface was waiting for is over, whatever the outcome. */
  onEnded: (job: HarnessJob | null) => void;
}) {
  const [stored, setStored] = useState(() => emptyView(apiBase));
  const view = stored.apiBase === apiBase ? stored : emptyView(apiBase);
  const apiBaseRef = useRef(apiBase);
  const endedRef = useRef(onEnded);
  const mountedRef = useRef(true);
  const startsRef = useRef(0);
  useLayoutEffect(() => { apiBaseRef.current = apiBase; endedRef.current = onEnded; });
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const patch = useCallback((update: (from: View) => Partial<View>) => {
    setStored(previous => {
      // An answer for a hub this surface has left must not paint the one it shows now.
      if (apiBase !== apiBaseRef.current) return previous;
      const from = previous.apiBase === apiBase ? previous : emptyView(apiBase);
      return { ...from, ...update(from) };
    });
  }, [apiBase]);

  useEffect(() => {
    if (!readOnOpen) return;
    const controller = new AbortController();
    const starts = startsRef.current;
    readFeed(apiBase, controller.signal)
      .then(feed => {
        // A job started while this read was in flight is newer than what it says.
        if (!controller.signal.aborted && starts === startsRef.current) patch(from => fromFeed(feed, kind, from));
      })
      .catch(() => {
        // Nothing to show yet; the button still works and reports its own failure.
      });
    return () => controller.abort();
  }, [apiBase, kind, patch, readOnOpen]);

  const open = isOpen(view.job);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let failures = 0;
    /** The next read is due but the page is hidden. */
    let parked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      timer = undefined;
      if (document.visibilityState === "hidden") { parked = true; return; }
      try {
        const feed = await readFeed(apiBase, controller.signal);
        if (controller.signal.aborted) return;
        failures = 0;
        patch(from => fromFeed(feed, kind, from));
        const job = feed.jobs?.[kind] ?? null;
        if (!isOpen(job)) { endedRef.current(job); return; }
      } catch {
        if (controller.signal.aborted) return;
        if (++failures >= MAX_POLL_FAILURES) { patch(() => ({ job: null, requestFailed: true })); return; }
      }
      timer = setTimeout(() => { void poll(); }, POLL_MS);
    };
    timer = setTimeout(() => { void poll(); }, POLL_MS);
    const onVisible = () => {
      if (!parked || document.visibilityState === "hidden") return;
      parked = false;
      void poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [apiBase, kind, open, patch]);

  const start = useCallback(async () => {
    startsRef.current += 1;
    patch(() => ({ starting: true, requestFailed: false }));
    try {
      const body = await readJsonOrThrow<{ job?: HarnessJob }>(await fetch(`${apiBase}/api/harness-jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind }),
      }));
      const job = body?.job;
      if (!job) throw new Error("No job in the answer");
      if (!mountedRef.current || apiBase !== apiBaseRef.current) return;
      patch(() => ({ starting: false, job }));
      // A recalculation finished minutes ago is handed back instead of starting another.
      if (!isOpen(job)) endedRef.current(job);
    } catch {
      if (mountedRef.current) patch(() => ({ starting: false, requestFailed: true }));
    }
  }, [apiBase, kind, patch]);

  /** Take the job and runner another response already carried, so no extra read is needed. */
  const accept = useCallback((job: HarnessJob | null, runner: HarnessRunner | undefined) => {
    patch(from => ({
      job: isOpen(from.job) && job?.id !== from.job?.id ? from.job : job,
      runner: runner ?? from.runner,
    }));
  }, [patch]);

  // A job nobody has picked up yet makes no progress while the runner is away, so it reads as offline.
  const phase: HarnessPhase = view.starting || view.job?.state === "running" ? "working"
    : view.runner?.online === false ? "offline"
    : open ? "working"
    : view.requestFailed || view.job?.state === "failed" || view.job?.state === "expired" ? "failed"
    : "idle";
  return { phase, resets: view.resets, start, accept };
}
