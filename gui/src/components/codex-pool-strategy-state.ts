import { DEFAULT_ACCOUNT_POOL_STICKY_LIMIT, DEFAULT_ACCOUNT_POOL_STRATEGY, type AccountPoolStrategy } from "../account-pool-strategy";

/** What the Codex pool strategy card shows; the committed sticky limit lives beside it in a ref. */
export type PoolStrategyState = {
  strategy: AccountPoolStrategy;
  stickyDraft: string;
  serverThreshold: number | undefined;
  hydrated: boolean;
  loadError: boolean;
  error: string | null;
  saving: boolean;
};

export type PoolStrategyAction =
  | { type: "serverApplied"; strategy: AccountPoolStrategy; stickyLimit: number; threshold: number | undefined }
  | { type: "loadFailed" }
  | { type: "saveStarted"; strategy: AccountPoolStrategy | undefined; stickyLimit: number | undefined }
  | { type: "saveAcknowledged"; strategy: AccountPoolStrategy; stickyLimit: number }
  | { type: "saveRejected"; message: string; strategy: AccountPoolStrategy; stickyLimit: number }
  | { type: "saveSettled" }
  | { type: "stickyDraftEdited"; draft: string }
  | { type: "stickyDraftInvalid"; restored: number; message: string }
  | { type: "stickyDraftUnchanged"; parsed: number };

// Seed defaults immediately — never gate the control chrome on a network round-trip.
export const INITIAL_POOL_STRATEGY_STATE: PoolStrategyState = {
  strategy: DEFAULT_ACCOUNT_POOL_STRATEGY,
  stickyDraft: String(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT),
  serverThreshold: undefined,
  hydrated: false,
  loadError: false,
  error: null,
  saving: false,
};

export function poolStrategyReducer(state: PoolStrategyState, action: PoolStrategyAction): PoolStrategyState {
  switch (action.type) {
    case "serverApplied":
      return {
        ...state,
        serverThreshold: action.threshold ?? state.serverThreshold,
        strategy: action.strategy,
        stickyDraft: String(action.stickyLimit),
        hydrated: true,
        loadError: false,
        error: null,
      };
    case "loadFailed":
      return { ...state, loadError: true };
    case "saveStarted":
      return {
        ...state,
        strategy: action.strategy ?? state.strategy,
        stickyDraft: action.stickyLimit === undefined ? state.stickyDraft : String(action.stickyLimit),
        saving: true,
        error: null,
      };
    case "saveAcknowledged":
      return { ...state, strategy: action.strategy, stickyDraft: String(action.stickyLimit), hydrated: true };
    case "saveRejected":
      return { ...state, error: action.message, strategy: action.strategy, stickyDraft: String(action.stickyLimit) };
    case "saveSettled":
      return { ...state, saving: false };
    case "stickyDraftEdited":
      return { ...state, stickyDraft: action.draft };
    case "stickyDraftInvalid":
      return { ...state, stickyDraft: String(action.restored), error: action.message };
    case "stickyDraftUnchanged":
      return { ...state, stickyDraft: String(action.parsed) };
  }
}
