import type { IntegrationMutationPlan } from "./integration-api";

export interface BoundRestorePlan {
  plan: IntegrationMutationPlan;
  confirmDrift: boolean;
}

export interface RestoreDialogState {
  boundPlan: BoundRestorePlan | null;
  stale: boolean;
  pending: boolean;
  previewFailure: string | null;
  mutationFailure: string | null;
}

export const INITIAL_RESTORE_DIALOG_STATE: RestoreDialogState = {
  boundPlan: null,
  stale: false,
  pending: false,
  previewFailure: null,
  mutationFailure: null,
};

export type RestoreDialogAction =
  | { type: "previewStarted" }
  | { type: "planLoaded"; bound: BoundRestorePlan }
  | { type: "stalePlanRebound"; bound: BoundRestorePlan }
  | { type: "previewFailed"; message: string }
  | { type: "restoreStarted" }
  | { type: "restoreFailed"; message: string }
  | { type: "restoreSettled" };

export function restoreDialogReducer(state: RestoreDialogState, action: RestoreDialogAction): RestoreDialogState {
  switch (action.type) {
    case "previewStarted":
      return { ...state, previewFailure: null, mutationFailure: null, boundPlan: null, stale: false };
    case "planLoaded":
      return { ...state, boundPlan: action.bound };
    case "stalePlanRebound":
      return { ...state, boundPlan: action.bound, stale: true };
    case "previewFailed":
      return { ...state, previewFailure: action.message };
    case "restoreStarted":
      return { ...state, pending: true, mutationFailure: null };
    case "restoreFailed":
      return { ...state, mutationFailure: action.message };
    case "restoreSettled":
      return { ...state, pending: false };
  }
}
