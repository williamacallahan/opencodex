import { useEffect, useState } from "react";
import { readTabFromHash, type LogsTab } from "./logs-tab-keydown";

/** Consecutive failed polls before a stale table is called out. */
const STALE_POLL_FAILURE_LIMIT = 3;

/**
 * A single failed tick on a two-second poll is noise, but an outage that never recovers must not
 * leave the user reading stale rows as if they were current. Count consecutive failures and speak
 * up once it is clearly not transient.
 */
export function useLogsPollFailing({ settledFailure, settledSuccess, error, autoRefresh }: {
  settledFailure: boolean;
  settledSuccess: boolean;
  error: unknown;
  autoRefresh: boolean;
}): boolean {
  const [failureStreak, setFailureStreak] = useState<{ error: unknown; count: number }>(
    { error: null, count: 0 },
  );
  // Derived from the settlement itself, so there is no second copy of this state to keep
  // in sync and no frame painted with a stale banner. `streak` counts CONSECUTIVE failed
  // settlements: it is stored keyed by the error identity that produced it, so repeated
  // renders of the same failure do not inflate the count and a success clears it.
  if (settledSuccess && failureStreak.count !== 0) {
    setFailureStreak({ error: null, count: 0 });
  } else if (settledFailure && failureStreak.error !== error) {
    setFailureStreak(previous => ({ error, count: previous.count + 1 }));
  }
  // Auto-refresh off: one settled failure is enough — there is no next poll to recover quietly.
  return failureStreak.count >= STALE_POLL_FAILURE_LIMIT || (!autoRefresh && settledFailure);
}

/**
 * The proxy's own zone, so timestamps read the same as the server's logs rather than being
 * silently shifted into the viewer's zone (#725). Fetched once: it cannot change while the
 * page is open, so it must not join the 2s log poll. Undefined until it arrives, which
 * formats browser-local exactly as before.
 */
export function useServerTimeZone(apiBase: string): string | undefined {
  const [serverTimeZone, setServerTimeZone] = useState<string | undefined>();
  useEffect(() => {
    const controller = new AbortController();
    // Abort already rejects the in-flight fetch, but the flag keeps the guarantee
    // local: the setter is visibly gated without having to reason about whether
    // the abort propagates through the body read.
    let cancelled = false;
    fetch(`${apiBase}/api/settings`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() as Promise<{ timeZone?: unknown }> : null))
      .then(body => {
        if (cancelled || !body) return;
        if (typeof body.timeZone === "string" && body.timeZone.trim()) {
          setServerTimeZone(body.timeZone.trim());
        }
      })
      .catch(() => {
        // Offline or an older proxy without the field: keep browser-local formatting.
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [apiBase]);
  return serverTimeZone;
}

/**
 * The hash is the source of truth for the active tab (#logs vs #logs/debug), so
 * refresh/bookmark/back-forward keep the tab choice. Debug mounts lazily on first visit, then
 * stays mounted so switch toggles and Logs↔Debug hops do not remount (avoids settings/log
 * refetch storms).
 */
export function useLogsTabState(): { tab: LogsTab; debugMounted: boolean } {
  const [tab, setTab] = useState<LogsTab>(readTabFromHash);
  const [debugMounted, setDebugMounted] = useState(() => readTabFromHash() === "debug");

  useEffect(() => {
    const onHash = () => setTab(readTabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  if (tab === "debug" && !debugMounted) setDebugMounted(true);

  return { tab, debugMounted };
}
