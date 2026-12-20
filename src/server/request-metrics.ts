import type { ResponsesTerminalStatus } from "../bridge";
import type { AttemptRecoveryKind } from "../usage/log";
import {
  REQUEST_FAILURE_CAUSES,
  type RequestFailureCause,
  causeForRecoveryKind,
} from "../lib/request-failure-model";
import {
  REQUEST_OUTCOME_CLASSES,
  classifyRequestOutcome,
  type RequestOutcomeClass,
} from "../usage/request-outcome";
import {
  BODY_PHASES,
  BODY_PHASE_BUCKETS_SECONDS,
  EVENT_LOOP_DELAY_BUCKETS_SECONDS,
  MEMORY_SEGMENTS,
  POOL_ACCOUNT_STATES,
  POOL_METRIC_NAMES,
  RESPONSE_SPILL_OUTCOMES,
  RESPONSE_STATE_LOCATIONS,
  STORAGE_WRITE_DURATION_BUCKETS_SECONDS,
  STORAGE_WRITE_STORES,
  type BoundedHistogramSnapshot,
  type BodyPhase,
  type MemorySegment,
  type PoolAccountState,
  type PoolMetricName,
  type ResponseSpillOutcome,
  type ResponseStateLocation,
  type StorageWriteStore,
  type UpstreamFailureCounterRow,
} from "../lib/runtime-telemetry-store";

export const REQUEST_METRICS_PROTOCOLS = Object.freeze(["responses", "chat", "messages", "agy", "agy_rpc", "vibe", "devin", "muse", "ollama", "images", "audio", "live", "unknown"] as const);
export const REQUEST_METRICS_RESULTS = REQUEST_OUTCOME_CLASSES;
export const REQUEST_METRICS_RECOVERY_CLASSES = Object.freeze([
  "transient", "connection", "credential", "rate_limit", "quota", "policy",
  "ciphertext", "payload", "empty_completion", "effort_downgrade", "fast_downgrade", "other",
] as const);
export const REQUEST_DURATION_BUCKETS_SECONDS = Object.freeze([0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800] as const);
export const REQUEST_TTFT_BUCKETS_SECONDS = Object.freeze([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600] as const);
export const REQUEST_METRICS_FAILURE_CAUSES = REQUEST_FAILURE_CAUSES;

export type RequestMetricsProtocol = typeof REQUEST_METRICS_PROTOCOLS[number];
export type RequestMetricsResult = RequestOutcomeClass;
export type RequestMetricsRecoveryClass = typeof REQUEST_METRICS_RECOVERY_CLASSES[number];

type PreparationMetrics = ReturnType<typeof import("./request-decompress").requestPreparationMetrics>;
const preparationHelp = {
  identity_reserved_bytes: "Byte allowance held for growing uncompressed uploads.",
  identity_queued_requests: "Uncompressed uploads waiting for space.",
  identity_queued_bytes: "Requested byte allowances of waiting uncompressed uploads.",
  parse_reserved_bytes: "Byte allowance held for inflation and parsing.",
  parse_queued_requests: "Completed uploads waiting for parse space.",
  parse_queued_bytes: "Requested byte allowances of uploads waiting for parse space.",
  parse_waiting_wire_bytes: "Received wire bytes retained while waiting for parse space.",
  codec_active: "Occupied decompression slots, including cancelled jobs still running.",
  codec_queued: "Requests waiting for a decompression slot.",
} satisfies Record<keyof PreparationMetrics, string>;
const preparationKeys = Object.keys(preparationHelp) as (keyof PreparationMetrics)[];

export interface RequestMetricsRuntimeSnapshot {
  readonly preparation: PreparationMetrics;
  readonly activeTurns: number;
  readonly activeTurnsLimit: number;
  readonly activeSessionLanes: number;
  readonly activeSessionLanesLimit: number;
  readonly bodyAdmissionInUseBytes: number;
  readonly bodyAdmissionLimitBytes: number;
  readonly bodyAdmissionRejectionsTotal: number;
  readonly memoryBytes: Readonly<Record<MemorySegment, number>>;
  readonly bodyPhaseDuration: Readonly<Record<BodyPhase, BoundedHistogramSnapshot>>;
  readonly eventLoopDelay: BoundedHistogramSnapshot;
  readonly eventLoopStallsTotal: number;
  readonly responseStateEntries: Readonly<Record<ResponseStateLocation, number>>;
  readonly responseStateBytes: Readonly<Record<ResponseStateLocation, number>>;
  readonly responseSpillEvents: Readonly<Record<ResponseSpillOutcome, number>>;
  readonly storageWriteDuration: Readonly<Record<StorageWriteStore, BoundedHistogramSnapshot>>;
  readonly storageWriteFailures: Readonly<Record<StorageWriteStore, number>>;
  readonly quotaStoreCommitDuration: BoundedHistogramSnapshot;
  readonly usageLedgerUnderPressure: 0 | 1;
  readonly poolAccounts: Readonly<Record<PoolMetricName, Readonly<Record<PoolAccountState, number>>>>;
  readonly upstreamFailures: readonly UpstreamFailureCounterRow[];
}

export type RequestMetricsRuntimeCollector = () => RequestMetricsRuntimeSnapshot;

export interface RequestMetricFinalFact {
  protocol?: RequestMetricsProtocol;
  status: number;
  durationMs: number;
  firstOutputMs?: number;
  terminalStatus?: ResponsesTerminalStatus;
  closeReason?: "terminal" | "client_cancel" | "non_stream" | "body_stall" | "body_overflow";
  attempts?: ReadonlyArray<{
    sendCount: number;
    recoveryKinds: readonly AttemptRecoveryKind[];
  }>;
  spendSends?: number;
  failureCause?: RequestFailureCause;
}

export interface RequestMetricsRecorder {
  recordFinalRequest(fact: RequestMetricFinalFact): void;
}

export interface RequestMetricsSnapshotter {
  snapshot(): string;
}

export interface RequestMetricsOwner extends RequestMetricsRecorder, RequestMetricsSnapshotter {
  resetForTests(): void;
}

interface HistogramCell {
  buckets: number[];
  count: number;
  sum: number;
}

const protocolCell = (value: RequestMetricsProtocol): number => REQUEST_METRICS_PROTOCOLS.indexOf(value);
const resultCell = (value: RequestMetricsResult): number => REQUEST_METRICS_RESULTS.indexOf(value);
const recoveryCell = (value: RequestMetricsRecoveryClass): number => REQUEST_METRICS_RECOVERY_CLASSES.indexOf(value);
const failureCauseCell = (value: RequestFailureCause): number => REQUEST_METRICS_FAILURE_CAUSES.indexOf(value);

function matrix(rows: number, columns: number): number[][] {
  return Array.from({ length: rows }, () => Array.from({ length: columns }, () => 0));
}

function histograms(bounds: readonly number[]): HistogramCell[][] {
  return Array.from({ length: REQUEST_METRICS_PROTOCOLS.length }, () => (
    Array.from({ length: REQUEST_METRICS_RESULTS.length }, () => ({
      buckets: Array.from({ length: bounds.length + 1 }, () => 0),
      count: 0,
      sum: 0,
    }))
  ));
}

function emptyBoundedHistogram(bounds: readonly number[]): BoundedHistogramSnapshot {
  return { buckets: Array.from({ length: bounds.length + 1 }, () => 0), count: 0, sum: 0 };
}

function emptyPoolStates(): Record<PoolAccountState, number> {
  return { healthy: 0, cooling: 0, reauth_required: 0, paused: 0 };
}

const ZERO_RUNTIME_SNAPSHOT: RequestMetricsRuntimeSnapshot = {
  preparation: Object.fromEntries(preparationKeys.map(key => [key, 0])) as PreparationMetrics,
  activeTurns: 0, activeTurnsLimit: 0, activeSessionLanes: 0, activeSessionLanesLimit: 0,
  bodyAdmissionInUseBytes: 0, bodyAdmissionLimitBytes: 0, bodyAdmissionRejectionsTotal: 0,
  memoryBytes: { rss: 0, heap_used: 0, heap_total: 0, external: 0, array_buffers: 0, response_state: 0, translator_buffers: 0 },
  bodyPhaseDuration: Object.fromEntries(BODY_PHASES.map(phase => [phase, emptyBoundedHistogram(BODY_PHASE_BUCKETS_SECONDS)])) as Record<BodyPhase, BoundedHistogramSnapshot>,
  eventLoopDelay: emptyBoundedHistogram(EVENT_LOOP_DELAY_BUCKETS_SECONDS),
  eventLoopStallsTotal: 0,
  responseStateEntries: { hot: 0, spilled: 0 },
  responseStateBytes: { hot: 0, spilled: 0 },
  responseSpillEvents: { spilled: 0, reloaded: 0, evicted: 0, failed: 0 },
  storageWriteDuration: Object.fromEntries(STORAGE_WRITE_STORES.map(store => [store, emptyBoundedHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS)])) as Record<StorageWriteStore, BoundedHistogramSnapshot>,
  storageWriteFailures: Object.fromEntries(STORAGE_WRITE_STORES.map(store => [store, 0])) as Record<StorageWriteStore, number>,
  quotaStoreCommitDuration: emptyBoundedHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS),
  usageLedgerUnderPressure: 0,
  poolAccounts: Object.fromEntries(POOL_METRIC_NAMES.map(pool => [pool, emptyPoolStates()])) as Record<PoolMetricName, Record<PoolAccountState, number>>,
  upstreamFailures: [],
};

const CAUSE_METRICS_CLASS = {
  "transport-unsent": "connection",
  "transport-ambiguous": "connection",
  "upstream-declined": "transient",
  "rate-limit": "rate_limit",
  "quota-exhausted": "quota",
  "credential-rejected": "credential",
  "policy-refusal": "policy",
  "parameter-rejected": "effort_downgrade",
  "ciphertext-refusal": "ciphertext",
  "payload-too-large": "payload",
  "payload-rejected": "payload",
  "upstream-fault": "transient",
  "empty-output": "empty_completion",
  "client-cancelled": "other",
  "local-refusal": "other",
  "server-restart": "other",
} as const satisfies Record<RequestFailureCause, RequestMetricsRecoveryClass>;

function recoveryClass(kind: AttemptRecoveryKind): RequestMetricsRecoveryClass {
  if (kind === "anthropic-fast-downgrade") return "fast_downgrade";
  return CAUSE_METRICS_CLASS[causeForRecoveryKind(kind)];
}

function observeHistogram(cell: HistogramCell, bounds: readonly number[], value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  cell.count += 1;
  cell.sum += value;
  for (let index = 0; index < bounds.length; index += 1) {
    if (value <= bounds[index]!) cell.buckets[index]! += 1;
  }
  cell.buckets[bounds.length]! += 1;
}

function safeScalar(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function sampleLabels(protocol: RequestMetricsProtocol, result?: RequestMetricsResult): string {
  return result === undefined
    ? `{protocol="${protocol}"}`
    : `{protocol="${protocol}",result="${result}"}`;
}

function appendHistogram(
  lines: string[],
  name: string,
  help: string,
  values: HistogramCell[][],
  bounds: readonly number[],
): void {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`);
  for (const protocol of REQUEST_METRICS_PROTOCOLS) {
    for (const result of REQUEST_METRICS_RESULTS) {
      const cell = values[protocolCell(protocol)]![resultCell(result)]!;
      for (let index = 0; index < bounds.length; index += 1) {
        lines.push(`${name}_bucket{protocol="${protocol}",result="${result}",le="${bounds[index]}"} ${cell.buckets[index]}`);
      }
      lines.push(`${name}_bucket{protocol="${protocol}",result="${result}",le="+Inf"} ${cell.buckets[bounds.length]}`);
      lines.push(`${name}_sum${sampleLabels(protocol, result)} ${cell.sum}`);
      lines.push(`${name}_count${sampleLabels(protocol, result)} ${cell.count}`);
    }
  }
}

function appendUnlabelledHistogram(
  lines: string[],
  name: string,
  help: string,
  cell: BoundedHistogramSnapshot,
  bounds: readonly number[],
): void {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`);
  for (let i = 0; i < bounds.length; i += 1) {
    lines.push(`${name}_bucket{le="${bounds[i]}"} ${safeScalar(cell.buckets[i] ?? 0)}`);
  }
  lines.push(`${name}_bucket{le="+Inf"} ${safeScalar(cell.buckets[bounds.length] ?? cell.count)}`);
  lines.push(`${name}_sum ${safeScalar(cell.sum)}`);
  lines.push(`${name}_count ${safeScalar(cell.count)}`);
}

function appendRuntimeMetrics(lines: string[], runtime: RequestMetricsRuntimeSnapshot): void {
  for (const key of preparationKeys) {
    const name = `opencodex_body_${key}`;
    lines.push(`# HELP ${name} ${preparationHelp[key]}`, `# TYPE ${name} gauge`, `${name} ${safeScalar(runtime.preparation[key])}`);
  }
  for (const phase of BODY_PHASES) {
    appendUnlabelledHistogram(lines, `opencodex_body_${phase}_seconds`, `Completed inbound body ${phase} wall time in seconds.`, runtime.bodyPhaseDuration[phase], BODY_PHASE_BUCKETS_SECONDS);
  }
  lines.push(
    "# HELP opencodex_upstream_failures_total Failed upstream attempts observed in this process, by provider, status class, and cause.",
    "# TYPE opencodex_upstream_failures_total counter",
  );
  for (const row of runtime.upstreamFailures) {
    lines.push(`opencodex_upstream_failures_total{provider="${row.provider}",status_class="${row.statusClass}",cause="${row.cause}"} ${safeScalar(row.count)}`);
  }
  lines.push(
    "# HELP opencodex_active_turns Currently admitted active inference turns.",
    "# TYPE opencodex_active_turns gauge",
    `opencodex_active_turns ${safeScalar(runtime.activeTurns)}`,
    "# HELP opencodex_active_turns_limit Configured maximum concurrent active inference turns.",
    "# TYPE opencodex_active_turns_limit gauge",
    `opencodex_active_turns_limit ${safeScalar(runtime.activeTurnsLimit)}`,
    "# HELP opencodex_active_session_lanes Currently active per-session admission lanes.",
    "# TYPE opencodex_active_session_lanes gauge",
    `opencodex_active_session_lanes ${safeScalar(runtime.activeSessionLanes)}`,
    "# HELP opencodex_active_session_lanes_limit Configured maximum concurrent session lanes.",
    "# TYPE opencodex_active_session_lanes_limit gauge",
    `opencodex_active_session_lanes_limit ${safeScalar(runtime.activeSessionLanesLimit)}`,
    "# HELP opencodex_body_admission_in_use_bytes Inbound request body admission bytes currently reserved.",
    "# TYPE opencodex_body_admission_in_use_bytes gauge",
    `opencodex_body_admission_in_use_bytes ${safeScalar(runtime.bodyAdmissionInUseBytes)}`,
    "# HELP opencodex_body_admission_limit_bytes Configured concurrent inbound request body admission limit in bytes.",
    "# TYPE opencodex_body_admission_limit_bytes gauge",
    `opencodex_body_admission_limit_bytes ${safeScalar(runtime.bodyAdmissionLimitBytes)}`,
    "# HELP opencodex_body_admission_rejections_total Inbound request body admissions rejected due to capacity or queue timeout.",
    "# TYPE opencodex_body_admission_rejections_total counter",
    `opencodex_body_admission_rejections_total ${safeScalar(runtime.bodyAdmissionRejectionsTotal)}`,
    "# HELP opencodex_memory_bytes Process and proxy-owned memory usage in bytes by segment.",
    "# TYPE opencodex_memory_bytes gauge",
  );
  for (const segment of MEMORY_SEGMENTS) {
    lines.push(`opencodex_memory_bytes{segment="${segment}"} ${safeScalar(runtime.memoryBytes[segment])}`);
  }
  appendUnlabelledHistogram(
    lines,
    "opencodex_event_loop_delay_seconds",
    "Observed serving event-loop timer delay in seconds.",
    runtime.eventLoopDelay,
    EVENT_LOOP_DELAY_BUCKETS_SECONDS,
  );
  lines.push(
    "# HELP opencodex_event_loop_stalls_total Serving event-loop timer ticks delayed by at least one second.",
    "# TYPE opencodex_event_loop_stalls_total counter",
    `opencodex_event_loop_stalls_total ${safeScalar(runtime.eventLoopStallsTotal)}`,
    "# HELP opencodex_response_state_entries Retained response continuation entries by storage location.",
    "# TYPE opencodex_response_state_entries gauge",
  );
  for (const location of RESPONSE_STATE_LOCATIONS) {
    lines.push(`opencodex_response_state_entries{location="${location}"} ${safeScalar(runtime.responseStateEntries[location])}`);
  }
  lines.push(
    "# HELP opencodex_response_state_bytes Retained response continuation bytes by storage location.",
    "# TYPE opencodex_response_state_bytes gauge",
  );
  for (const location of RESPONSE_STATE_LOCATIONS) {
    lines.push(`opencodex_response_state_bytes{location="${location}"} ${safeScalar(runtime.responseStateBytes[location])}`);
  }
  lines.push(
    "# HELP opencodex_response_spill_events_total Response continuation spill lifecycle events by outcome.",
    "# TYPE opencodex_response_spill_events_total counter",
  );
  for (const outcome of RESPONSE_SPILL_OUTCOMES) {
    lines.push(`opencodex_response_spill_events_total{outcome="${outcome}"} ${safeScalar(runtime.responseSpillEvents[outcome])}`);
  }
  lines.push(
    "# HELP opencodex_storage_write_duration_seconds Local state storage write duration in seconds by store.",
    "# TYPE opencodex_storage_write_duration_seconds histogram",
  );
  for (const store of STORAGE_WRITE_STORES) {
    const cell = runtime.storageWriteDuration[store];
    for (let i = 0; i < STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length; i += 1) {
      lines.push(`opencodex_storage_write_duration_seconds_bucket{store="${store}",le="${STORAGE_WRITE_DURATION_BUCKETS_SECONDS[i]}"} ${safeScalar(cell.buckets[i] ?? 0)}`);
    }
    lines.push(`opencodex_storage_write_duration_seconds_bucket{store="${store}",le="+Inf"} ${safeScalar(cell.buckets[STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length] ?? cell.count)}`);
    lines.push(`opencodex_storage_write_duration_seconds_sum{store="${store}"} ${safeScalar(cell.sum)}`);
    lines.push(`opencodex_storage_write_duration_seconds_count{store="${store}"} ${safeScalar(cell.count)}`);
  }
  lines.push(
    "# HELP opencodex_quota_store_commit_seconds Quota store transaction time inside its worker thread, BEGIN to COMMIT, in seconds.",
    "# TYPE opencodex_quota_store_commit_seconds histogram",
  );
  const commit = runtime.quotaStoreCommitDuration;
  for (let i = 0; i < STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length; i += 1) {
    lines.push(`opencodex_quota_store_commit_seconds_bucket{le="${STORAGE_WRITE_DURATION_BUCKETS_SECONDS[i]}"} ${safeScalar(commit.buckets[i] ?? 0)}`);
  }
  lines.push(`opencodex_quota_store_commit_seconds_bucket{le="+Inf"} ${safeScalar(commit.buckets[STORAGE_WRITE_DURATION_BUCKETS_SECONDS.length] ?? commit.count)}`);
  lines.push(`opencodex_quota_store_commit_seconds_sum ${safeScalar(commit.sum)}`);
  lines.push(`opencodex_quota_store_commit_seconds_count ${safeScalar(commit.count)}`);
  lines.push(
    "# HELP opencodex_storage_write_failures_total Local state storage write failures by store.",
    "# TYPE opencodex_storage_write_failures_total counter",
  );
  for (const store of STORAGE_WRITE_STORES) {
    lines.push(`opencodex_storage_write_failures_total{store="${store}"} ${safeScalar(runtime.storageWriteFailures[store])}`);
  }
  lines.push(
    "# HELP opencodex_usage_ledger_under_pressure Whether the usage ledger is currently under back-pressure (1) or healthy (0).",
    "# TYPE opencodex_usage_ledger_under_pressure gauge",
    `opencodex_usage_ledger_under_pressure ${runtime.usageLedgerUnderPressure === 1 ? 1 : 0}`,
    "# HELP opencodex_pool_accounts Configured pool accounts by pool and availability state.",
    "# TYPE opencodex_pool_accounts gauge",
  );
  for (const pool of POOL_METRIC_NAMES) {
    const states = runtime.poolAccounts[pool];
    for (const state of POOL_ACCOUNT_STATES) {
      lines.push(`opencodex_pool_accounts{pool="${pool}",state="${state}"} ${safeScalar(states[state])}`);
    }
  }
}

export function createRequestMetricsOwner(
  processStartTimeSeconds = Date.now() / 1000,
  runtimeCollector?: RequestMetricsRuntimeCollector,
): RequestMetricsOwner {
  let logicalRequests = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_RESULTS.length);
  let physicalSends = Array.from({ length: REQUEST_METRICS_PROTOCOLS.length }, () => 0);
  let recoveries = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_RECOVERY_CLASSES.length);
  let failureCauses = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_FAILURE_CAUSES.length);
  let durations = histograms(REQUEST_DURATION_BUCKETS_SECONDS);
  let ttft = histograms(REQUEST_TTFT_BUCKETS_SECONDS);
  let missingTtft = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_RESULTS.length);

  return {
    recordFinalRequest(fact): void {
      const protocol: RequestMetricsProtocol = fact.protocol ?? "unknown";
      const result = classifyRequestOutcome(fact);
      const protocolIndex = protocolCell(protocol);
      const resultIndex = resultCell(result);
      logicalRequests[protocolIndex]![resultIndex]! += 1;

      const attempts = fact.attempts;
      const sends = attempts === undefined
        ? (Number.isInteger(fact.spendSends) && fact.spendSends! >= 0 ? fact.spendSends! : 0)
        : attempts.reduce((total, attempt) => (
          Number.isInteger(attempt.sendCount) && attempt.sendCount >= 0 ? total + attempt.sendCount : total
        ), 0);
      physicalSends[protocolIndex]! += sends;

      if (fact.failureCause !== undefined) {
        failureCauses[protocolIndex]![failureCauseCell(fact.failureCause)]! += 1;
      }

      for (const attempt of attempts ?? []) {
        for (const kind of new Set(attempt.recoveryKinds)) {
          recoveries[protocolIndex]![recoveryCell(recoveryClass(kind))]! += 1;
        }
      }

      observeHistogram(durations[protocolIndex]![resultIndex]!, REQUEST_DURATION_BUCKETS_SECONDS, fact.durationMs / 1000);
      if (typeof fact.firstOutputMs === "number" && Number.isFinite(fact.firstOutputMs) && fact.firstOutputMs >= 0) {
        observeHistogram(ttft[protocolIndex]![resultIndex]!, REQUEST_TTFT_BUCKETS_SECONDS, fact.firstOutputMs / 1000);
      } else {
        missingTtft[protocolIndex]![resultIndex]! += 1;
      }
    },

    snapshot(): string {
      const lines: string[] = [
        "# HELP opencodex_logical_requests_total Finalized logical requests in this process.",
        "# TYPE opencodex_logical_requests_total counter",
      ];
      for (const protocol of REQUEST_METRICS_PROTOCOLS) {
        for (const result of REQUEST_METRICS_RESULTS) {
          lines.push(`opencodex_logical_requests_total${sampleLabels(protocol, result)} ${logicalRequests[protocolCell(protocol)]![resultCell(result)]}`);
        }
      }
      lines.push(
        "# HELP opencodex_physical_sends_total Upstream sends made by finalized logical requests in this process.",
        "# TYPE opencodex_physical_sends_total counter",
      );
      for (const protocol of REQUEST_METRICS_PROTOCOLS) {
        lines.push(`opencodex_physical_sends_total${sampleLabels(protocol)} ${physicalSends[protocolCell(protocol)]}`);
      }
      lines.push(
        "# HELP opencodex_recoveries_total Distinct recovery kinds observed per physical attempt in this process.",
        "# TYPE opencodex_recoveries_total counter",
      );
      for (const protocol of REQUEST_METRICS_PROTOCOLS) {
        for (const recovery of REQUEST_METRICS_RECOVERY_CLASSES) {
          lines.push(`opencodex_recoveries_total{protocol="${protocol}",recovery="${recovery}"} ${recoveries[protocolCell(protocol)]![recoveryCell(recovery)]}`);
        }
      }
      lines.push(
        "# HELP opencodex_request_failures_total Finalized logical requests that did not deliver an answer, by derived cause.",
        "# TYPE opencodex_request_failures_total counter",
      );
      for (const protocol of REQUEST_METRICS_PROTOCOLS) {
        for (const cause of REQUEST_METRICS_FAILURE_CAUSES) {
          lines.push(`opencodex_request_failures_total{protocol="${protocol}",cause="${cause}"} ${failureCauses[protocolCell(protocol)]![failureCauseCell(cause)]}`);
        }
      }
      appendHistogram(lines, "opencodex_request_duration_seconds", "Finalized logical request duration in seconds.", durations, REQUEST_DURATION_BUCKETS_SECONDS);
      appendHistogram(lines, "opencodex_ttft_seconds", "Observed time to first output in seconds.", ttft, REQUEST_TTFT_BUCKETS_SECONDS);
      lines.push(
        "# HELP opencodex_ttft_missing_total Finalized logical requests without an observed time to first output.",
        "# TYPE opencodex_ttft_missing_total counter",
      );
      for (const protocol of REQUEST_METRICS_PROTOCOLS) {
        for (const result of REQUEST_METRICS_RESULTS) {
          lines.push(`opencodex_ttft_missing_total${sampleLabels(protocol, result)} ${missingTtft[protocolCell(protocol)]![resultCell(result)]}`);
        }
      }
      appendRuntimeMetrics(lines, runtimeCollector ? runtimeCollector() : ZERO_RUNTIME_SNAPSHOT);
      lines.push(
        "# HELP opencodex_metrics_process_start_time_seconds Unix time when this process metrics owner started.",
        "# TYPE opencodex_metrics_process_start_time_seconds gauge",
        `opencodex_metrics_process_start_time_seconds ${processStartTimeSeconds}`,
      );
      return `${lines.join("\n")}\n`;
    },

    resetForTests(): void {
      logicalRequests = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_RESULTS.length);
      physicalSends = Array.from({ length: REQUEST_METRICS_PROTOCOLS.length }, () => 0);
      recoveries = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_RECOVERY_CLASSES.length);
      failureCauses = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_FAILURE_CAUSES.length);
      durations = histograms(REQUEST_DURATION_BUCKETS_SECONDS);
      ttft = histograms(REQUEST_TTFT_BUCKETS_SECONDS);
      missingTtft = matrix(REQUEST_METRICS_PROTOCOLS.length, REQUEST_METRICS_RESULTS.length);
    },
  };
}
