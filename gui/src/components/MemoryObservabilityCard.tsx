import { useEffect, useState } from "react";
import { IconActivity } from "../icons";
import { useI18n } from "../i18n/shared";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { confirmAction } from "../action-dialogs";
import { startVisibilityPoll } from "../visibility-poll";
import {
  observedGrowthPerHour,
  observedMemory,
  observedMetric,
  plainNumberFormat,
  formatBytes,
  type RestartPhase,
  type SystemMemory,
} from "./memory-observability-format";
import { MemoryDetails, MemoryPressure, Stat } from "./memory-observability-panels";

/**
 * Memory observability card. Polls GET /api/system/memory (#314 WP3) every 5s
 * and renders scalar diagnostics. Also hosts the confirm-gated Drain & restart
 * action (#563): longer 60s drain, then respawn via ensure/service — not the
 * short /api/stop teardown path.
 */

const DRAIN_TIMEOUT_S = 60;
const RECONNECT_POLL_MS = 1500;
const RECONNECT_GIVE_UP_MS = 120_000;

export default function MemoryObservabilityCard({ apiBase }: { apiBase: string }) {
  const { locale, t } = useI18n();
  const [data, setData] = useState<SystemMemory | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [restartPhase, setRestartPhase] = useState<RestartPhase>("idle");
  const [restartError, setRestartError] = useState<string | null>(null);
  const [noSupervisor, setNoSupervisor] = useState(false);
  const [supportsRestart, setSupportsRestart] = useState(false);
  const [restartFromPid, setRestartFromPid] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/api/startup-health`);
        if (!res.ok || cancelled) return;
        const json = await res.json() as { protection?: string };
        if (!cancelled) setNoSupervisor(json.protection === "none");
      } catch {
        /* older proxies / offline — leave warning off */
      }
    })();
    return () => { cancelled = true; };
  }, [apiBase]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let active: BoundedFetch | null = null;
    const fetchMemory = async () => {
      // Serialize polls: a stalled request must not stack up or let an older
      // payload land after a newer one.
      if (inFlight) return;
      inFlight = true;
      // Bound each poll so a hung request cannot pin inFlight forever.
      const bounded = createBoundedFetch(10_000);
      active = bounded;
      try {
        const res = await fetch(`${apiBase}/api/system/memory`, { signal: bounded.signal });
        if (!res.ok) throw new Error("memory unavailable");
        const json = await res.json() as SystemMemory;
        if (cancelled) return;
        setData(json);
        setUnavailable(false);
        setSupportsRestart(typeof json.activeTurnCount === "number");
        if (json.isDraining && restartPhase === "idle") setRestartPhase("draining");
        // Fast recycle can finish between polls with no observed outage — detect pid change.
        if (
          (restartPhase === "draining" || restartPhase === "reconnecting")
          && restartFromPid != null
          && typeof json.pid === "number"
          && json.pid !== restartFromPid
          && !json.isDraining
        ) {
          setRestartPhase("idle");
          setRestartFromPid(null);
          setRestartError(null);
        }
      } catch {
        // Old servers (pre-#314) 404 this route; degrade to a quiet unavailable note.
        // During drain/restart the proxy goes away — switch to reconnect polling.
        if (cancelled) return;
        if (restartPhase === "draining" || restartPhase === "reconnecting") {
          setRestartPhase("reconnecting");
        } else {
          setUnavailable(true);
        }
      } finally {
        bounded.clear();
        if (active === bounded) active = null;
        inFlight = false;
      }
    };
    void fetchMemory();
    // Hidden tabs show no one the paint: no timer, no /api/system/memory traffic.
    // The restart-reconnect loop below is the deliberate exception — it exists to
    // notice the server coming back while nobody watches, is bounded, and only runs
    // while a restart is actually in progress.
    const stop = startVisibilityPoll(() => void fetchMemory(), 5000);
    return () => {
      cancelled = true;
      active?.controller.abort();
      active?.clear();
      stop();
    };
  }, [apiBase, restartPhase, restartFromPid]);

  useEffect(() => {
    if (restartPhase !== "reconnecting") return;
    let cancelled = false;
    let inFlight = false;
    let active: BoundedFetch | null = null;
    const started = Date.now();
    const tick = () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      const bounded = createBoundedFetch(5_000);
      active = bounded;
      // Restart is a shared-plane action, so reconnect through its authenticated management
      // health route. Remote Hub intentionally does not expose /healthz on management ingress.
      void fetch(`${apiBase}/api/system/health`, { cache: "no-store", signal: bounded.signal })
        .then(async (res) => {
          if (cancelled) return;
          if (!res.ok) {
            if (Date.now() - started >= RECONNECT_GIVE_UP_MS) {
              setRestartPhase("error");
              setRestartError(t("dash.mem.restartFailed"));
            }
            return;
          }
          let replaced = restartFromPid == null;
          if (restartFromPid != null) {
            try {
              const health = await res.json() as { pid?: number };
              replaced = typeof health.pid === "number" && health.pid !== restartFromPid;
            } catch {
              replaced = true;
            }
          }
          if (cancelled) return;
          if (replaced) {
            setRestartPhase("idle");
            setRestartFromPid(null);
            setRestartError(null);
            return;
          }
          if (Date.now() - started >= RECONNECT_GIVE_UP_MS) {
            setRestartPhase("error");
            setRestartError(t("dash.mem.restartFailed"));
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (Date.now() - started >= RECONNECT_GIVE_UP_MS) {
            setRestartPhase("error");
            setRestartError(t("dash.mem.restartFailed"));
          }
        })
        .finally(() => {
          bounded.clear();
          if (active === bounded) active = null;
          inFlight = false;
        });
    };
    tick();
    const interval = setInterval(tick, RECONNECT_POLL_MS);
    return () => {
      cancelled = true;
      active?.controller.abort();
      active?.clear();
      clearInterval(interval);
    };
  }, [apiBase, restartPhase, restartFromPid, t]);

  const confirmRestart = async () => {
    const count = data?.activeTurnCount ?? 0;
    const lines = [
      t("dash.mem.restartConfirm", { count, seconds: DRAIN_TIMEOUT_S }),
    ];
    if (noSupervisor) lines.push(t("dash.mem.restartNoSupervisor"));
    // Blank lines still separate the paragraphs; the dialog renders each as its own <p>.
    if (!(await confirmAction({ message: lines.join("\n\n"), tone: "danger" }))) return;
    setRestartError(null);
    setRestartFromPid(typeof data?.pid === "number" ? data.pid : null);
    setRestartPhase("draining");
    try {
      const res = await fetch(`${apiBase}/api/system/restart`, { method: "POST" });
      if (!res.ok) throw new Error("restart_failed");
      // Proxy will drain then exit; memory poll will trip reconnecting or pid change.
    } catch {
      setRestartPhase("error");
      setRestartFromPid(null);
      setRestartError(t("dash.mem.restartFailed"));
    }
  };

  if (unavailable && !data && restartPhase === "idle") {
    return (
      <div className="panel" style={{ marginBottom: 24 }}>
        <div className="font-semibold" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <IconActivity width={16} height={16} aria-hidden="true" />
          {t("dash.mem.title")}
        </div>
        <div className="muted text-control" style={{ marginTop: 8 }}>{t("dash.mem.unavailable")}</div>
      </div>
    );
  }

  const growth = data?.watchdog ? observedGrowthPerHour(data.watchdog.samples) : null;
  const observedBytes = data ? data.observedBytes ?? data.watchdog?.observedBytes ?? observedMemory(data) : null;
  const observedBy = data ? observedMetric(data) : null;
  // Drift only matters relative to the headroom it eats. Flag it when the current
  // climb would reach the warn threshold within an hour (danger) or a shift (warn);
  // a flat or falling process stays neutral no matter how large it already is.
  const growthTone = ((): "warn" | "danger" | undefined => {
    const threshold = data?.watchdog?.warnThresholdBytes;
    if (growth === null || growth <= 0 || observedBytes === null || !threshold) return undefined;
    const headroom = threshold - observedBytes;
    if (headroom <= 0) return "danger";
    const hoursLeft = headroom / growth;
    if (hoursLeft <= 1) return "danger";
    if (hoursLeft <= 8) return "warn";
    return undefined;
  })();
  const activeTurns = data?.activeTurnCount;
  const busy = restartPhase === "draining" || restartPhase === "reconnecting";

  return (
    <div className="panel" style={{ marginBottom: 24 }}>
      {/* Title row carries the in-flight count and the restart action: as its own
          block below the stats it cost ~87px of near-empty panel height. */}
      <div className="mem-head">
        <div className="font-semibold mem-head-title">
          <IconActivity width={16} height={16} aria-hidden="true" />
          {t("dash.mem.title")}
        </div>
        {supportsRestart && (
          <div className="mem-head-actions">
            <span className="mem-inflight">
              <span className="mem-inflight-label">{t("dash.mem.inFlight")}</span>
              <span className="mem-inflight-value mono">
                {typeof activeTurns === "number" ? plainNumberFormat(locale).format(activeTurns) : "—"}
              </span>
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => { void confirmRestart(); }}
            >
              {t("dash.mem.restart")}
            </button>
          </div>
        )}
      </div>

      <MemoryPressure
        observedBytes={observedBytes}
        thresholdBytes={data?.watchdog?.warnThresholdBytes ?? null}
        metric={observedBy}
        locale={locale}
        t={t}
      />

      <div className="stat-row mem-stats">
        <Stat label={t("dash.mem.rss")} value={data ? formatBytes(data.rss, locale) : "—"} />
        {/* heapUsed can exceed heapTotal on Bun (external buffers are counted in
            used but not in the JS-object arena), so a "used / total" label reads
            as a contradiction. Show the live figure and demote the arena size. */}
        <Stat
          label={t("dash.mem.jsHeap")}
          value={data ? formatBytes(data.heapUsed, locale) : "—"}
          sub={data ? t("dash.mem.jsHeapArena", { total: formatBytes(data.heapTotal, locale) }) : undefined}
        />
        <Stat label={t("dash.mem.jscHeap")} value={data?.jscHeap ? formatBytes(data.jscHeap.heapSize, locale) : "—"} />
        <Stat
          label={t("dash.mem.growth")}
          value={growth === null ? "—" : `${growth >= 0 ? "+" : "−"}${formatBytes(Math.abs(growth), locale)}${t("dash.mem.perHour")}`}
          tone={growthTone}
        />
      </div>

      <MemoryDetails data={data} observedBytes={observedBytes} observedBy={observedBy} locale={locale} t={t} />

      {/* Status line only: it stays out of the layout entirely while idle so the
          panel does not reserve a row for a message that is usually absent. */}
      {supportsRestart && (
        <div className="mem-status" aria-live="polite">
          {restartPhase === "draining" && (
            <span className="muted text-control">
              {t("dash.mem.draining", { count: typeof activeTurns === "number" ? activeTurns : 0 })}
            </span>
          )}
          {restartPhase === "reconnecting" && (
            <span className="muted text-control">{t("dash.mem.reconnecting")}</span>
          )}
          {restartPhase === "error" && restartError && (
            <span className="text-control" style={{ color: "var(--danger, #c44)" }}>{restartError}</span>
          )}
          {noSupervisor && restartPhase === "idle" && (
            <span className="muted text-control">{t("dash.mem.restartNoSupervisor")}</span>
          )}
        </div>
      )}
    </div>
  );
}
