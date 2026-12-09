import type { CodexCliUpdateJobView, CodexCliUpdatePlanView } from "../codex-cli-update-api";

export type ApplyFailure = { code: string; retryable: boolean };
export type PollFailure = "job_not_found" | "job_state_unavailable";

export interface CodexCliUpdateState {
  checking: boolean;
  plan: CodexCliUpdatePlanView | null;
  planError: string | null;
  confirmed: boolean;
  applying: boolean;
  job: CodexCliUpdateJobView | null;
  applyFailure: ApplyFailure | null;
  pollFailure: PollFailure | null;
  pairing: boolean;
}

export const INITIAL_CODEX_CLI_UPDATE_STATE: CodexCliUpdateState = {
  checking: false,
  plan: null,
  planError: null,
  confirmed: false,
  applying: false,
  job: null,
  applyFailure: null,
  pollFailure: null,
  pairing: false,
};

export type CodexCliUpdateAction =
  | { type: "checkStarted" }
  | { type: "planLoaded"; plan: CodexCliUpdatePlanView }
  | { type: "planFailed"; code: string }
  | { type: "checkFinished" }
  | { type: "confirmationSet"; confirmed: boolean }
  | { type: "applyStarted" }
  | { type: "applyRefused"; failure: ApplyFailure }
  | { type: "jobAdmitted"; job: CodexCliUpdateJobView }
  | { type: "jobPolled"; job: CodexCliUpdateJobView }
  | { type: "pollFailed"; failure: PollFailure }
  | { type: "applyFailed"; failure: ApplyFailure; pairing: boolean }
  | { type: "pairingCommitted" };

export function codexCliUpdateReducer(state: CodexCliUpdateState, action: CodexCliUpdateAction): CodexCliUpdateState {
  switch (action.type) {
    case "checkStarted":
      return { ...INITIAL_CODEX_CLI_UPDATE_STATE, checking: true };
    case "planLoaded":
      return { ...state, plan: action.plan };
    case "planFailed":
      return { ...state, planError: action.code };
    case "checkFinished":
      return { ...state, checking: false };
    case "confirmationSet":
      return { ...state, confirmed: action.confirmed };
    case "applyStarted":
      return { ...state, applying: true, applyFailure: null };
    case "applyRefused":
      return { ...state, applyFailure: action.failure };
    case "jobAdmitted":
      return { ...state, job: action.job, applying: false };
    case "jobPolled":
      return { ...state, job: action.job };
    case "pollFailed":
      return { ...state, pollFailure: action.failure };
    case "applyFailed":
      return { ...state, applyFailure: action.failure, pairing: action.pairing ? true : state.pairing, applying: false };
    case "pairingCommitted":
      return { ...state, pairing: false, applyFailure: null, confirmed: false };
  }
}
