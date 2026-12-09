import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { readJsonOrThrow } from "../fetch-json";
import { useT } from "../i18n/shared";

export type CachedSubagents = {
  available: string[]; chosen: string[]; fallback?: string[]; pollMs?: number; fallbackAvailable?: string[];
};

export type FallbackFields = Pick<CachedSubagents, "fallback" | "pollMs" | "fallbackAvailable">;

/** The page-level status line every save and load on the Sub-agents page reports through. */
export type SubagentStatusReporter = {
  setOk: Dispatch<SetStateAction<boolean>>;
  setStatus: Dispatch<SetStateAction<string>>;
};

type FallbackState = {
  models: string[];
  pollMs: number;
  available: string[] | undefined;
  loaded: boolean;
  error: string;
};

type FallbackAction =
  | { type: "loaded"; models: string[]; pollMs: number; available: string[] }
  | { type: "loadFailed"; error: string }
  | { type: "editModels"; models: string[] }
  | { type: "editPollMs"; pollMs: number }
  | { type: "saved"; models: string[]; pollMs: number };

function fallbackReducer(state: FallbackState, action: FallbackAction): FallbackState {
  switch (action.type) {
    case "loaded":
      return { models: action.models, pollMs: action.pollMs, available: action.available, loaded: true, error: "" };
    case "loadFailed":
      return { ...state, loaded: false, error: action.error };
    case "editModels":
      return { ...state, models: action.models };
    case "editPollMs":
      return { ...state, pollMs: action.pollMs };
    case "saved":
      return { ...state, models: action.models, pollMs: action.pollMs };
  }
}

/**
 * Fallback-model list and poll interval (`/api/subagent-model-fallback`) for the Sub-agents page.
 * The revision counter and in-flight flag drop a stale read that settles after a local edit or save.
 */
export function useSubagentFallback({ apiBase, cached, onRead, onSaved, currentApiBase, report }: {
  apiBase: string;
  cached: CachedSubagents | null;
  /** Merges a fresh read into the page's committed roster snapshot and session cache. */
  onRead: (next: FallbackFields) => void;
  /** Commits a saved fallback together with the roster list it was saved beside. */
  onSaved: (next: FallbackFields, available: string[]) => void;
  currentApiBase: RefObject<string>;
  report: SubagentStatusReporter;
}) {
  const t = useT();
  const { setOk, setStatus } = report;
  const [state, dispatch] = useReducer(fallbackReducer, cached, (seed): FallbackState => ({
    models: seed?.fallback ?? [],
    pollMs: seed?.pollMs ?? 60000,
    available: seed?.fallbackAvailable,
    loaded: Array.isArray(seed?.fallback) && Number.isInteger(seed?.pollMs),
    error: "",
  }));
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const loadController = useRef<AbortController | null>(null);
  const snapshot = useRef<FallbackFields>({
    fallback: cached?.fallback, pollMs: cached?.pollMs, fallbackAvailable: cached?.fallbackAvailable,
  });
  const revision = useRef(0);
  const saveInFlight = useRef(false);

  const load = useCallback(async () => {
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    const { signal } = controller;
    const readRevision = revision.current;
    try {
      const res = await fetch(`${apiBase}/api/subagent-model-fallback`, { signal });
      const data = await readJsonOrThrow<{ models?: unknown; pollMs?: unknown; available?: unknown }>(res);
      if (!data || !Array.isArray(data.models) || !data.models.every(model => typeof model === "string" && model.trim())
        || typeof data.pollMs !== "number" || !Number.isInteger(data.pollMs) || data.pollMs < 5000 || data.pollMs > 600000
        || !Array.isArray(data.available) || !data.available.every(model => typeof model === "string" && model.trim())) {
        throw new Error(t("sub.loadFail"));
      }
      if (signal.aborted || readRevision !== revision.current || saveInFlight.current) return;
      const next = { fallback: data.models, pollMs: data.pollMs, fallbackAvailable: data.available };
      snapshot.current = next;
      dispatch({ type: "loaded", models: next.fallback, pollMs: next.pollMs, available: next.fallbackAvailable });
      onRead(next);
    } catch (error) {
      if (signal.aborted || readRevision !== revision.current || saveInFlight.current) return;
      dispatch({
        type: "loadFailed",
        error: error instanceof Error && !(error instanceof SyntaxError) ? error.message : t("sub.loadFail"),
      });
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [apiBase, onRead, t]);

  useEffect(() => {
    void (async () => { await load(); })();
    return () => { loadController.current?.abort(); };
  }, [load]);

  const retry = () => { setLoading(true); void load(); };

  const changeModels = (models: string[]) => {
    revision.current += 1;
    dispatch({ type: "editModels", models });
  };

  const changePollMs = (pollMs: number) => {
    revision.current += 1;
    dispatch({ type: "editPollMs", pollMs });
  };

  const save = async (available: string[]) => {
    if (!state.loaded || saveInFlight.current || !Number.isInteger(state.pollMs) || state.pollMs < 5000 || state.pollMs > 600000) return;
    saveInFlight.current = true;
    revision.current += 1;
    const requestApiBase = apiBase;
    setBusy(true);
    setStatus("");
    try {
      const r = await fetch(`${apiBase}/api/subagent-model-fallback`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: state.models, pollMs: state.pollMs }),
      });
      const d = await readJsonOrThrow<{ models?: string[]; pollMs?: number }>(r, t("sub.fallbackSaveFailed"));
      if (currentApiBase.current !== requestApiBase) return;
      if (!d || !Array.isArray(d.models) || typeof d.pollMs !== "number") throw new Error(t("sub.fallbackSaveFailed"));
      revision.current += 1;
      dispatch({ type: "saved", models: d.models, pollMs: d.pollMs });
      snapshot.current = { ...snapshot.current, fallback: d.models, pollMs: d.pollMs };
      onSaved(snapshot.current, available);
      setOk(true);
      setStatus(t("sub.fallbackSaved"));
    } catch (error) {
      setOk(false);
      setStatus(error instanceof Error && error.message ? error.message : t("sub.networkError"));
    } finally {
      saveInFlight.current = false;
      setBusy(false);
    }
  };

  return {
    models: state.models,
    pollMs: state.pollMs,
    available: state.available,
    loaded: state.loaded,
    error: state.error,
    busy,
    loading,
    snapshot,
    retry,
    changeModels,
    changePollMs,
    save,
  };
}
