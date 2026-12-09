import { LinkApiError, type LinkCandidateView, type LinkErrorCode, type LinkJoinDenied, type LinkProbeView, type LinkWireState } from "../remote-link-api";
import type { TKey } from "../i18n/shared";
import type { LinkActionErrorView } from "./RemoteLinkSheet";

export type RemoteLinkRole = "home" | "child";
export type RemoteLinkUiState = "off" | "role-select" | "adding-child" | "confirming-host" | "applying" | "joining" | "restart-waiting" | "connected" | "reconnecting" | "failed";


export const STATUS_LABEL: Record<LinkWireState, TKey> = {
  connecting: "remoteLink.status.connecting",
  connected: "remoteLink.status.connected",
  reconnecting: "remoteLink.status.reconnecting",
  failed: "remoteLink.status.failed",
  idle: "remoteLink.status.idle",
};
export const ERROR_TKEY: Record<LinkErrorCode, TKey> = {
  admission_failed: "remoteLink.error.admission_failed",
  admission_timeout: "remoteLink.error.admission_timeout",
  child_external_provider_conflict: "remoteLink.error.child_external_provider_conflict",
  child_port_busy: "remoteLink.error.child_port_busy",
  compensation_failed: "remoteLink.error.compensation_failed",
  fingerprint_failed: "remoteLink.error.fingerprint_failed",
  forbidden: "remoteLink.error.forbidden",
  host_confirmation_expired: "remoteLink.error.host_confirmation_expired",
  host_fingerprint_mismatch: "remoteLink.error.host_fingerprint_mismatch",
  host_not_confirmed: "remoteLink.error.host_not_confirmed",
  invalid_alias: "remoteLink.error.invalid_alias",
  invalid_body: "remoteLink.error.invalid_body",
  invalid_job_id: "remoteLink.error.invalid_job_id",
  invalid_link_id: "remoteLink.error.invalid_link_id",
  join_connect_failed: "remoteLink.error.join_connect_failed",
  join_in_progress: "remoteLink.error.join_in_progress",
  join_issue_failed: "remoteLink.error.join_issue_failed",
  join_port_failed: "remoteLink.error.join_port_failed",
  join_port_mismatch: "remoteLink.error.join_port_mismatch",
  join_restart_failed: "remoteLink.error.join_restart_failed",
  join_rollback_failed: "remoteLink.error.join_rollback_failed",
  join_tunnel_failed: "remoteLink.error.join_tunnel_failed",
  job_not_found: "remoteLink.error.job_not_found",
  key_issue_failed: "remoteLink.error.key_issue_failed",
  key_revoke_failed: "remoteLink.error.key_revoke_failed",
  link_apply_failed: "remoteLink.error.link_apply_failed",
  link_exists: "remoteLink.error.link_exists",
  link_not_found: "remoteLink.error.link_not_found",
  link_not_home_initiated: "remoteLink.error.link_not_home_initiated",
  link_operation_in_progress: "remoteLink.error.link_operation_in_progress",
  link_remove_failed: "remoteLink.error.link_remove_failed",
  link_unavailable: "remoteLink.error.link_unavailable",
  listener_unavailable: "remoteLink.error.listener_unavailable",
  no_eligible_links: "remoteLink.error.no_eligible_links",
  policy_write_failed: "remoteLink.error.policy_write_failed",
  probe_failed: "remoteLink.error.probe_failed",
  purge_unsupported: "remoteLink.error.purge_unsupported",
  remote_connect_failed: "remoteLink.error.remote_connect_failed",
  remote_disconnect_failed: "remoteLink.error.remote_disconnect_failed",
  remote_ocx_missing: "remoteLink.error.remote_ocx_missing",
  remote_ocx_outdated: "remoteLink.error.remote_ocx_outdated",
  remote_ocx_unrecognized: "remoteLink.error.remote_ocx_unrecognized",
  remote_plant_failed: "remoteLink.error.remote_plant_failed",
  remote_plant_timeout: "remoteLink.error.remote_plant_timeout",
  remote_plant_unavailable: "remoteLink.error.remote_plant_unavailable",
  remote_port_failed: "remoteLink.error.remote_port_failed",
  runtime_role_client: "remoteLink.error.runtime_role_client",
  standalone_required: "remoteLink.error.standalone_required",
  tailscale_session_refused: "remoteLink.error.tailscale_session_refused",
  version_probe_failed: "remoteLink.error.version_probe_failed",
};
export const REASON_TKEY: Record<string, TKey> = {
  auth: "remoteLink.reason.auth",
  hostkey: "remoteLink.reason.hostkey",
  forward: "remoteLink.reason.forward",
  timeout: "remoteLink.reason.timeout",
  bind: "remoteLink.reason.bind",
  persist: "remoteLink.reason.persist",
  compensation_failed: "remoteLink.reason.compensation_failed",
  "stale tunnel may hold the port": "remoteLink.reason.staleTunnel",
};
export const JOIN_DENIED_TKEY: Record<LinkJoinDenied, TKey> = {
  pairing_required: "remoteLink.joinDenied.pairing_required",
  standalone_required: "remoteLink.childDisabled",
  join_port_mismatch: "remoteLink.error.join_port_mismatch",
};

export type FailedAction = { phase: "probe" | "apply" | "join"; alias: string };
export type LinkAttempt = { controller: AbortController; sequence: number };

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null; }
function nonEmpty(value: unknown): value is string { return typeof value === "string" && value.length > 0; }

export function parseCandidates(value: unknown): LinkCandidateView[] {
  if (!isRecord(value) || !Array.isArray(value.candidates)) throw new Error("invalid candidates");
  return value.candidates.map(candidate => {
    if (!isRecord(candidate) || !nonEmpty(candidate.alias) || !nonEmpty(candidate.source)) throw new Error("invalid candidate");
    return { alias: candidate.alias, source: candidate.source };
  });
}

export function parseProbe(value: unknown): LinkProbeView {
  if (!isRecord(value) || !nonEmpty(value.alias) || !nonEmpty(value.fingerprint) || !nonEmpty(value.keyType)) throw new Error("invalid probe");
  return { alias: value.alias, fingerprint: value.fingerprint, keyType: value.keyType };
}

export function errorKey(error: unknown): TKey {
  if (error instanceof LinkApiError && error.code in ERROR_TKEY) return ERROR_TKEY[error.code as LinkErrorCode];
  return "remoteLink.error.generic";
}

/** Whether a Child applied the Home's current Codex settings; null when either digest is unknown. */
export function paritySynced(homeDigest: string | null, childDigest: string | null): boolean | null {
  return homeDigest !== null && childDigest !== null ? homeDigest === childDigest : null;
}

export function linkActionError(error: unknown): LinkActionErrorView { return { key: errorKey(error), hint: error instanceof LinkApiError ? error.hint : null }; }


export type RemoteLinkBusy = "candidates" | "probe" | "confirm" | "apply" | "join" | "remove" | "reconnect" | null;
