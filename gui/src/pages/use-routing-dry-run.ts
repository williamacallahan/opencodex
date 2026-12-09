import { useCallback, useReducer, useRef } from "react";
import { routingProfileResponseError, type RoutingProfileDto } from "../routing-profile-editor-data";
import type { useT } from "../i18n/shared";
import type { DryRunResult } from "./routing-profile-data";

export type DryRunFlag = "tools" | "image" | "structured";

interface DryRunState {
  context: string;
  tools: boolean;
  image: boolean;
  structured: boolean;
  result: DryRunResult | null;
  error: string;
  running: boolean;
}

type DryRunAction =
  | { type: "context-set"; context: string }
  | { type: "flag-set"; flag: DryRunFlag; value: boolean }
  | { type: "cleared" }
  | { type: "started" }
  | { type: "succeeded"; result: DryRunResult }
  | { type: "failed"; error: string }
  | { type: "settled" };

const INITIAL_DRY_RUN: DryRunState = {
  context: "",
  tools: false,
  image: false,
  structured: false,
  result: null,
  error: "",
  running: false,
};

function dryRunReducer(state: DryRunState, action: DryRunAction): DryRunState {
  switch (action.type) {
    case "context-set":
      return { ...state, context: action.context };
    case "flag-set":
      return { ...state, [action.flag]: action.value };
    case "cleared":
      return { ...state, result: null, error: "", running: false };
    case "started":
      return { ...state, running: true, result: null, error: "" };
    case "succeeded":
      return { ...state, result: action.result };
    case "failed":
      return { ...state, error: action.error };
    case "settled":
      return { ...state, running: false };
  }
}

/** Dry-run inputs and result for the selected routing profile; every edit drops the stale result. */
export function useRoutingDryRun(apiBase: string, selected: RoutingProfileDto | null, t: ReturnType<typeof useT>) {
  const [state, dispatch] = useReducer(dryRunReducer, INITIAL_DRY_RUN);
  const generationRef = useRef(0);

  const clearDryRun = useCallback(() => {
    generationRef.current += 1;
    dispatch({ type: "cleared" });
  }, []);

  const setContext = (context: string) => {
    dispatch({ type: "context-set", context });
    clearDryRun();
  };

  const setFlag = (flag: DryRunFlag, value: boolean) => {
    dispatch({ type: "flag-set", flag, value });
    clearDryRun();
  };

  const runDryRun = async () => {
    if (!selected) return;
    const generation = ++generationRef.current;
    dispatch({ type: "started" });
    try {
      const evidence: Record<string, number | boolean> = {};
      const contextTokens = state.context.trim() ? Number(state.context.trim()) : NaN;
      if (Number.isFinite(contextTokens) && contextTokens > 0) {
        evidence.contextWindow = contextTokens;
      }
      if (state.tools) evidence.toolsRequired = true;
      if (state.image) evidence.imageInputRequired = true;
      if (state.structured) evidence.structuredOutputRequired = true;
      const response = await fetch(`${apiBase}/api/routing-profiles/dry-run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          profile: selected.id,
          evidence,
        }),
      });
      if (generation !== generationRef.current) return;
      if (!response.ok) {
        const body = await response.json().catch(() => null) as unknown;
        if (generation !== generationRef.current) return;
        dispatch({ type: "failed", error: routingProfileResponseError(body) ?? t("routing.dryRunError", { status: response.status }) });
        return;
      }
      const result = await response.json() as DryRunResult;
      if (generation !== generationRef.current) return;
      dispatch({ type: "succeeded", result });
    } catch (error) {
      if (generation !== generationRef.current) return;
      dispatch({ type: "failed", error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (generation === generationRef.current) {
        dispatch({ type: "settled" });
      }
    }
  };

  return { state, clearDryRun, setContext, setFlag, runDryRun };
}
