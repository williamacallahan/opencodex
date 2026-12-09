import { useCallback, useRef, useState } from "react";
import { createBoundedFetch } from "../bounded-fetch";
import { readJsonIfOk, readJsonOrThrow } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import { childCountToThreadLimit, CUSTOM_OPTION, threadLimitToChildCount, type V2Status } from "./models-shared";

/** The multi-agent v2 gate: its polled read, single-flight writes, and the thread-limit control. */
export function useModelV2Settings({ apiBase, t, setOk, setStatus, publishFeedback }: {
  apiBase: string;
  t: TFn;
  setOk: (ok: boolean) => void;
  setStatus: (status: string) => void;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  // multi_agent_v2 / ultra gate. null = endpoint unavailable (older proxy build) -> section hidden.
  const [v2, setV2] = useState<V2Status | null>(null);
  const [v2Loading, setV2Loading] = useState(true);
  const [v2Busy, setV2Busy] = useState(false);
  const [v2Note, setV2Note] = useState("");
  const v2BusyRef = useRef(false);
  // Freshness for /api/v2 reads: readSeq makes the latest issued GET the only one
  // allowed to apply; writeSeq bumps on every PUT so a response read in flight
  // across a completed write is discarded instead of reverting the fresher state.
  const v2ReadSeqRef = useRef(0);
  const v2WriteSeqRef = useRef(0);
  const [threadsCustom, setThreadsCustom] = useState("");
  const [showThreadsCustom, setShowThreadsCustom] = useState(false);
  const [v2HelpOpen, setV2HelpOpen] = useState(false);
  /** A base/v2 selection waiting on the approval dialog. Null while nothing is pending. */
  const [pendingSurface, setPendingSurface] = useState<"default" | "v2" | null>(null);

  const loadV2 = useCallback(async () => {
    // Never let a toggle in flight be clobbered by the poll (same single-flight rule as models).
    if (v2BusyRef.current) return;
    const readSeq = ++v2ReadSeqRef.current;
    const writeSeq = v2WriteSeqRef.current;
    // Checked before every apply below: a write landing while this GET was in
    // flight already adopted fresher state, so the stale response is dropped.
    const fresh = () => readSeq === v2ReadSeqRef.current && writeSeq === v2WriteSeqRef.current;
    const bounded = createBoundedFetch(15_000);
    try {
      const r = await fetch(`${apiBase}/api/v2`, { signal: bounded.signal });
      if (!fresh()) return;
      if (!(r.headers.get("content-type") ?? "").includes("application/json")) { setV2(null); return; }
      const data = await readJsonIfOk<V2Status>(r);
      if (!fresh()) return;
      if (!data || typeof data.enabled !== "boolean") { setV2(null); return; }
      setV2({
        enabled: data.enabled,
        agentsMaxThreadsConflict: data.agentsMaxThreadsConflict === true,
        maxConcurrentThreadsPerSession: typeof data.maxConcurrentThreadsPerSession === "number" ? data.maxConcurrentThreadsPerSession : null,
        multiAgentMode: data.multiAgentMode === "v1" || data.multiAgentMode === "v2" ? data.multiAgentMode : "default",
        keepNativeChatGptOnV1: data.keepNativeChatGptOnV1 === true,
      });
    } catch {
      if (fresh()) setV2(null); // old server / network: hide the section instead of guessing
    } finally {
      bounded.clear();
      setV2Loading(false);
    }
  }, [apiBase]);

  /**
   * Both v2 surface writes adopt the response directly instead of calling
   * `loadV2()`. `loadV2` returns early while `v2BusyRef` is still held by the
   * in-flight write, so the refetch was a no-op and the control kept its old
   * value until the next 10s poll. That is visible here: "Keep ChatGPT on v1"
   * only renders while the mode is v2, so a stale mode also delayed the row.
   */
  const putV2Setting = async (body: Record<string, unknown>) => {
    if (!v2 || v2BusyRef.current) return;
    setV2Busy(true);
    v2BusyRef.current = true;
    v2WriteSeqRef.current++;
    setV2Note("");
    setStatus("");
    try {
      const r = await fetch(`${apiBase}/api/v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      try {
        const data = await readJsonOrThrow<V2Status & { warnings?: string[] }>(r, t("models.saveFailed"));
        if (!data || typeof data.enabled !== "boolean") {
          setOk(false);
          setStatus(t("models.saveFailed"));
          return;
        }
        setV2({
          enabled: data.enabled,
          agentsMaxThreadsConflict: data.agentsMaxThreadsConflict === true,
          maxConcurrentThreadsPerSession: typeof data.maxConcurrentThreadsPerSession === "number" ? data.maxConcurrentThreadsPerSession : null,
          multiAgentMode: data.multiAgentMode === "v1" || data.multiAgentMode === "v2" ? data.multiAgentMode : "default",
          keepNativeChatGptOnV1: data.keepNativeChatGptOnV1 === true,
        });
        setOk(true);
        setStatus(t("models.v2Applied"));
        setV2Note((data.warnings ?? []).join(" "));
      } catch (e) {
        setOk(false);
        setStatus(e instanceof Error ? e.message : t("models.saveFailed"));
      }
    } catch {
      setOk(false); setStatus(t("models.networkError"));
    } finally {
      setV2Busy(false);
      v2BusyRef.current = false;
    }
  };

  const setMultiAgentMode = async (mode: "v1" | "default" | "v2") => {
    if (!v2 || v2.multiAgentMode === mode) return;
    // v1 applies immediately: confirming a move toward the safe default would be noise.
    // base and v2 both put ChatGPT-native parents on the v2 surface, where a task handed
    // to a routed child is undeliverable ciphertext, so those wait for an answer.
    if (mode === "v1") { await putV2Setting({ multiAgentMode: "v1" }); return; }
    setPendingSurface(mode);
  };
  const setKeepNativeChatGptOnV1 = async (next: boolean) => {
    if (!v2 || v2.keepNativeChatGptOnV1 === next) return;
    await putV2Setting({ keepNativeChatGptOnV1: next });
  };

  // The API reports the limit in the active backend's units; the control edits the
  // logical child count, so the V2 storage case (total incl. the root slot) converts.
  const v2ThreadsChildren = v2?.maxConcurrentThreadsPerSession != null
    ? threadLimitToChildCount(v2.maxConcurrentThreadsPerSession, v2.enabled)
    : null;

  const putV2Threads = async (value: number) => {
    // Validate both child and backend units before the single-flight write.
    if (!v2 || v2BusyRef.current) return;
    const threadLimit = childCountToThreadLimit(value, v2.enabled);
    if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(threadLimit)) { publishFeedback(false, t("models.v2ThreadsInvalid")); return; }
    if (v2ThreadsChildren === value) return;
    setV2Busy(true);
    v2BusyRef.current = true;
    v2WriteSeqRef.current++;
    setV2Note("");
    setStatus("");
    try {
      const r = await fetch(`${apiBase}/api/v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrentThreadsPerSession: threadLimit }),
      });
      try {
        const data = await readJsonOrThrow<V2Status & { warnings?: string[] }>(r, t("models.saveFailed"));
        if (!data || typeof data.enabled !== "boolean") {
          setOk(false);
          setStatus(t("models.saveFailed"));
          return;
        }
        setV2({
          enabled: data.enabled,
          agentsMaxThreadsConflict: data.agentsMaxThreadsConflict === true,
          maxConcurrentThreadsPerSession: typeof data.maxConcurrentThreadsPerSession === "number" ? data.maxConcurrentThreadsPerSession : null,
          multiAgentMode: data.multiAgentMode === "v1" || data.multiAgentMode === "v2" ? data.multiAgentMode : "default",
          keepNativeChatGptOnV1: data.keepNativeChatGptOnV1 === true,
        });
        setOk(true);
        setStatus(t("models.v2ThreadsApplied"));
        setShowThreadsCustom(false);
      } catch (e) {
        setOk(false);
        setStatus(e instanceof Error ? e.message : t("models.saveFailed"));
      }
    } catch {
      setOk(false); setStatus(t("models.networkError"));
    } finally {
      setV2Busy(false);
      v2BusyRef.current = false;
    }
  };

  const onSelectThreads = (raw: string) => {
    if (raw === CUSTOM_OPTION) { setShowThreadsCustom(true); setThreadsCustom(String(v2ThreadsChildren ?? "")); return; }
    setShowThreadsCustom(false);
    void putV2Threads(Number(raw));
  };

  return {
    v2, v2Loading, v2Busy, v2Note, v2BusyRef, v2ThreadsChildren, threadsCustom, setThreadsCustom, showThreadsCustom,
    v2HelpOpen, setV2HelpOpen, pendingSurface, setPendingSurface,
    loadV2, putV2Setting, setMultiAgentMode, setKeepNativeChatGptOnV1, putV2Threads, onSelectThreads,
  };
}
