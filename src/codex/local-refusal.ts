// A refusal built in-process from an account-selection error says nothing about the upstream, and the
// message that explains it never reaches the logs. These codes name which refusal it was, and the marks
// keep that identity private to the process: no header or body field carries it to a client.

export const CODEX_LOCAL_REFUSAL_CODES = [
  "pool-no-usable-credential",
  "pool-only-excludes-main",
  "included-only-needs-stored-account",
  "selected-account-unavailable",
  "selected-account-paused",
  "selected-account-credential-changed",
  "needs-reauthentication",
  "main-duplicate-excluded",
  "main-credential-missing",
  "reserve-trial-busy",
  "validation-pending",
  "model-availability",
  "direct-authentication",
  "main-substitution-unavailable",
  "main-sign-in-required",
] as const;
export type CodexLocalRefusalCode = (typeof CODEX_LOCAL_REFUSAL_CODES)[number];

const refusalCodes = new WeakMap<Response, CodexLocalRefusalCode>();

export function markCodexLocalRefusal(response: Response, code: CodexLocalRefusalCode): Response {
  refusalCodes.set(response, code);
  return response;
}

export const codexLocalRefusalOf = (response: Response): CodexLocalRefusalCode | undefined => refusalCodes.get(response);

export function carryCodexLocalRefusal(from: Response, to: Response): void {
  const code = refusalCodes.get(from);
  if (code !== undefined) refusalCodes.set(to, code);
}

/** Nothing left the hub, so cooling the provider protects no upstream and only blocks the next turn. */
export function isUnsentLocalAuthRefusal(response: Response, sendCount: number): boolean {
  return sendCount === 0 && response.status === 401 && refusalCodes.has(response);
}

// The request log copies its attempts before it prints them, so the code rides on the attempt object
// the combo created rather than on a persisted field.
const attemptCodes = new WeakMap<object, CodexLocalRefusalCode>();
export const noteAttemptLocalRefusal = (attempt: object, code: CodexLocalRefusalCode): void => { attemptCodes.set(attempt, code); };
export const attemptLocalRefusalOf = (attempt: object): CodexLocalRefusalCode | undefined => attemptCodes.get(attempt);
