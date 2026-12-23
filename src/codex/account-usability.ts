import { isCodexAccountGenerationLive, readCodexAccountRecord } from "./account-store";
import type { CodexLocalRefusalCode } from "./local-refusal";
import { isAccountNeedsReauth } from "./account-runtime-state";
import {
  MAIN_CODEX_ACCOUNT_ID,
  getMainAccountCredentialStatus,
  isMainAccountTokenLive,
} from "./main-account";
import { hasLegacyMainCodexPoolAccount, isSelectableCodexPoolAccount } from "./account-id";
import type { OcxConfig } from "../types";
import { isNativeMainTrafficBlocked } from "./native-profile-startup";
import { isMainAccountHardLocked } from "./main-account-hard-lock";
import { configuredCodexMainDuplicate } from "./collision-identity";
import { isPassiveRead } from "../lib/passive-read";

export interface CodexAccountUsabilityOptions {
  /** Request-local capacity tier chosen by the automatic Luna fallback planner. */
  poolCapacity?: "included" | "reserve";
  /** Route using cached runtime state only; the caller must reject selected main before auth. */
  nativeMainSelectionOnly?: boolean;
  /** Liveness override; ownership/read fences independently control physical credential reads. */
  isMainAccountTokenLive?: typeof isMainAccountTokenLive;
  /** Confirmed account ids for an account-gated model; omitted for ordinary native models. */
  modelEligibleAccountIds?: ReadonlySet<string>;
  /**
   * Accounts whose own confirmed roster definitively omits the requested model (#4768).
   *
   * Deliberately NOT read by this module. `modelEligibleAccountIds` is an eligibility boundary and
   * produces `model_not_entitled`; this is an ORDERING preference applied once, in
   * `getEligiblePoolAccounts`, and dropped whenever honouring it would leave no candidate. Reading
   * it here would turn a preference into a refusal and re-create the fail-closed behaviour the
   * flagships were deliberately taken out of.
   */
  deniedModelAccountIds?: ReadonlySet<string>;
  /**
   * This request's conversation carries live uploaded-file references (#4778).
   *
   * Also not read by this module, and for the same reason: it is a retention preference, never an
   * eligibility boundary. Uploaded files are scoped to the account that issued them, so moving
   * such a conversation orphans the reference and every later turn is refused with
   * `409 account_change_file_scope` -- the reference stays in history, so the conversation is
   * effectively dead. Retention makes that refusal rarer; it can never replace it, because an
   * account can always become unable to serve.
   */
  retainAccountForUploadedFiles?: boolean;
  /**
   * Main is live for this request only because the request carries its own main bearer (#5019).
   *
   * Main may then win this request's selection, but that credential belongs to the request, not
   * to the Pool: selecting it must never be written back as the shared active account. Persisting
   * it made every later request -- including one whose caller identity is unreadable, or one that
   * owns the cooled subscription -- follow a main the operator never chose.
   */
  requestOwnedMainCredential?: boolean;
  /**
   * The caller named this account explicitly (an account-qualified route). Explicit selectors are
   * an operator choice outside the pool-only policy; every automatic path omits this, so a path
   * that forgets it still keeps native main out of Pool rotation.
   */
  explicitAccountSelector?: boolean;
}

/**
 * Why an account was refused, in the order the checks run. This is the attribution half of
 * selection: an operator whose model quietly disappeared needs to know that one account fell out
 * and why, not merely that the pool got smaller (#4212).
 */
const CODEX_ACCOUNT_UNUSABLE_REASONS = {
  model_not_entitled: true, pool_only: true, main_hard_locked: true, main_traffic_blocked: true,
  legacy_pool_sentinel: true, needs_reauth: true, main_credential_unavailable: true,
  not_in_pool: true, missing_credential: true, deleted: true, validation_pending: true, duplicate_main: true,
};
export type CodexAccountUnusableReason = keyof typeof CODEX_ACCOUNT_UNUSABLE_REASONS;

export function isKnownCodexAccountUnusableReason(value: unknown): value is CodexAccountUnusableReason {
  return typeof value === "string" && Object.hasOwn(CODEX_ACCOUNT_UNUSABLE_REASONS, value);
}

/** `codexPool.poolOnly` (#7410): automatic Pool resolution never serves native main. */
export function codexPoolOnlyExcludesMain(config: Pick<OcxConfig, "codexPool"> | undefined): boolean {
  return config?.codexPool?.poolOnly === true;
}

/**
 * The single source of truth for both selection and its explanation. `isCodexAccountUsable()` is
 * this function's boolean projection rather than a parallel copy of the same branches, so a reason
 * can never claim an account is fine while routing drops it, or name a cause routing did not use.
 */
export function codexAccountUnusableReason(
  config: OcxConfig,
  accountId: string,
  options: CodexAccountUsabilityOptions = {},
): CodexAccountUnusableReason | undefined {
  if (options.modelEligibleAccountIds && !options.modelEligibleAccountIds.has(accountId)) {
    return "model_not_entitled";
  }
  if (accountId === MAIN_CODEX_ACCOUNT_ID) {
    if (codexPoolOnlyExcludesMain(config) && options.explicitAccountSelector !== true) return "pool_only";
    if (isMainAccountHardLocked(config)) return "main_hard_locked";
    // Startup recovery owns the physical auth/vault boundary. Never parse or select
    // native __main__ while an encrypted switch journal is pending or inconclusive.
    if (!options.nativeMainSelectionOnly && isNativeMainTrafficBlocked()) return "main_traffic_blocked";
    // A legacy pool row with the sentinel makes an active `__main__` ambiguous.
    // Fail closed until the authenticated compatibility-delete path removes it.
    if (hasLegacyMainCodexPoolAccount(config.codexAccounts)) return "legacy_pool_sentinel";
    // These scopes cannot consume physical stored-main state, even indirectly through an
    // ordinary quarantine plus hasMainAccountRefreshGrant(). Caller liveness is request-owned.
    if (options.nativeMainSelectionOnly) return undefined;
    if (options.requestOwnedMainCredential) {
      return options.isMainAccountTokenLive?.() === false ? "main_credential_unavailable" : undefined;
    }
    return mainCredentialUnusableReason(options);
  }
  const exists = (config.codexAccounts ?? [])
    .some(account => isSelectableCodexPoolAccount(account) && account.id === accountId);
  if (!exists) return "not_in_pool";
  if (isAccountNeedsReauth(accountId)) return "needs_reauth";
  const record = readCodexAccountRecord(accountId);
  if (!record?.credential) return "missing_credential";
  if (record.deletedAt != null) return "deleted";
  if (record.codexValidationPending) return "validation_pending";
  if (isCodexMainDuplicateExcluded(config, accountId, options)) return "duplicate_main";
  return undefined;
}

/** Whether the native main login itself can serve, apart from routing policy such as hard locks. */
function mainCredentialUnusableReason(
  options: CodexAccountUsabilityOptions,
): "needs_reauth" | "main_credential_unavailable" | undefined {
  const credential = getMainAccountCredentialStatus();
  if (credential.refreshGrantRejected) return "needs_reauth";
  if (isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID) && !credential.hasRefreshGrant) return "needs_reauth";
  // Main account: a refresh grant is enough to route; materialization refreshes before I/O.
  const mainLive = options.isMainAccountTokenLive
    ? options.isMainAccountTokenLive()
    : credential.usable;
  return mainLive ? undefined : "main_credential_unavailable";
}

/**
 * A stored Pool copy of the native main login is excluded only while that login can serve, because
 * only then would the copy drain main's quota under another name (#7398). With main logged out or
 * refused, the copy is the one working route to that subscription. A main hard lock keeps the
 * exclusion: the copy shares main's quota, so serving it would defeat the lock.
 *
 * `gpt-reserve` (poolCapacity "reserve") is exempt from every exclusion: it spends neither included
 * quota nor credits, so a hard-locked or live-main duplicate seat can still be probed for Reserve.
 */
export function isCodexMainDuplicateExcluded(
  config: OcxConfig,
  accountId: string,
  options: CodexAccountUsabilityOptions = {},
): boolean {
  if (!configuredCodexMainDuplicate(config, accountId)) return false;
  if (options.poolCapacity === "reserve") return false;
  if (isMainAccountHardLocked(config)) return true;
  // These scopes must not read physical stored-main state, so they keep the exclusion.
  if (options.nativeMainSelectionOnly || options.requestOwnedMainCredential
    || isNativeMainTrafficBlocked() || isPassiveRead()) return true;
  return mainCredentialUnusableReason(options) === undefined;
}

export function isCodexAccountUsable(
  config: OcxConfig,
  accountId: string,
  options: CodexAccountUsabilityOptions = {},
): boolean {
  return codexAccountUnusableReason(config, accountId, options) === undefined;
}

/**
 * The closed refusal for a seat that was selected but cannot serve at the final check, or undefined when
 * it can. Pass the same options that selected it (a Reserve turn passes `poolCapacity: "reserve"`), so a
 * duplicate-of-main seat that Reserve made eligible is not refused for the exclusion Reserve waives.
 * `generation` is the credential generation the turn was materialized from; omit it for a main-pool seat.
 */
export function codexAccountRefusal(
  config: OcxConfig,
  accountId: string,
  options?: CodexAccountUsabilityOptions,
  generation?: number,
): CodexLocalRefusalCode | undefined {
  const reason = codexAccountUnusableReason(config, accountId, options);
  if (reason === undefined) {
    return generation === undefined || isCodexAccountGenerationLive(accountId, generation) ? undefined : "selected-account-credential-changed";
  }
  switch (reason) {
    case "needs_reauth": return "needs-reauthentication";
    case "validation_pending": return "validation-pending";
    case "duplicate_main": return "main-duplicate-excluded";
    case "pool_only": return "pool-only-excludes-main";
    case "main_credential_unavailable": return "main-credential-missing";
    case "model_not_entitled":
    case "main_hard_locked":
    case "main_traffic_blocked":
    case "legacy_pool_sentinel":
    case "not_in_pool":
    case "missing_credential":
    case "deleted": return "selected-account-unavailable";
  }
}
