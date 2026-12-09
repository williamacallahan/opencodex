import type { DisclosureResetReason } from "../../use-key-disclosure";

/** What the key table shows about revealed values, copy feedback, and a refused reveal. */
export interface KeyRevealState {
  revealed: Record<string, string>;
  pendingId: string | null;
  failedId: string | null;
  /** A refused row offers pairing; success still needs a fresh reveal click. */
  deniedId: string | null;
  copiedId: string | null;
  copyFailedId: string | null;
}

export type KeyRevealAction =
  | { type: "clear"; reason: DisclosureResetReason; interrupted: string | null }
  | { type: "revealRequested" }
  | { type: "hide"; id: string }
  | { type: "revealPending"; id: string }
  | { type: "revealed"; id: string; key: string }
  | { type: "denied"; id: string }
  | { type: "failed"; id: string }
  | { type: "revealSettled" }
  | { type: "denialCleared" }
  | { type: "copyRequested" }
  | { type: "copied"; id: string }
  | { type: "copyExpired"; id: string }
  | { type: "copyFailed"; id: string };

export const INITIAL_KEY_REVEAL_STATE: KeyRevealState = {
  revealed: {},
  pendingId: null,
  failedId: null,
  deniedId: null,
  copiedId: null,
  copyFailedId: null,
};

function without(revealed: Record<string, string>, id: string): Record<string, string> {
  const { [id]: _removed, ...rest } = revealed;
  return rest;
}

export function keyRevealReducer(state: KeyRevealState, action: KeyRevealAction): KeyRevealState {
  switch (action.type) {
    case "clear":
      return {
        revealed: {},
        pendingId: null,
        failedId: null,
        deniedId: action.reason === "session" ? action.interrupted ?? state.deniedId : action.reason === "pairing" ? state.deniedId : null,
        copiedId: null,
        copyFailedId: null,
      };
    case "revealRequested": return { ...state, failedId: null, deniedId: null };
    case "hide": return { ...state, revealed: without(state.revealed, action.id) };
    case "revealPending": return { ...state, pendingId: action.id };
    case "revealed": return { ...state, revealed: { ...state.revealed, [action.id]: action.key } };
    case "denied": return { ...state, deniedId: action.id };
    case "failed": return { ...state, failedId: action.id };
    case "revealSettled": return { ...state, pendingId: null };
    case "denialCleared": return { ...state, deniedId: null };
    case "copyRequested": return { ...state, copyFailedId: null };
    case "copied": return { ...state, copiedId: action.id };
    case "copyExpired": return state.copiedId === action.id ? { ...state, copiedId: null } : state;
    case "copyFailed": return { ...state, copiedId: state.copiedId === action.id ? null : state.copiedId, copyFailedId: action.id };
  }
}
