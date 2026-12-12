import { CodexTurnStateOwnerUnavailableError } from "../turn-state-handles";
import { applyReplayRefusalClientHeaders, markResponseNonReplayable } from "../../lib/upstream-retry";
import { markProxyError } from "../../lib/client-error-body";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { formatErrorResponse } from "../../bridge";
import {
  CodexAccountCooldownError, CodexMainAccountHardLockError, CodexMainAccountCreditsOffError, CodexPoolAccountCreditsOffError, CodexReserveUnavailableError, CodexRecoveryWithheldError,
  codexMainProfileDrainingResponse,
  cooldownErrorResponse,
  CodexAuthContextError,
  CodexDirectAuthenticationError,
  CodexMainProfileDrainingError,
  CodexMainSubstitutionUnavailableError,
  CodexModelAvailabilityError,
  CodexPoolAuthenticationError,
  CodexThreadAffinityExpiredError,
  shouldMarkAccountNeedsReauthForCodexAuthFailure,
} from "../../codex/auth-context";
import { TokenRefreshError } from "../../codex/account-store";
import {
  MAIN_CODEX_ACCOUNT_ID,
  MainAccountTokenRefreshError,
  MainAuthJsonChangedDuringRefreshError,
} from "../../codex/main-account";
import { NativeProfileError } from "../../codex/native-profile-types";
import { markCodexLocalRefusal, type CodexLocalRefusalCode } from "../../codex/local-refusal";
import { markCodexAccountCooldownResponse, markIssuerCapacityRefusal, markUnavailableTurnOwner } from "../../codex/account-cooldown-response";

export function unavailableCodexTurnOwnerResponse(): Response {
  const refusal = markProxyError(formatErrorResponse(409, "invalid_request_error", new CodexTurnStateOwnerUnavailableError().message
    + " Resend the full conversation without the old turn-state reference, or start a new conversation if its history is unavailable."));
  applyReplayRefusalClientHeaders(refusal.headers);
  markResponseNonReplayable(refusal);
  return markUnavailableTurnOwner(refusal);
}

/** The turn state is usable, but the only target it can resume is metered and the combo has not opted in. Marked as an unavailable turn owner so fallback and fresh-turn rebuild routing match the unmarked-message behavior. */
export function meteredConsentRequiredResponse(comboId: string): Response {
  const refusal = markProxyError(formatErrorResponse(409, "invalid_request_error",
    `The ${comboId} combo's metered target needs allowMeteredTargets consent before it can serve this send; nothing was sent to it.`));
  applyReplayRefusalClientHeaders(refusal.headers);
  markResponseNonReplayable(refusal);
  return markUnavailableTurnOwner(refusal);
}

export interface CodexAuthContextErrorResponseOptions {
  accountSelector?: string;
  now: number;
}

export function codexModelAvailabilityErrorResponse(error: CodexModelAvailabilityError): Response {
  if (error.reason === "temporarily_unavailable") {
    const response = markCodexLocalRefusal(markProxyError(formatErrorResponse(429, "rate_limit_error", error.message), "model_availability"), error.refusal);
    return error.ownerQuotaHeld ? markIssuerCapacityRefusal(response) : response;
  }
  return markCodexLocalRefusal(markProxyError(formatErrorResponse(400, "invalid_request_error", error.message), "model_availability"), error.refusal);
}

/** Actionable sign-in guidance without guessing which upstream revocation cause occurred. */
export const CODEX_MAIN_SIGN_IN_REQUIRED_MESSAGE =
  "Codex main account needs sign-in. Run `codex login` to sign in again.";

export function nativeMainRefreshFailureResponse(error: unknown): Response {
  if (error instanceof MainAccountTokenRefreshError && error.reason === "reauth") {
    // Same sentence the quarantine produces on every later request, so the first refusal and the
    // ones after it do not describe one dead credential two different ways.
    return markCodexLocalRefusal(markProxyError(formatErrorResponse(401, "authentication_error", CODEX_MAIN_SIGN_IN_REQUIRED_MESSAGE)), "main-sign-in-required");
  }
  if (error instanceof MainAccountTokenRefreshError
    || error instanceof MainAuthJsonChangedDuringRefreshError
    || (error instanceof NativeProfileError && error.retryable)) {
    // A bare "retry this request" reads as a transient server fault, which is how #4212's reporter
    // concluded the proxy had broken while one account was the thing that needed them. The refusal
    // stays a retryable 503 because the refresh genuinely may succeed, but it now names what is
    // failing and what to do when retrying stops helping.
    //
    // It says "sign in to the main Codex account again" and deliberately does NOT say
    // "reauthentication", for the same reason the pool counterpart does not — see
    // `poolCredentialRefreshIncompleteResponse` in ./core.ts. This refusal is emitted as
    // `503 / server_is_overloaded` with `Retry-After: 1`, and the tests pin that status, code, and
    // header. The bare substring "authentication" (which "reauthentication" contains) no longer
    // classifies a 5xx as a credential failure (80386d0bf8) but still does below status 500, so
    // the wording avoids it and stays correct should this refusal ever be served under 500.
    // The pool path documented this trap and this one walked into it anyway, which is why the
    // test below asserts the classification and the header, not just the sentence.
    // Changing that status, code, or header changes what Codex is told to do, so the test
    // must change with it.
    const response = markProxyError(formatErrorResponse(
      503,
      "server_busy",
      "Codex main credential refresh did not complete; retry this request. "
        + "If it keeps failing, sign in to the main Codex account again.",
    ));
    const headers = new Headers(response.headers);
    headers.set("Retry-After", "1");
    return markProxyError(new Response(response.body, { status: response.status, headers }));
  }
  return markCodexLocalRefusal(markProxyError(formatErrorResponse(401, "authentication_error", "No usable Codex main credential to serve this request")), "main-credential-missing");
}

/**
 * Why a stored account's credential could not be materialized. A grant the token endpoint refused is
 * provider-wide evidence, so its 401 keeps the provider cooldown. A refresh that failed for a reason
 * the resolver does not read as proof of revocation (lock timeout, generation conflict, busy, stale,
 * abort) sent nothing and flagged nothing; any other failure left the account flagged for re-login.
 */
function credentialRefusalCode(cause: unknown): CodexLocalRefusalCode {
  if (cause instanceof TokenRefreshError) return "refresh-rejected";
  return shouldMarkAccountNeedsReauthForCodexAuthFailure(cause) ? "needs-reauthentication" : "refresh-unavailable";
}

/** Shared HTTP contract for Codex auth-context failures on Responses surfaces. */
export function mapCodexAuthContextErrorToResponse(
  error: unknown,
  options: CodexAuthContextErrorResponseOptions,
): Response | undefined {
  if (error instanceof CodexInstallationIdUnavailableError) {
    return markProxyError(formatErrorResponse(503, "server_busy", error.message));
  }
  if (error instanceof CodexAccountCooldownError) {
    const response = cooldownErrorResponse(error, options.now, options.accountSelector);
    if (error instanceof CodexPoolAccountCreditsOffError || (error.constructor === CodexAccountCooldownError
      && error.confirmedCapacity)) markIssuerCapacityRefusal(response);
    // Exact class only (#7850): main hard-lock, credit, Reserve, recovery-withheld and future
    // policy subclasses keep their own retry semantics, including in combo target cooldowns.
    const presentation = error instanceof CodexMainAccountHardLockError ? "hard_lock"
      : error instanceof CodexRecoveryWithheldError ? "recovery"
      : error instanceof CodexMainAccountCreditsOffError || error instanceof CodexPoolAccountCreditsOffError || error instanceof CodexReserveUnavailableError ? undefined
      : options.accountSelector ? "cooldown_pinned" : "cooldown";
    return markProxyError(error.constructor === CodexAccountCooldownError ? markCodexAccountCooldownResponse(response) : response, presentation);
  }
  if (error instanceof CodexMainProfileDrainingError) {
    return markProxyError(codexMainProfileDrainingResponse());
  }
  if (error instanceof CodexTurnStateOwnerUnavailableError) return unavailableCodexTurnOwnerResponse();
  if (error instanceof CodexThreadAffinityExpiredError) {
    return markProxyError(formatErrorResponse(
      409,
      "invalid_request_error",
      "Codex thread account affinity expired; start a new session",
    ));
  }
  if (error instanceof CodexAuthContextError) {
    if (error.accountId === MAIN_CODEX_ACCOUNT_ID) {
      return nativeMainRefreshFailureResponse(error.cause);
    }
    return markCodexLocalRefusal(markProxyError(formatErrorResponse(
      401,
      "authentication_error",
      "Selected Codex account needs reauthentication",
    )), credentialRefusalCode(error.cause));
  }
  if (error instanceof CodexModelAvailabilityError) {
    return codexModelAvailabilityErrorResponse(error);
  }
  if (error instanceof CodexPoolAuthenticationError || error instanceof CodexDirectAuthenticationError) {
    return markCodexLocalRefusal(markProxyError(formatErrorResponse(401, "authentication_error",
      error instanceof CodexPoolAuthenticationError && error.quarantinedMain
        ? CODEX_MAIN_SIGN_IN_REQUIRED_MESSAGE : error.message)),
      error instanceof CodexPoolAuthenticationError ? error.refusal : "direct-authentication");
  }
  if (error instanceof CodexMainSubstitutionUnavailableError) {
    return markCodexLocalRefusal(markProxyError(formatErrorResponse(
      401,
      "authentication_error",
      "No usable Codex main credential to serve this request",
    )), "main-substitution-unavailable");
  }
  return undefined;
}
