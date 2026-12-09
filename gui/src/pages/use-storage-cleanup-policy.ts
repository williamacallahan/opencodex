import { useCallback, useEffect, useReducer, useRef } from "react";
import type { Locale, TFn } from "../i18n/shared";
import { formatBytes } from "../format-bytes";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import {
  draftsFromPolicyResponse,
  GB,
  initialPolicyPanelState,
  policyFieldsFromResponse,
  policyPanelReducer,
  type CachedCleanupPolicy,
  type CleanupPolicy,
  type PolicyDraftField,
  type PolicyTargetMode,
} from "./storage-cleanup-policy";

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => window.setTimeout(resolve, ms));
}

export function useStorageCleanupPolicy({ apiBase, locale, t, onDone }: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  onDone: () => void;
}) {
  const cacheKey = `ocx.storage.cleanup-policy.v1:${apiBase}`;
  const cached = readSessionListCache<CachedCleanupPolicy>(cacheKey);
  const hasCacheRef = useRef(Boolean(cached));
  const [state, dispatch] = useReducer(policyPanelReducer, cached, initialPolicyPanelState);
  /** Cancels in-flight Run-now polling when the panel unmounts. */
  const runAbortRef = useRef<AbortController | null>(null);
  /** User has local draft edits; background GET must not clobber them. */
  const dirtyRef = useRef(false);
  /** True while a draft control is focused. */
  const editingRef = useRef(false);
  const loadGenerationRef = useRef(0);

  const applyPolicy = useCallback((json: CleanupPolicy) => {
    const next = draftsFromPolicyResponse(json);
    dispatch({ type: "applied", drafts: next });
    hasCacheRef.current = true;
    writeSessionListCache(cacheKey, next);
    dirtyRef.current = false;
  }, [cacheKey]);

  const editDraft = useCallback((field: PolicyDraftField, value: string) => {
    dirtyRef.current = true;
    dispatch({ type: "draft-edited", field, value });
  }, []);

  const chooseTarget = useCallback((mode: PolicyTargetMode) => {
    dirtyRef.current = true;
    dispatch({ type: "target-chosen", mode });
  }, []);

  const setEditing = useCallback((editing: boolean) => {
    editingRef.current = editing;
  }, []);

  const loadPolicy = useCallback(async (signal?: AbortSignal) => {
    const generation = ++loadGenerationRef.current;
    // Soft refresh: keep last-good policy painted while revalidating.
    dispatch({ type: "load-started", showLoading: !hasCacheRef.current });
    try {
      const res = await fetch(`${apiBase}/api/storage/cleanup-policy`, { signal });
      if (!res.ok) throw new Error("load_failed");
      const json = await res.json() as CleanupPolicy;
      if (signal?.aborted || generation !== loadGenerationRef.current) return;
      // Do not overwrite in-progress drafts with a stale/background GET.
      if (dirtyRef.current || editingRef.current) return;
      applyPolicy(json);
    } catch {
      if (signal?.aborted || generation !== loadGenerationRef.current) return;
      if (!hasCacheRef.current) {
        dispatch({ type: "load-failed", message: t("storage.policy.loadFailed") });
      }
    } finally {
      if (!signal?.aborted && generation === loadGenerationRef.current) dispatch({ type: "load-settled" });
    }
  }, [apiBase, applyPolicy, t]);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      void loadPolicy(controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timeout);
      loadGenerationRef.current += 1;
      controller.abort();
    };
  }, [loadPolicy]);

  useEffect(() => {
    return () => {
      runAbortRef.current?.abort();
      runAbortRef.current = null;
    };
  }, []);

  const buildBody = (): CleanupPolicy | null => {
    if (!state.policy) return null;
    const thresholdRaw = state.thresholdGb.trim();
    if (thresholdRaw === "") return null;
    const threshold = Number(thresholdRaw);
    if (!Number.isFinite(threshold) || threshold < 0) return null;

    let target: CleanupPolicy["target"];
    if (state.targetMode === "reduce") {
      const raw = state.reduceGb.trim();
      if (raw === "") return null;
      const reduce = Number(raw);
      if (!Number.isFinite(reduce) || reduce < 0) return null;
      target = { reduceToBytes: Math.floor(reduce * GB) };
    } else {
      const pct = Number(state.percent);
      if (!Number.isFinite(pct) || pct < 1 || pct > 100) return null;
      target = { removeOldestPercent: Math.min(100, Math.max(1, Math.floor(pct))) };
    }

    return {
      enabled: state.policy.enabled,
      trigger: { archivedBytesOver: Math.floor(threshold * GB) },
      target,
      schedule: state.policy.schedule,
      mode: state.policy.mode,
    };
  };

  const savePolicy = async (patch?: Partial<CleanupPolicy>) => {
    const base = buildBody();
    if (!base) {
      dispatch({ type: "error", message: t("storage.policy.invalid") });
      return;
    }
    const body = { ...base, ...patch };
    dispatch({ type: "request-started", request: "saving" });
    try {
      const res = await fetch(`${apiBase}/api/storage/cleanup-policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        dispatch({ type: "error", message: t("storage.policy.saveFailed") });
        return;
      }
      const json = await res.json() as { ok?: boolean; policy?: CleanupPolicy; error?: string };
      if (!json.policy) {
        dispatch({ type: "error", message: t("storage.policy.saveFailed") });
        return;
      }
      applyPolicy(json.policy);
      dispatch({ type: "status", message: t("storage.policy.saved") });
    } catch {
      dispatch({ type: "error", message: t("storage.policy.saveFailed") });
    } finally {
      dispatch({ type: "request-settled", request: "saving" });
    }
  };

  const runNow = async () => {
    runAbortRef.current?.abort();
    const controller = new AbortController();
    runAbortRef.current = controller;
    const { signal } = controller;

    dispatch({ type: "request-started", request: "running" });
    try {
      const base = buildBody();
      if (!base) {
        dispatch({ type: "error", message: t("storage.policy.invalid") });
        return;
      }
      // Persist current drafts only — never flip enabled:true; Run now must not opt
      // the user into recurring cleanup. A disabled policy still starts the job and
      // reports skippedDisabled (user must enable first for an actual cleanup).
      const saveRes = await fetch(`${apiBase}/api/storage/cleanup-policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(base),
        signal,
      });
      if (signal.aborted) return;
      if (!saveRes.ok) {
        dispatch({ type: "error", message: t("storage.policy.saveFailed") });
        return;
      }
      const saved = await saveRes.json() as { policy?: CleanupPolicy; error?: string };
      if (signal.aborted) return;
      if (!saved.policy) {
        dispatch({ type: "error", message: t("storage.policy.saveFailed") });
        return;
      }
      applyPolicy(saved.policy);

      const res = await fetch(`${apiBase}/api/storage/cleanup-policy/run`, {
        method: "POST",
        signal,
      });
      if (signal.aborted) return;
      if (res.status === 409) {
        const conflict = await res.json().catch(() => ({})) as {
          error?: string;
          policy?: CleanupPolicy;
        };
        if (signal.aborted) return;
        if (conflict.policy) applyPolicy(conflict.policy);
        dispatch({ type: "error", message: t("storage.policy.alreadyRunning") });
        return;
      }
      if (!res.ok) {
        const failed = await res.json().catch(() => ({})) as {
          error?: string;
          policy?: CleanupPolicy;
        };
        if (signal.aborted) return;
        if (failed.policy) applyPolicy(failed.policy);
        if (failed.error === "already_running") {
          dispatch({ type: "error", message: t("storage.policy.alreadyRunning") });
          return;
        }
        dispatch({ type: "error", message: t("storage.policy.runFailed") });
        return;
      }
      const startJson = await res.json() as {
        ok?: boolean;
        started?: boolean;
        error?: string;
        job?: CleanupPolicy["job"];
        policy?: CleanupPolicy;
      };
      if (signal.aborted) return;
      if (startJson.policy) applyPolicy(startJson.policy);
      if (startJson.error === "already_running") {
        dispatch({ type: "error", message: t("storage.policy.alreadyRunning") });
        return;
      }
      if (!startJson.started || !startJson.job?.startedAt) {
        dispatch({ type: "error", message: t("storage.policy.runFailed") });
        return;
      }

      const startedAt = startJson.job.startedAt;
      const deadline = Date.now() + 120_000;
      let outcome: NonNullable<CleanupPolicy["job"]>["lastOutcome"] | undefined;
      let finalPolicy: CleanupPolicy | undefined;

      while (Date.now() < deadline) {
        if (signal.aborted) return;
        await sleep(250);
        if (signal.aborted) return;
        const pollRes = await fetch(`${apiBase}/api/storage/cleanup-policy`, { signal });
        if (signal.aborted) return;
        if (!pollRes.ok) continue;
        const body = await pollRes.json() as CleanupPolicy;
        if (signal.aborted) return;
        finalPolicy = policyFieldsFromResponse(body);
        applyPolicy(body);
        const job = body.job;
        if (!job) continue;
        if (job.status === "running") continue;
        if (job.startedAt === startedAt && job.lastOutcome) {
          outcome = job.lastOutcome;
          break;
        }
        if (job.finishedAt && job.finishedAt >= startedAt && job.lastOutcome) {
          outcome = job.lastOutcome;
          break;
        }
      }

      if (signal.aborted) return;
      if (finalPolicy) applyPolicy(finalPolicy);
      if (!outcome) {
        dispatch({ type: "error", message: t("storage.policy.runFailed") });
        return;
      }

      if (outcome.skipped === "disabled") {
        dispatch({ type: "status", message: t("storage.policy.skippedDisabled") });
      } else if (outcome.ok && outcome.metadataPersistenceError) {
        dispatch({ type: "error", message: t("storage.policy.metadataSaveWarning") });
        if (outcome.removed !== undefined) onDone();
      } else if (outcome.skipped === "under_threshold") {
        dispatch({ type: "status", message: t("storage.policy.skippedUnder") });
      } else if (outcome.skipped === "nothing_selected") {
        dispatch({ type: "status", message: t("storage.policy.skippedEmpty") });
      } else if (outcome.deferred === "codex_busy" || outcome.error === "codex_busy") {
        dispatch({ type: "error", message: t("storage.cleanup.err.codex_busy") });
      } else if (!outcome.ok) {
        dispatch({ type: "error", message: t("storage.policy.runFailed") });
      } else {
        dispatch({
          type: "status",
          message: outcome.mode === "permanent"
            ? t("storage.policy.donePermanent", {
              count: String(outcome.removed ?? 0),
              size: formatBytes(outcome.freedBytes ?? 0, locale),
            })
            : t("storage.policy.doneQuarantine", {
              count: String(outcome.removed ?? 0),
              size: formatBytes(outcome.freedBytes ?? 0, locale),
            }),
        });
        onDone();
      }
    } catch (err) {
      if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      dispatch({ type: "error", message: t("storage.policy.runFailed") });
    } finally {
      if (runAbortRef.current === controller) runAbortRef.current = null;
      if (!signal.aborted) dispatch({ type: "request-settled", request: "running" });
    }
  };


  return { state, editDraft, chooseTarget, setEditing, savePolicy, runNow };
}
