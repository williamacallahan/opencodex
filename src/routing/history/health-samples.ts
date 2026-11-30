/**
 * Which of a ledger row's attempts are routing-health evidence.
 *
 * One pure projection serves ingest (it writes the result into the history
 * index) and the JSON-reading scorer, so both read an attempt roster the same
 * way. Only physical sends are evidence: an attempt answered locally or refused
 * before it left the proxy says nothing about its target. The parent's terminal
 * facts belong to its last physical send. The projection reads raw attempts,
 * not `normalizedAttempts`, which rejects more legacy shapes than scoring did.
 */

/** 0 = the row gives no sample, 1 = the row itself is the sample, 2 = use its attempts. */
export type HealthTopMode = 0 | 1 | 2;

export interface HealthAttemptSample {
  provider: string;
  model: string;
  /** Array position in the parent's attempts, not the stored `ordinal`. */
  pos: number;
  /** The attempt's target is the parent row's own top-level target. */
  topTarget: boolean;
  status: number;
  durationMs: number;
  errorCode: string | null;
  closeReason: string | null;
  terminalStatus: string | null;
}

export interface HealthProjection {
  topMode: HealthTopMode;
  /** Empty unless the parent has more than one object attempt. */
  attempts: HealthAttemptSample[];
}

export interface HealthSourceRow {
  provider: string;
  model: string;
  attempts?: unknown;
  closeReason?: unknown;
  terminalStatus?: unknown;
  failureCause?: unknown;
}

function isObjectAttempt(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isPhysicalSend(attempt: Record<string, unknown>): boolean {
  return attempt.locallyAnswered !== true && attempt.sendCount !== 0;
}

export function projectHealthSamples(row: HealthSourceRow): HealthProjection {
  // An absent roster is not an empty one. A local refusal logged before any
  // attempt began never reached a target.
  if (!Array.isArray(row.attempts)) {
    return { topMode: row.failureCause === "local-refusal" ? 0 : 1, attempts: [] };
  }
  const roster: unknown[] = row.attempts;
  const objects = roster.filter(isObjectAttempt);
  const sent = objects.filter(isPhysicalSend);
  if (sent.length === 0) return { topMode: 0, attempts: [] };
  const namesTop = objects.some(attempt => attempt.provider === row.provider && attempt.model === row.model);
  const topMode: HealthTopMode = objects.length <= 1 || !namesTop ? 1 : 2;
  if (objects.length <= 1) return { topMode, attempts: [] };

  const finalSend = sent.at(-1);
  const attempts: HealthAttemptSample[] = [];
  roster.forEach((attempt, pos) => {
    if (!isObjectAttempt(attempt) || !isPhysicalSend(attempt)) return;
    if (typeof attempt.provider !== "string" || typeof attempt.model !== "string") return;
    if (typeof attempt.status !== "number" || typeof attempt.durationMs !== "number") return;
    const isFinal = attempt === finalSend;
    attempts.push({
      provider: attempt.provider,
      model: attempt.model,
      pos,
      topTarget: attempt.provider === row.provider && attempt.model === row.model,
      status: attempt.status,
      durationMs: attempt.durationMs,
      errorCode: typeof attempt.errorCode === "string" ? attempt.errorCode : null,
      closeReason: isFinal && typeof row.closeReason === "string" ? row.closeReason : null,
      terminalStatus: isFinal && typeof row.terminalStatus === "string" ? row.terminalStatus : null,
    });
  });
  return { topMode, attempts };
}
