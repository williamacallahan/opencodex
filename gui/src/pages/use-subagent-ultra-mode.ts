import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { readJsonOrThrow } from "../fetch-json";
import { useT } from "../i18n/shared";
import type { UltraModePatch, UltraModeState } from "./use-subagent-delegation";
import type { SubagentStatusReporter } from "./use-subagent-fallback";

const UNLOADED_ULTRA_MODE: UltraModeState = {
  enabled: false, hintText: null, recommendation: null,
  multiAgentV2Enabled: false, multiAgentMode: "default",
};

/** A base/v2 selection waiting on the approval dialog, tagged with the endpoint it was staged for. */
type PendingSurface = { mode: "default" | "v2"; apiBase: string };

/**
 * Ultra mode (`/api/v2`) state for the Sub-agents page: the multi-agent flag and mode hint, their
 * save path, and the base/v2 approval gate.
 */
export function useSubagentUltraMode(apiBase: string, report: SubagentStatusReporter): {
  ultraMode: UltraModeState;
  ultraModeCurrent: boolean;
  ultraSaving: boolean;
  ultraLoadFailed: boolean;
  /**
   * A base/v2 selection waiting on the approval dialog, tagged with the endpoint it was staged
   * for. Switching endpoints with the dialog open must not apply one proxy's answer to another,
   * and tagging beats clearing it from an effect, which would be a cascading render.
   */
  pendingSurface: PendingSurface | null;
  setPendingSurface: (pending: PendingSurface | null) => void;
  currentApiBase: RefObject<string>;
  saveUltraMode: (patch: UltraModePatch) => Promise<void>;
  retryUltraMode: () => Promise<void>;
} {
  const t = useT();
  const { setOk, setStatus } = report;
  const [ultraState, setUltraState] = useState<{ apiBase: string; mode: UltraModeState } | null>(null);
  const ultraModeCurrent = ultraState?.apiBase === apiBase;
  const ultraMode = ultraModeCurrent ? ultraState.mode : UNLOADED_ULTRA_MODE;
  const [ultraSaving, setUltraSaving] = useState(false);
  const [pendingSurface, setPendingSurface] = useState<PendingSurface | null>(null);
  const [ultraLoadFailed, setUltraLoadFailed] = useState(false);
  const ultraLoadGeneration = useRef(0);
  const currentApiBase = useRef(apiBase);
  useEffect(() => {
    currentApiBase.current = apiBase;
    ultraLoadGeneration.current++;
  }, [apiBase]);

  // Shared loader for /api/v2 state (multi-agent v2 flag + mode hint). Initial-load
  // failures surface sub.ultraModeLoadFail; refresh failures are rethrown so
  // saveUltraMode can report them against the save action.
  const loadUltraMode = useCallback(async (signal?: AbortSignal) => {
    if (currentApiBase.current !== apiBase) return false;
    const generation = ++ultraLoadGeneration.current;
    const res = await fetch(`${apiBase}/api/v2`, { signal });
    const data = await readJsonOrThrow<{
      enabled?: boolean;
      multiAgentMode?: "v1" | "default" | "v2";
      multiAgentModeHintText?: string | null;
      keepNativeChatGptOnV1?: boolean;
      multiAgentModeHintRecommendation?: { text?: unknown; revision?: unknown };
    }>(res, t("sub.ultraModeLoadFail"));
    if (!data) return false;
    if (signal?.aborted || generation !== ultraLoadGeneration.current || currentApiBase.current !== apiBase) return false;
    setUltraLoadFailed(false);
    const rawRecommendation = data.multiAgentModeHintRecommendation;
    const recommendation = rawRecommendation
      && typeof rawRecommendation.text === "string"
      && rawRecommendation.text.trim().length > 0
      && typeof rawRecommendation.revision === "string"
      && rawRecommendation.revision.trim().length > 0
      ? { text: rawRecommendation.text, revision: rawRecommendation.revision }
      : null;
    setUltraState({ apiBase, mode: {
      enabled: data.enabled ?? false,
      loaded: true,
      keepNativeChatGptOnV1: data.keepNativeChatGptOnV1 === true,
      hintText: data.multiAgentModeHintText ?? null,
      recommendation,
      // Ultra mode replaces Codex's effort-derived policy for every model. The
      // `default` surface still preserves upstream V1 pins (for example luna),
      // so only an explicitly forced V2 catalog is an effective surface here.
      multiAgentV2Enabled: data.enabled === true && data.multiAgentMode === "v2",
      multiAgentMode: data.multiAgentMode ?? "default",
    } });
    return true;
  }, [apiBase, t]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      await loadUltraMode(controller.signal);
    })().catch(() => {
      if (!controller.signal.aborted) {
        setOk(false);
        setUltraLoadFailed(true);
        setStatus(t("sub.ultraModeLoadFail"));
      }
    });
    return () => { controller.abort(); };
  }, [loadUltraMode, setOk, setStatus, t]);

  const saveUltraMode = async (patch: UltraModePatch) => {
    if (ultraSaving || !ultraModeCurrent || currentApiBase.current !== apiBase) return;
    const requestApiBase = apiBase;
    setUltraSaving(true);
    setStatus("");
    try {
      const res = await fetch(`${apiBase}/api/v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      await readJsonOrThrow(res, t("sub.ultraModeSaveFail"));
      if (currentApiBase.current !== requestApiBase || !await loadUltraMode()) return;
      setOk(true);
      setStatus(t("sub.ultraModeSaved"));
    } catch (error) {
      if (currentApiBase.current !== requestApiBase) return;
      setOk(false);
      setStatus(error instanceof Error && error.message ? error.message : t("sub.networkError"));
    } finally {
      setUltraSaving(false);
    }
  };

  const retryUltraMode = useCallback(async () => {
    try {
      if (!await loadUltraMode()) return;
      // A successful retry replaces the failed initial load; do not leave the
      // page-level load error visible after the controls have recovered.
      setOk(false);
      setStatus(current => current === t("sub.ultraModeLoadFail") ? "" : current);
    } catch {
      setOk(false);
      setUltraLoadFailed(true);
      setStatus(t("sub.ultraModeLoadFail"));
    }
  }, [loadUltraMode, setOk, setStatus, t]);

  return {
    ultraMode, ultraModeCurrent, ultraSaving, ultraLoadFailed, pendingSurface, setPendingSurface,
    currentApiBase, saveUltraMode, retryUltraMode,
  };
}
