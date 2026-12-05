/**
 * The leaf of the archive-catalog trim modules: the phase names, the typed refusal, the stored-record scalars and
 * `parseStored`. The totals, expiry and trim modules all read these, so they live below all three.
 */
import { z } from "zod";
import type { FileIdentity } from "./archive-binding";

export type TrimPhase = "PREPARING" | "PREFIX_SEALED" | "CUTOVER_READY" | "PUBLISHED" | "ABORTED";
export const UNRESOLVED: readonly TrimPhase[] = ["PREPARING", "PREFIX_SEALED", "CUTOVER_READY"];

export type ArchiveTrimErrorKind =
  | "read-only" | "stale-lease" | "operation-unresolved" | "no-operation" | "wrong-operation" | "wrong-phase"
  | "unknown-object" | "object-conflict" | "object-not-recorded" | "invalid-input" | "successor-mismatch" | "corrupt-record"
  | "catalog-closed" | "busy"
  /** `abortTrim` at `CUTOVER_READY` without an observation equal to the recorded source / with one showing the successor (call `finishTrim`). */
  | "cutover-unresolved" | "cutover-happened"
  /** An aborted operation's objects were not confirmed cleaned up / the plan's source is not the committed live identity. */
  | "cleanup-outstanding" | "source-not-live"
  /** Retirement while a retired segment's objects are not confirmed removed / before the segment's expiry key, or without a provable one. */
  | "deletion-pending" | "not-expired";

/** A refused trim call. `expected` and `actual` are set for `wrong-phase`. */
export class ArchiveTrimError extends Error {
  constructor(
    readonly kind: ArchiveTrimErrorKind, message: string,
    readonly expected?: readonly TrimPhase[], readonly actual?: TrimPhase,
  ) {
    super(message);
    this.name = "ArchiveTrimError";
  }
}

export type RowTimes =
  | { readonly known: true; readonly firstMs: number; readonly lastMs: number }
  | { readonly known: false };

export interface PublishedSegment {
  readonly segmentId: string;
  readonly opId: string;
  readonly identity: FileIdentity;
  readonly bytes: number;
  readonly sha256: string;
  readonly rows: RowTimes;
  /** The live epoch at which this segment became visible. */
  readonly epoch: number;
  /** The revision of the prefix as hashed, kept in the receipt; a segment without one is never opened for reading. */
  readonly revision?: string;
}

export const digits = z.string().regex(/^\d+$/);
export const birthTime = z.string().regex(/^[1-9]\d*$/);
export const count = z.number().int().safe().nonnegative();
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const rowTimesSchema = z.discriminatedUnion("known", [
  z.object({ known: z.literal(true), firstMs: z.number().int().safe(), lastMs: z.number().int().safe() }),
  z.object({ known: z.literal(false) }),
]);

const refuse = (kind: ArchiveTrimErrorKind, message: string): ArchiveTrimError => new ArchiveTrimError(kind, message);

export function parseStored<T>(schema: z.ZodType<T>, text: string, what: string): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw refuse("corrupt-record", `stored ${what} is not JSON`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw refuse("corrupt-record", `stored ${what} is malformed`);
  return parsed.data;
}
