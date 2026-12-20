import { basename } from "node:path";
import type { RequestFailureCause } from "./request-failure-model";

export const UPSTREAM_FAILURE_PROVIDERS = Object.freeze([
  "codex",
  "codex-lb",
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "mistral-vibe",
  "meta-muse",
  "mistral",
  "devin",
  "cursor",
  "kiro",
  "deepseek",
  "xai",
  "openrouter",
  "llm-gateway",
  "cline-pass",
  "kimi",
  "other",
] as const);

export const UPSTREAM_FAILURE_STATUS_CLASSES = Object.freeze([
  "401_403",
  "402",
  "408_499",
  "429",
  "4xx_other",
  "5xx",
  "transport",
] as const);

export const BODY_PHASE_BUCKETS_SECONDS = Object.freeze([
  0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const);

export const EVENT_LOOP_DELAY_BUCKETS_SECONDS = Object.freeze([
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const);

export const STORAGE_WRITE_STORES = Object.freeze([
  "config",
  "auth",
  "spend_journal",
  "usage_ledger",
  "response_spill",
  "routing_history",
  "affinity",
  "quota",
  "quota_store",
] as const);

export const STORAGE_WRITE_DURATION_BUCKETS_SECONDS = Object.freeze([
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
] as const);

export const BODY_PHASES = Object.freeze([
  "wire_receive", "content_decode", "json_prepare", "identity_wait", "parse_wait", "parse_resume", "codec_wait",
] as const);
export type BodyPhase = typeof BODY_PHASES[number];

export const MEMORY_SEGMENTS = Object.freeze([
  "rss",
  "heap_used",
  "heap_total",
  "external",
  "array_buffers",
  "response_state",
  "translator_buffers",
] as const);

export const RESPONSE_STATE_LOCATIONS = Object.freeze(["hot", "spilled"] as const);
export const RESPONSE_SPILL_OUTCOMES = Object.freeze(["spilled", "reloaded", "evicted", "failed"] as const);
export const POOL_METRIC_NAMES = Object.freeze(["codex", "anthropic", "antigravity", "vibe", "devin", "muse"] as const);
export const POOL_ACCOUNT_STATES = Object.freeze(["healthy", "cooling", "reauth_required", "paused"] as const);

export type UpstreamFailureProvider = typeof UPSTREAM_FAILURE_PROVIDERS[number];
export type UpstreamFailureStatusClass = typeof UPSTREAM_FAILURE_STATUS_CLASSES[number];
export type StorageWriteStore = typeof STORAGE_WRITE_STORES[number];
export type MemorySegment = typeof MEMORY_SEGMENTS[number];
export type ResponseStateLocation = typeof RESPONSE_STATE_LOCATIONS[number];
export type ResponseSpillOutcome = typeof RESPONSE_SPILL_OUTCOMES[number];
export type PoolMetricName = typeof POOL_METRIC_NAMES[number];
export type PoolAccountState = typeof POOL_ACCOUNT_STATES[number];

export interface BoundedHistogramSnapshot {
  readonly buckets: readonly number[];
  readonly count: number;
  readonly sum: number;
}

export interface UpstreamFailureCounterRow {
  readonly provider: UpstreamFailureProvider;
  readonly statusClass: UpstreamFailureStatusClass;
  readonly cause: RequestFailureCause;
  readonly count: number;
}

export interface RuntimeTelemetryCountersSnapshot {
  readonly bodyPhaseDuration: Readonly<Record<BodyPhase, BoundedHistogramSnapshot>>;
  readonly eventLoopDelay: BoundedHistogramSnapshot;
  readonly eventLoopStallsTotal: number;
  readonly storageWriteDuration: Readonly<Record<StorageWriteStore, BoundedHistogramSnapshot>>;
  readonly storageWriteFailures: Readonly<Record<StorageWriteStore, number>>;
  /** Time inside the quota store worker from BEGIN to COMMIT, apart from queueing and thread hops. */
  readonly quotaStoreCommitDuration: BoundedHistogramSnapshot;
  readonly upstreamFailures: readonly UpstreamFailureCounterRow[];
}

interface MutableHistogram {
  buckets: number[];
  count: number;
  sum: number;
}

const KNOWN_UPSTREAM_PROVIDERS = new Set<string>(UPSTREAM_FAILURE_PROVIDERS);

function createHistogram(boundCount: number): MutableHistogram {
  return { buckets: Array.from({ length: boundCount + 1 }, () => 0), count: 0, sum: 0 };
}

function observeMutableHistogram(cell: MutableHistogram, bounds: readonly number[], seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  cell.count += 1;
  cell.sum += seconds;
  for (let i = 0; i < bounds.length; i += 1) {
    if (seconds <= bounds[i]!) cell.buckets[i]! += 1;
  }
  cell.buckets[bounds.length]! += 1;
}

function cloneHistogram(cell: MutableHistogram): BoundedHistogramSnapshot {
  return { buckets: [...cell.buckets], count: cell.count, sum: cell.sum };
}

function createStorageDurationMap(): Record<StorageWriteStore, MutableHistogram> {
  return {
    config: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    auth: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    spend_journal: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    usage_ledger: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    response_spill: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    routing_history: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    affinity: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    quota: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
    quota_store: createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length),
  };
}

function createStorageFailureMap(): Record<StorageWriteStore, number> {
  return {
    config: 0,
    auth: 0,
    spend_journal: 0,
    usage_ledger: 0,
    response_spill: 0,
    routing_history: 0,
    affinity: 0,
    quota: 0,
    quota_store: 0,
  };
}

function createBodyPhaseHistograms(): Record<BodyPhase, MutableHistogram> {
  const phases = {} as Record<BodyPhase, MutableHistogram>;
  for (const phase of BODY_PHASES) phases[phase] = createHistogram(BODY_PHASE_BUCKETS_SECONDS.length);
  return phases;
}
let bodyPhaseDuration = createBodyPhaseHistograms();
let eventLoopDelay = createHistogram(EVENT_LOOP_DELAY_BUCKETS_SECONDS.length);
let eventLoopStallsTotal = 0;
let storageWriteDuration = createStorageDurationMap();
let storageWriteFailures = createStorageFailureMap();
let quotaStoreCommitDuration = createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length);
const upstreamFailures = new Map<string, {
  provider: UpstreamFailureProvider;
  statusClass: UpstreamFailureStatusClass;
  cause: RequestFailureCause;
  count: number;
}>();

export function normalizeUpstreamFailureProvider(raw: string | undefined): UpstreamFailureProvider {
  if (!raw) return "other";
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith("google-antigravity") || lower === "antigravity" || lower.startsWith("antigravity-")) {
    return "antigravity";
  }
  if (lower.startsWith("mistral-vibe") || lower === "vibe") return "mistral-vibe";
  if (lower.startsWith("meta-muse") || lower === "muse") return "meta-muse";
  if (lower.startsWith("mistral")) return "mistral";
  if (lower.startsWith("openai") || lower.startsWith("chatgpt")) return "openai";
  if (lower === "codex-lb" || lower.startsWith("codex-lb-")) return "codex-lb";
  if (lower.startsWith("codex")) return "codex";
  if (lower.startsWith("anthropic") || lower.startsWith("claude")) return "anthropic";
  if (lower.startsWith("google") || lower.startsWith("gemini")) return "google";
  if (lower.startsWith("devin")) return "devin";
  if (lower.startsWith("cursor")) return "cursor";
  if (lower.startsWith("kiro")) return "kiro";
  if (lower.startsWith("deepseek")) return "deepseek";
  if (lower.startsWith("xai") || lower.startsWith("grok")) return "xai";
  if (lower.startsWith("openrouter")) return "openrouter";
  if (lower === "llm-gateway" || lower.startsWith("llm-gateway-")) return "llm-gateway";
  if (lower.startsWith("cline-pass") || lower.startsWith("clinepass")) return "cline-pass";
  if (lower.startsWith("kimi")) return "kimi";
  return KNOWN_UPSTREAM_PROVIDERS.has(lower) ? (lower as UpstreamFailureProvider) : "other";
}

export function classifyUpstreamFailureStatus(status: number | undefined): UpstreamFailureStatusClass {
  if (typeof status !== "number" || !Number.isFinite(status) || status < 100) return "transport";
  if (status === 401 || status === 403) return "401_403";
  if (status === 402) return "402";
  if (status === 429) return "429";
  if (status === 408 || status === 499) return "408_499";
  if (status >= 400 && status < 500) return "4xx_other";
  if (status >= 500 && status < 600) return "5xx";
  return "transport";
}

export function recordBodyPhase(phase: BodyPhase, durationMs: number): void {
  observeMutableHistogram(bodyPhaseDuration[phase], BODY_PHASE_BUCKETS_SECONDS, durationMs / 1000);
}

export function recordEventLoopTick(delayMs: number, stalled: boolean): void {
  observeMutableHistogram(eventLoopDelay, EVENT_LOOP_DELAY_BUCKETS_SECONDS, Math.max(0, delayMs) / 1000);
  if (stalled) eventLoopStallsTotal += 1;
}

export function recordStorageWrite(store: StorageWriteStore, durationMs: number, failed = false): void {
  observeMutableHistogram(
    storageWriteDuration[store],
    STORAGE_WRITE_DURATION_BUCKETS_SECONDS,
    Math.max(0, durationMs) / 1000,
  );
  if (failed) storageWriteFailures[store] += 1;
}

export function recordQuotaStoreCommit(durationMs: number): void {
  observeMutableHistogram(quotaStoreCommitDuration, STORAGE_WRITE_DURATION_BUCKETS_SECONDS, Math.max(0, durationMs) / 1000);
}

/** A failure with no write to time (a store refused before any write): only the failure counter moves. */
export function recordStorageFailure(store: StorageWriteStore): void { storageWriteFailures[store] += 1; }

export function classifyAtomicWriteStore(path: string): StorageWriteStore | undefined {
  const file = basename(path).toLowerCase();
  if (file === "config.json" || file.startsWith("config.json.")) return "config";
  if (file === "auth.json" || file.includes("oauth") || file.includes("credential") || file.includes("codex-accounts")) return "auth";
  if (file.includes("responses-state") || file.includes(".spill") || file.includes("thought-signature-replay")) return "response_spill";
  if (file.includes("affinity")) return "affinity";
  if (file.includes("quota") || file.includes("cooldown") || file.includes("reset-seen")) return "quota";
  return undefined;
}

export function recordUpstreamFailure(
  provider: string | undefined,
  status: number | undefined,
  cause: RequestFailureCause | undefined,
): void {
  const resolvedCause: RequestFailureCause = cause ?? "upstream-fault";
  const resolvedProvider = normalizeUpstreamFailureProvider(provider);
  const statusClass = classifyUpstreamFailureStatus(status);
  const key = `${resolvedProvider}\0${statusClass}\0${resolvedCause}`;
  const existing = upstreamFailures.get(key);
  if (existing) {
    existing.count += 1;
    return;
  }
  upstreamFailures.set(key, {
    provider: resolvedProvider,
    statusClass,
    cause: resolvedCause,
    count: 1,
  });
}

export function snapshotRuntimeTelemetryCounters(): RuntimeTelemetryCountersSnapshot {
  const durationCopy = {} as Record<StorageWriteStore, BoundedHistogramSnapshot>;
  for (const store of STORAGE_WRITE_STORES) {
    durationCopy[store] = cloneHistogram(storageWriteDuration[store]);
  }
  const rows = [...upstreamFailures.values()].sort((a, b) => (
    a.provider.localeCompare(b.provider)
    || a.statusClass.localeCompare(b.statusClass)
    || a.cause.localeCompare(b.cause)
  ));
  const phases = {} as Record<BodyPhase, BoundedHistogramSnapshot>;
  for (const phase of BODY_PHASES) phases[phase] = cloneHistogram(bodyPhaseDuration[phase]);
  return {
    bodyPhaseDuration: phases,
    eventLoopDelay: cloneHistogram(eventLoopDelay),
    eventLoopStallsTotal,
    storageWriteDuration: durationCopy,
    storageWriteFailures: { ...storageWriteFailures },
    quotaStoreCommitDuration: cloneHistogram(quotaStoreCommitDuration),
    upstreamFailures: rows,
  };
}

export function resetRuntimeTelemetryForTests(): void {
  bodyPhaseDuration = createBodyPhaseHistograms();
  eventLoopDelay = createHistogram(EVENT_LOOP_DELAY_BUCKETS_SECONDS.length);
  eventLoopStallsTotal = 0;
  storageWriteDuration = createStorageDurationMap();
  storageWriteFailures = createStorageFailureMap();
  quotaStoreCommitDuration = createHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length);
  upstreamFailures.clear();
}
