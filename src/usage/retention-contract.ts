/**
 * The usage-ledger retention limits, stated once for the schema, the server and the dashboard.
 *
 * Import-free, for the reason `telemetry-contract.ts` gives: the dashboard is a separate
 * TypeScript project, and a type-only import still drags the imported file's whole graph into
 * the browser build. Anything added here must keep that property.
 */

/**
 * Below this a ceiling cannot hold even one large row plus its successor, so a value under it is
 * treated as unset rather than enforced into an empty ledger.
 */
export const MIN_USAGE_LEDGER_MAX_BYTES = 1024 * 1024;

/** What the dashboard offers when a user turns the limit on. Not a default for the proxy. */
export const SUGGESTED_USAGE_LEDGER_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Trim to this fraction of the ceiling rather than to the ceiling itself, so the next append does
 * not immediately re-cross it and charge every subsequent append a full rewrite.
 */
export const USAGE_LEDGER_RETENTION_TARGET_RATIO = 0.9;

/** Rows a compaction trims are kept in the archive at least this long: a 30-day floor plus a day. */
export const USAGE_ARCHIVE_RETENTION_DAYS = 31;

/** How long a trim attempt may take to reach its fence before it is cancelled. */
export const USAGE_LEDGER_TRIM_ATTEMPT_MS = 5 * 60 * 1000;

/**
 * Growth a trim attempt tolerates between capturing the ledger and the cutover, on top of the bytes the fenced section copies:
 * 100 KiB/s for the five-minute attempt is 29.3 MiB, so 32 MiB covers it at a 1 GiB ceiling.
 */
export const USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_BYTES = 32 * 1024 * 1024;

/** A small ceiling cannot give up 32 MiB of kept history, so the headroom is also capped at this fraction of it. */
export const USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_RATIO = 0.05;

/** The headroom for one ceiling: the fixed amount, or the ratio of a small ceiling. */
export const usageLedgerTrimPreparationHeadroom = (maxBytes: number): number =>
  Math.min(USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_BYTES, Math.floor(maxBytes * USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_RATIO));

export interface UsageLedgerRetentionStatus {
  /** Absent when no limit is configured. */
  maxBytes?: number;
  currentBytes: number;
  /** Present when the ledger is over its limit and the trim is suspended, so the limit is not enforced. */
  enforcement?: "suspended";
  /**
   * Free space on the filesystem holding the live ledger, sampled at `sampledAt`. While the trim is
   * suspended this is what bounds the ledger. `availableBytes: null` means the sample failed: unknown,
   * never zero and never "plenty".
   */
  disk: UsageLedgerDiskSample;
  /** Appends that threw since this process started. The request that wrote the row never sees it. */
  appendFailures: { count: number; lastAt?: string; lastCode?: string };
}

export type UsageLedgerDiskSample =
  | { availableBytes: number; sampledAt: string }
  | { availableBytes: null; sampledAt: string; unknownReason: string };
