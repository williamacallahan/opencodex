export const GB = 1024 ** 3;

export interface CleanupPolicy {
  enabled: boolean;
  trigger: { archivedBytesOver: number };
  target: { reduceToBytes?: number; removeOldestPercent?: number };
  schedule: "startup" | "daily" | "weekly" | "manual";
  mode: "quarantine" | "permanent";
  lastRun?: { at: number; freedBytes: number; removed: number };
  nextRun?: number;
  job?: {
    status: "idle" | "running";
    reason?: string;
    startedAt?: number;
    finishedAt?: number;
    lastError?: string;
    lastOutcome?: {
      ok: boolean;
      skipped?: string;
      deferred?: string;
      error?: string;
      metadataPersistenceError?: "missing" | "invalid" | "conflict" | "write_failed";
      mode?: string;
      freedBytes?: number;
      removed?: number;
    };
  };
}

export function policyFieldsFromResponse(json: CleanupPolicy): CleanupPolicy {
  const { job, ...policy } = json;
  void job;
  return policy;
}

export type CachedCleanupPolicy = {
  policy: CleanupPolicy;
  thresholdGb: string;
  targetMode: "percent" | "reduce";
  percent: string;
  reduceGb: string;
};

export function draftsFromPolicyResponse(json: CleanupPolicy): Omit<CachedCleanupPolicy, "policy"> & { policy: CleanupPolicy } {
  const thresholdGb = String(Math.max(0, Math.round((json.trigger.archivedBytesOver / GB) * 100) / 100));
  if (json.target.reduceToBytes !== undefined) {
    return {
      policy: policyFieldsFromResponse(json),
      thresholdGb,
      targetMode: "reduce",
      percent: "25",
      reduceGb: String(Math.max(0, Math.round((json.target.reduceToBytes / GB) * 100) / 100)),
    };
  }
  return {
    policy: policyFieldsFromResponse(json),
    thresholdGb,
    targetMode: "percent",
    percent: String(Math.min(100, Math.max(1, Math.floor(json.target.removeOldestPercent ?? 25)))),
    reduceGb: "4",
  };
}

export type PolicyTargetMode = CachedCleanupPolicy["targetMode"];
export type PolicyDraftField = "thresholdGb" | "percent" | "reduceGb";

/** Everything the policy panel shows: the saved policy, its editable drafts and the request flags. */
export interface PolicyPanelState {
  policy: CleanupPolicy | null;
  loading: boolean;
  saving: boolean;
  running: boolean;
  status: string | null;
  error: string | null;
  targetMode: PolicyTargetMode;
  /** Draft string so blank/invalid percent targets are rejected instead of coerced. */
  percent: string;
  /** Draft string so blank/invalid reduce targets are rejected instead of coerced to 0. */
  reduceGb: string;
  /** Draft string so a cleared threshold is rejected instead of coerced to 0. */
  thresholdGb: string;
}

export type PolicyPanelAction =
  | { type: "applied"; drafts: ReturnType<typeof draftsFromPolicyResponse> }
  | { type: "load-started"; showLoading: boolean }
  | { type: "load-failed"; message: string }
  | { type: "load-settled" }
  | { type: "request-started"; request: "saving" | "running" }
  | { type: "request-settled"; request: "saving" | "running" }
  | { type: "error"; message: string }
  | { type: "status"; message: string }
  | { type: "draft-edited"; field: PolicyDraftField; value: string }
  | { type: "target-chosen"; mode: PolicyTargetMode };

export function initialPolicyPanelState(cached: CachedCleanupPolicy | null): PolicyPanelState {
  return {
    policy: cached?.policy ?? null,
    loading: !cached,
    saving: false,
    running: false,
    status: null,
    error: null,
    targetMode: cached?.targetMode ?? "percent",
    percent: cached?.percent ?? "25",
    reduceGb: cached?.reduceGb ?? "4",
    thresholdGb: cached?.thresholdGb ?? "5",
  };
}

export function policyPanelReducer(state: PolicyPanelState, action: PolicyPanelAction): PolicyPanelState {
  switch (action.type) {
    case "applied":
      return {
        ...state,
        policy: action.drafts.policy,
        thresholdGb: action.drafts.thresholdGb,
        targetMode: action.drafts.targetMode,
        percent: action.drafts.percent,
        reduceGb: action.drafts.reduceGb,
      };
    case "load-started":
      return { ...state, loading: action.showLoading ? true : state.loading, error: null };
    case "load-failed":
      return { ...state, policy: null, error: action.message };
    case "load-settled":
      return { ...state, loading: false };
    case "request-started":
      return { ...state, [action.request]: true, error: null, status: null };
    case "request-settled":
      return { ...state, [action.request]: false };
    case "error":
      return { ...state, error: action.message };
    case "status":
      return { ...state, status: action.message };
    case "draft-edited":
      return { ...state, [action.field]: action.value };
    case "target-chosen":
      return { ...state, targetMode: action.mode };
  }
}
