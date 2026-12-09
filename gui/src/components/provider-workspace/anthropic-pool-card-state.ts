import {
  DEFAULT_ACCOUNT_POOL_STICKY_LIMIT,
  type AccountPoolQuotaWindow,
  type AccountPoolStrategy,
} from "../../account-pool-strategy";

export const QUOTA_WINDOW_LABEL_KEYS = {
  "five-hour": "accountPool.quotaWindowFiveHour",
  weekly: "accountPool.quotaWindowWeekly",
  "max-utilization": "accountPool.quotaWindowMaxUtilization",
} as const;

export type PoolState = {
  enabled: boolean;
  threshold: number;
  strategy: AccountPoolStrategy;
  stickyLimit: number;
  quotaWindow: AccountPoolQuotaWindow;
  nativeMessages: boolean;
};

/** Everything the pool card shows or edits; its transitions change several fields together. */
export type PoolCardState = {
  state: PoolState | null;
  draft: string;
  stickyDraft: string;
  saving: boolean;
  error: string | null;
  loadError: boolean;
  warning: boolean;
  reloadRequired: boolean;
  reloadVersion: number;
  reloading: boolean;
};

export type PoolCardAction =
  | { type: "loaded"; state: PoolState }
  | { type: "loadFailed" }
  | { type: "saveStarted" }
  | { type: "saved"; state: PoolState; warning: boolean }
  | { type: "saveStateUnknown" }
  | { type: "saveFailed"; message: string; previous: PoolState | null }
  | { type: "saveSettled" }
  | { type: "draftChanged"; value: string }
  | { type: "stickyDraftChanged"; value: string }
  | { type: "thresholdRejected"; threshold: number; message: string }
  | { type: "stickyRejected"; stickyLimit: number; message: string }
  | { type: "stickyAccepted"; stickyLimit: number }
  | { type: "reloadRequested" };

export const INITIAL_POOL_CARD_STATE: PoolCardState = {
  state: null,
  draft: "80",
  stickyDraft: String(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT),
  saving: false,
  error: null,
  loadError: false,
  warning: false,
  reloadRequired: false,
  reloadVersion: 0,
  reloading: false,
};

export function poolCardReducer(current: PoolCardState, action: PoolCardAction): PoolCardState {
  switch (action.type) {
    case "loaded":
      return {
        ...current,
        state: action.state,
        draft: String(action.state.threshold),
        stickyDraft: String(action.state.stickyLimit),
        loadError: false,
        reloadRequired: false,
        error: null,
        warning: false,
        reloading: false,
      };
    case "loadFailed":
      return { ...current, loadError: true, reloading: false };
    case "saveStarted":
      return { ...current, saving: true, error: null, warning: false };
    case "saved":
      return {
        ...current,
        state: action.state,
        draft: String(action.state.threshold),
        stickyDraft: String(action.state.stickyLimit),
        warning: action.warning,
      };
    case "saveStateUnknown":
      return { ...current, state: null, reloadRequired: true, loadError: false, error: null };
    case "saveFailed":
      return action.previous
        ? {
            ...current,
            error: action.message,
            state: action.previous,
            draft: String(action.previous.threshold),
            stickyDraft: String(action.previous.stickyLimit),
          }
        : { ...current, error: action.message };
    case "saveSettled":
      return { ...current, saving: false };
    case "draftChanged":
      return { ...current, draft: action.value };
    case "stickyDraftChanged":
      return { ...current, stickyDraft: action.value };
    case "thresholdRejected":
      return { ...current, draft: String(action.threshold), error: action.message };
    case "stickyRejected":
      return { ...current, stickyDraft: String(action.stickyLimit), error: action.message };
    case "stickyAccepted":
      return { ...current, stickyDraft: String(action.stickyLimit) };
    case "reloadRequested":
      return { ...current, loadError: false, reloading: true, reloadVersion: current.reloadVersion + 1 };
  }
}
