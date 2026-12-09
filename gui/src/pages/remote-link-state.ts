import type { LinkCandidateView, LinkConfirmHostView, LinkProbeView, RemoteLinkStatusWire } from "../remote-link-api";
import type { TKey } from "../i18n/shared";
import type { LinkActionErrorView } from "./RemoteLinkSheet";
import type { FailedAction, RemoteLinkBusy, RemoteLinkUiState } from "./remote-link-model";

/** States in which the operator is partway through adding a link, so a status read must not reset the page. */
const SETUP_STATES: readonly RemoteLinkUiState[] = ["role-select", "adding-child", "confirming-host", "applying", "joining", "restart-waiting"];
const SHEET_RESET_STATES: readonly RemoteLinkUiState[] = ["failed", "adding-child", "confirming-host", "applying", "joining"];

export interface RemoteLinkState {
  uiState: RemoteLinkUiState;
  status: RemoteLinkStatusWire | null;
  statusError: TKey | null;
  statusAuthorizationFailed: boolean;
  sheetOpen: boolean;
  discovery: "idle" | "loading" | "ready" | "failed";
  candidates: LinkCandidateView[];
  alias: string;
  probe: LinkProbeView | null;
  confirmation: LinkConfirmHostView | null;
  checkedFingerprint: boolean;
  busy: RemoteLinkBusy;
  actionError: LinkActionErrorView | null;
  failedAction: FailedAction | null;
}

export type RemoteLinkAction =
  | { type: "status-loaded"; status: RemoteLinkStatusWire; hasFailedAction: boolean }
  | { type: "status-failed"; error: TKey; authorizationFailed: boolean }
  | { type: "ui-set"; uiState: RemoteLinkUiState }
  | { type: "sheet-opened" }
  | { type: "sheet-closed" }
  | { type: "candidates-loading" }
  | { type: "candidates-loaded"; candidates: LinkCandidateView[] }
  | { type: "candidates-failed"; error: LinkActionErrorView }
  | { type: "probe-started" }
  | { type: "probe-loaded"; probe: LinkProbeView }
  | { type: "confirm-started" }
  | { type: "confirmed"; confirmation: LinkConfirmHostView }
  | { type: "apply-started" }
  | { type: "join-started" }
  | { type: "reconnect-started" }
  /** `failedAction` set also parks the page in its failed state; omit it for a failure the sheet retries itself. */
  | { type: "action-failed"; error: LinkActionErrorView; failedAction?: FailedAction }
  | { type: "action-error-set"; error: LinkActionErrorView | null }
  | { type: "busy-set"; busy: RemoteLinkBusy }
  | { type: "alias-set"; alias: string }
  | { type: "fingerprint-checked"; checked: boolean };

export const INITIAL_REMOTE_LINK_STATE: RemoteLinkState = {
  uiState: "off",
  status: null,
  statusError: null,
  statusAuthorizationFailed: false,
  sheetOpen: false,
  discovery: "idle",
  candidates: [],
  alias: "",
  probe: null,
  confirmation: null,
  checkedFingerprint: false,
  busy: null,
  actionError: null,
  failedAction: null,
};

/** The uiState a fresh status read implies; `current` survives when it only reflects setup in progress. */
function uiStateForStatus(current: RemoteLinkUiState, status: RemoteLinkStatusWire, hasFailedAction: boolean): RemoteLinkUiState {
  if (hasFailedAction) return "failed";
  // A Child shows its own link row; the tunnel state is on that row.
  if (status.role === "child") return "connected";
  if (status.links.length === 0) return SETUP_STATES.includes(current) ? current : "off";
  if (status.links.some(link => link.state === "failed")) return "failed";
  if (status.links.some(link => link.state === "reconnecting")) return "reconnecting";
  if (status.links.some(link => link.state === "connected")) return "connected";
  return current;
}

export function remoteLinkReducer(state: RemoteLinkState, action: RemoteLinkAction): RemoteLinkState {
  switch (action.type) {
    case "status-loaded":
      return {
        ...state,
        status: action.status,
        statusError: null,
        statusAuthorizationFailed: false,
        uiState: uiStateForStatus(state.uiState, action.status, action.hasFailedAction),
      };
    case "status-failed":
      return { ...state, statusError: action.error, statusAuthorizationFailed: action.authorizationFailed };
    case "ui-set":
      return { ...state, uiState: action.uiState };
    case "sheet-opened":
      return { ...state, sheetOpen: true, uiState: "adding-child" };
    case "sheet-closed":
      return {
        ...state,
        sheetOpen: false,
        discovery: "idle",
        candidates: [],
        probe: null,
        confirmation: null,
        checkedFingerprint: false,
        actionError: null,
        failedAction: null,
        busy: null,
        uiState: SHEET_RESET_STATES.includes(state.uiState) ? "adding-child" : state.uiState,
      };
    case "candidates-loading":
      return {
        ...state,
        discovery: "loading",
        candidates: [],
        actionError: null,
        failedAction: null,
        busy: "candidates",
        probe: null,
        confirmation: null,
        checkedFingerprint: false,
      };
    case "candidates-loaded":
      return { ...state, candidates: action.candidates, discovery: "ready" };
    case "candidates-failed":
      return { ...state, discovery: "failed", actionError: action.error };
    case "probe-started":
      return {
        ...state,
        discovery: state.discovery === "failed" ? "idle" : state.discovery,
        busy: "probe",
        actionError: null,
        probe: null,
        confirmation: null,
        checkedFingerprint: false,
        failedAction: null,
        uiState: "adding-child",
      };
    case "probe-loaded":
      return { ...state, probe: action.probe };
    case "confirm-started":
      return { ...state, busy: "confirm", actionError: null };
    case "confirmed":
      return { ...state, confirmation: action.confirmation };
    case "apply-started":
      return { ...state, busy: "apply", actionError: null, failedAction: null, uiState: "applying" };
    case "join-started":
      return { ...state, busy: "join", actionError: null, failedAction: null, uiState: "joining" };
    case "reconnect-started":
      return { ...state, busy: "reconnect", actionError: null };
    case "action-failed":
      return action.failedAction
        ? { ...state, actionError: action.error, failedAction: action.failedAction, uiState: "failed" }
        : { ...state, actionError: action.error };
    case "action-error-set":
      return { ...state, actionError: action.error };
    case "busy-set":
      return { ...state, busy: action.busy };
    case "alias-set":
      return { ...state, alias: action.alias };
    case "fingerprint-checked":
      return { ...state, checkedFingerprint: action.checked };
  }
}
