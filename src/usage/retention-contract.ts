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

/** Largest delta the fenced section may copy, and the slack the target leaves for it. */
export const FENCED_DELTA_LIMIT_BYTES = 262_144;

/** A small ceiling cannot give up 32 MiB of kept history, so the headroom is also capped at this fraction of it. */
export const USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_RATIO = 0.05;

/** The headroom for one ceiling: the fixed amount, or the ratio of a small ceiling. */
export const usageLedgerTrimPreparationHeadroom = (maxBytes: number): number =>
  Math.min(USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_BYTES, Math.floor(maxBytes * USAGE_LEDGER_TRIM_PREPARATION_HEADROOM_RATIO));

/**
 * One trim archives about this much (the cut ends at the next row boundary, rows are up to 1 MiB, and rows appended between planning
 * and capture count against it), so the segment's totals object stays within its bucket and byte limits: a multi-gigabyte
 * first cut would leave an archive segment that can never be summarized.
 */
export const USAGE_LEDGER_TRIM_PREFIX_CAP_BYTES = 512 * 1024 * 1024;

/** The cut lands on the first row boundary after its target, so a trim can archive one row more than planned; this much of the cap is left for it. */
export const USAGE_LEDGER_TRIM_BOUNDARY_SLACK_BYTES = 16 * 1024;

/** What a trim of a ledger of `size` bytes to `maxBytes` archives: everything but the kept suffix, which the preparation headroom and the final delta shorten. */
export const usageLedgerTrimArchivedBytes = (size: number, maxBytes: number): number =>
  size - Math.floor(maxBytes * USAGE_LEDGER_RETENTION_TARGET_RATIO) + FENCED_DELTA_LIMIT_BYTES + usageLedgerTrimPreparationHeadroom(maxBytes);

/** Startup refusals that mean "busy now": the same call succeeds once the other operation or the previous worker is gone. */
export const USAGE_LEDGER_TRANSIENT_STARTUP_REASONS = ["catalog-busy", "trim-in-progress", "appender-frozen"] as const;

/**
 * What the scheduler reports after startup: the trim engine's and the expiry pass's own deferral codes, so a reason is never
 * renamed between the worker and the status. Startup does not retry on these.
 */
export const USAGE_LEDGER_MAINTENANCE_REASONS = [
  "trim-unresolved", "low-space", "busy", "reader-held", "source-unavailable", "source-unsuitable", "ceiling-too-small", "no-boundary",
  "empty-prefix", "empty-suffix", "operation-unresolved", "cleanup-outstanding", "object-exists", "verification-failed",
  "oversized-final-delta", "unfenced-tail", "successor-too-large", "source-changed", "attempt-timeout", "lease-lost", "catalog-refused",
  "io-error", "appender-unavailable", "appender-inactive", "object-unverified", "clock-untrusted",
] as const;

/** Startup refusals that no retry changes: the ledger is fenced at once. */
export const USAGE_LEDGER_PERMANENT_STARTUP_REASONS = [
  "unsupported-platform", "unqualified-storage", "archive-missing", "not-owner", "unsafe-path", "foreign-store", "store-missing",
  "binding-invalid", "store-relocated", "store-replaced", "creation-interrupted", "rollback-required", "rollback-failed",
  "schema-unsupported", "lease-not-held", "home-replaced", "cancelled", "worker-failed",
  "cleanup-failed", "cutover-uncertain", "journal-lost", "replay-unavailable", "storage-unsampled", "startup-refused", "startup-timeout",
  "restart-required", "binding-mismatch", "not-bound",
] as const;

/** Why startup left the ledger unbound or refused it: closed codes only, never a path or exception text. */
export const USAGE_LEDGER_STARTUP_REASONS = [
  ...USAGE_LEDGER_TRANSIENT_STARTUP_REASONS, ...USAGE_LEDGER_PERMANENT_STARTUP_REASONS, ...USAGE_LEDGER_MAINTENANCE_REASONS,
] as const;

export type UsageLedgerStartupReason = (typeof USAGE_LEDGER_STARTUP_REASONS)[number];

export const usageLedgerStartupReasonIsTransient = (reason: UsageLedgerStartupReason): boolean =>
  USAGE_LEDGER_TRANSIENT_STARTUP_REASONS.some(transient => transient === reason);

export interface UsageLedgerRetentionStatus {
  /** Absent when no limit is configured. */
  maxBytes?: number;
  currentBytes: number;
  /**
   * `active`: the home is bound, the limit applies and the scheduler is running. `paused`: bound, no applicable limit.
   * `deferred`: a limit applies but cannot be enforced now; `reason` says why (`restart-required` on a home that is not bound yet).
   */
  enforcement?: "active" | "paused" | "deferred";
  /**
   * Where the ledger stands, present only on a home that has an archive binding or an applicable limit: `starting` while it is
   * resolved and replayed (the data plane refuses turns), `idle` once proved, `trimming` or `resolving` while the scheduler works,
   * `fenced` when it was refused and rows are refused rather than written.
   */
  phase?: "starting" | "idle" | "trimming" | "resolving" | "fenced";
  /** Why the ledger is fenced, or why enforcement is deferred or a home that could have been bound was left whole. */
  reason?: UsageLedgerStartupReason;
  /** Epoch of the last published cut on this bound home. */
  publicationEpoch?: number;
  /**
   * Free space on the filesystem holding the live ledger, sampled at `sampledAt`. `availableBytes: null` means the sample
   * failed: unknown, never zero and never "plenty".
   */
  disk: UsageLedgerDiskSample;
  /** The same for the archive directory, present on a bound home. */
  archiveDisk?: UsageLedgerDiskSample;
  /** Rows held by the appender's journal; `lost` once a journal was found removed or replaced. */
  journal?: { rows: number; bytes: number; lost: boolean };
  /** The last cut this process published: `sourceBytes = archivedBytes + liveBytes`. */
  lastTrim?: { epoch: number; sourceBytes: number; archivedBytes: number; liveBytes: number; durationMs: number };
  /** When the next expiry pass runs, and why the last one removed nothing or skipped a segment. */
  expiry?: { nextAtMs?: number; deferredReason?: UsageLedgerStartupReason };
  /** Appends that threw since this process started. The request that wrote the row never sees it. */
  appendFailures: { count: number; lastAt?: string; lastCode?: string };
}

export type UsageLedgerDiskSample =
  | { availableBytes: number; sampledAt: string }
  | { availableBytes: null; sampledAt: string; unknownReason: string };
