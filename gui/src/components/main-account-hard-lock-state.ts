/** The save lifecycle of the main-account hard lock switch: one transition per action. */
export type HardLockSaveState = {
  saving: boolean;
  saveError: boolean;
  refreshError: boolean;
  saved: boolean | null;
  confirming: boolean;
};

export type HardLockSaveAction =
  | { type: "saveStarted" }
  | { type: "saveAcknowledged"; saved: boolean }
  | { type: "saveFailed" }
  | { type: "saveSettled" }
  | { type: "busyStarted" }
  | { type: "busyEnded" }
  | { type: "readAccepted" }
  | { type: "refreshChecked"; failed: boolean }
  | { type: "confirmOpened" }
  | { type: "confirmDismissed" };

export const INITIAL_HARD_LOCK_SAVE_STATE: HardLockSaveState = {
  saving: false,
  saveError: false,
  refreshError: false,
  saved: null,
  confirming: false,
};

export function hardLockSaveReducer(state: HardLockSaveState, action: HardLockSaveAction): HardLockSaveState {
  switch (action.type) {
    case "saveStarted":
      return { ...state, saving: true, saveError: false, refreshError: false, saved: null };
    case "saveAcknowledged":
      return { ...state, saved: action.saved };
    case "saveFailed":
      return { ...state, saveError: true };
    case "saveSettled":
      return { ...state, saving: false, confirming: false };
    case "busyStarted":
      return { ...state, saving: true };
    case "busyEnded":
      return { ...state, saving: false };
    case "readAccepted":
      return { ...state, saved: null };
    case "refreshChecked":
      return { ...state, refreshError: action.failed };
    case "confirmOpened":
      return { ...state, confirming: true };
    case "confirmDismissed":
      return { ...state, confirming: false };
  }
}
