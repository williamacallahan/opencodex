import type { CompatibilityAction } from "../desktop-compatibility-api";

export interface CompatibilityPanelState {
  needsRefresh: boolean;
  mutating: boolean;
  actionError: string | null;
  done: boolean;
  choice: CompatibilityAction | null;
  acknowledged: boolean;
  authorizationCurrent: boolean;
  pairingStarted: boolean;
}

export const INITIAL_COMPATIBILITY_PANEL_STATE: CompatibilityPanelState = {
  needsRefresh: false,
  mutating: false,
  actionError: null,
  done: false,
  choice: null,
  acknowledged: false,
  authorizationCurrent: true,
  pairingStarted: false,
};

export type CompatibilityPanelAction =
  | { type: "sessionExpired" }
  | { type: "executeStarted" }
  | { type: "executeSucceeded"; done: boolean }
  | { type: "executeFailed"; code: string }
  | { type: "executeSettled" }
  | { type: "pairingStarted" }
  | { type: "pairingCommitted" }
  | { type: "choiceMade"; choice: CompatibilityAction }
  | { type: "choiceCleared" }
  | { type: "acknowledgedSet"; acknowledged: boolean };

export function compatibilityPanelReducer(state: CompatibilityPanelState, action: CompatibilityPanelAction): CompatibilityPanelState {
  switch (action.type) {
    case "sessionExpired":
      return { ...state, mutating: false, authorizationCurrent: false, needsRefresh: true, choice: null, acknowledged: false, done: false };
    case "executeStarted":
      return { ...state, mutating: true, actionError: null, done: false, needsRefresh: true };
    case "executeSucceeded":
      return { ...state, needsRefresh: false, authorizationCurrent: true, done: action.done, choice: null, acknowledged: false };
    case "executeFailed":
      return { ...state, actionError: action.code, choice: null, acknowledged: false };
    case "executeSettled":
      return { ...state, mutating: false };
    case "pairingStarted":
      return { ...state, pairingStarted: true, choice: null, acknowledged: false, done: false };
    case "pairingCommitted":
      return { ...state, pairingStarted: false };
    case "choiceMade":
      return { ...state, choice: action.choice, acknowledged: false, done: false };
    case "choiceCleared":
      return { ...state, choice: null, acknowledged: false };
    case "acknowledgedSet":
      return { ...state, acknowledged: action.acknowledged };
  }
}
