export interface CodexWsTerminalQuota {
  confirmedCapacity: boolean;
  status: 402 | 429;
  headers: Headers;
}

export type CodexWsAuthRejection = "credential" | NonNullable<import("../../codex/quota-rejection").CodexPreStreamRejection["denial"]>;

export interface CodexWsResponseEvidence {
  hardStopStatus?: number;
  authRejection?: CodexWsAuthRejection;
  ambiguousTerminal?: true;
  terminalQuota?: CodexWsTerminalQuota;
}

export const codexWsUpstreamResponses = new WeakMap<Response, CodexWsResponseEvidence>();

/** True only for a successful Codex WebSocket upgrade, never an HTTP fallback. */
export function isCodexWsUpstreamResponse(response: Response): boolean {
  return codexWsUpstreamResponses.has(response);
}
