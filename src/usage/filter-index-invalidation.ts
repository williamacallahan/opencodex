/**
 * The one owner of this process's memory of destructive ledger changes, per index path.
 *
 * Generation validity lives in the index database, so restarted, peer and passive readers agree. An
 * append is judged by size and boundary digest, blind to a shrink another cache saw before regrowth:
 * every writer-owned observer of a destructive change (`revision-observation.ts`) increments
 * `source_invalidations`, and a full ingest publishes the count it started under, fenced, as
 * `validated_invalidations`. An observer with an unrecorded change declines the generation unless its full
 * scan started later. A passive read only marks the change, with `home`, for the next writer to record.
 *
 * Two in-memory records exist and nothing else touches them. A pending invalidation (at most one per
 * path) is a ticket a writer may still owe the database; a live observation is what this process last saw
 * of the ledger, kept so a lock or an unreadable index cannot make a seen change be forgotten.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { getConfigDir } from "../config";
import { didRunOptionalShutdownHooks } from "../lib/optional-shutdown-hooks";
import { isPassiveRead } from "../lib/passive-read";
import { observedIngestOrder, type IndexMeta, type IngestOrder } from "./filter-index-schema";
import { usageLogIdentityKey, usageLogRevisionKey, type UsageLogRevision } from "./log";
import { usageRevisionIsDestructive } from "./revision-observation";

interface PendingInvalidation {
  ticket: number;
  home?: string;
  observed: UsageLogRevision | null;
  fence?: IngestOrder;
}

/**
 * What this process last saw of the live ledger for one index path: `observed`, the baseline; the
 * shortest sample no metadata has been compared with yet; and the generation a ticket declined (null
 * while a ticket issued before any metadata read is unbound, undefined when none was issued).
 */
interface LiveObservation {
  observed: UsageLogRevision;
  unresolved: UsageLogRevision | null;
  declined: string | null | undefined;
}

const pendingInvalidations = new Map<string, PendingInvalidation>();
const liveObservations = new Map<string, LiveObservation>();
let invalidationTicket = 0;

/** Read-only trust check. A scan allocated after the observation read the changed bytes even if its recorder is still locked out. */
export function generationValidated(path: string, meta: IndexMeta): boolean {
  const pending = pendingInvalidations.get(path);
  return meta.validatedInvalidations === meta.sourceInvalidations && (!pending || ingestedAfterObservation(pending, meta));
}

/** The ticket a later step compares with to learn whether another observation superseded the one it started under. */
export function pendingInvalidationTicket(path: string): number | undefined {
  return pendingInvalidations.get(path)?.ticket;
}

/** Use a fresh read snapshot: the caller may already be paging an older one. Missing evidence never proves coverage. */
function issueInvalidation(path: string, observed: UsageLogRevision | null, home?: string): number {
  const pending: PendingInvalidation = { ticket: ++invalidationTicket, observed, home };
  pendingInvalidations.set(path, pending);
  // A passive observer never creates a database or restores missing WAL sidecars.
  if (!didRunOptionalShutdownHooks() && existsSync(`${path}-wal`) && existsSync(`${path}-shm`)) {
    try {
      using db = new Database(path, { readonly: true });
      pending.fence = observedIngestOrder(db);
    } catch { /* A locked or unreadable registry leaves this ticket without an ordering proof. */ }
  }
  return pending.ticket;
}

function ingestedAfterObservation(pending: PendingInvalidation, meta: IndexMeta): boolean {
  return pending.fence !== undefined && pending.fence.origin === meta.ingestOrder.origin
    && pending.fence.ordinal < meta.ingestOrder.ordinal;
}

/** A later full scan covers the change regardless of timestamps; an exact full-scan revision also covers a late observer. */
function observationCoveredByPublished(pending: PendingInvalidation, meta: IndexMeta): boolean {
  return pending.observed !== null && meta.ingestOrder.ordinal > 0 && meta.fullIngestRevisionKey !== ""
    && meta.validatedInvalidations === meta.sourceInvalidations
    && (usageLogRevisionKey(pending.observed) === meta.fullIngestRevisionKey || ingestedAfterObservation(pending, meta));
}

/** Drop the pending observation (the one `ticket` names, when given) if `meta`'s generation already covers it. */
export function dropCoveredInvalidation(path: string, meta: IndexMeta, ticket?: number): boolean {
  const pending = pendingInvalidations.get(path);
  if (!pending || !observationCoveredByPublished(pending, meta)) return false;
  // A full scan begun after the newest ticket also covers every older deferred record.
  if (ticket !== undefined && pending.ticket !== ticket && !ingestedAfterObservation(pending, meta)) return false;
  pendingInvalidations.delete(path);
  return true;
}

/** Retire the pending observation `ticket` names, once its increment committed or a publication superseded it. */
export function settleInvalidation(path: string, ticket: number | undefined): void {
  if (ticket !== undefined && pendingInvalidations.get(path)?.ticket === ticket) pendingInvalidations.delete(path);
}

/**
 * Hand a writer the observation only a passive read marked, which the writer now owes the database. The
 * mark loses its `home` so it is claimed once; the writer records it under the returned ticket.
 */
export function claimPassiveInvalidation(path: string): { home: string; ticket: number } | undefined {
  const marked = pendingInvalidations.get(path);
  if (marked?.home === undefined) return undefined;
  const home = marked.home;
  delete marked.home;
  return { home, ticket: marked.ticket };
}

/**
 * The shared observer reported a destructive change of the ledger in `dir`. Keep the index's
 * independent short-file evidence, but do not let its next sample issue a second ticket for it.
 * A passive read opens no write connection and schedules nothing: its mark waits for a writer.
 * Returns the ticket the caller records when it may write.
 */
export function noteDestructiveObservation(path: string, dir: string, revision: UsageLogRevision): number {
  const prior = liveObservations.get(path);
  const sameFile = prior && usageLogIdentityKey(prior.observed) === usageLogIdentityKey(revision);
  liveObservations.set(path, { observed: revision, unresolved: sameFile ? shorterOf(prior.unresolved, revision) : revision, declined: null });
  return issueInvalidation(path, revision, isPassiveRead() ? dir : undefined);
}

/**
 * Decline the generation for a destructive change seen by a read that writes nothing: one ticket per
 * change, in memory only, which the next writer-owned refresh records for every process
 * (`refreshOnce`) before rebuilding instead of extending. A regrowth that restores the last 64 KiB
 * before the indexed boundary would otherwise pass the append's boundary digest.
 *
 * Every read keeps a live observation per index path, whether or not it issued
 * a ticket. Before any SQLite access ({@link observeLiveRevision}), the first sight of the file sets a
 * baseline, same-file growth advances it, and a shrink below it (or a same-length rewrite) issues a
 * ticket at once, so a lock or an unreadable index cannot make a seen change be forgotten. A sample no
 * metadata has been compared with stays unresolved, and a later, larger EOF never erases it. After a
 * metadata read ({@link observeAgainstIndex}, also in `refreshOnce` before it chooses an append), the
 * unresolved sample and the live revision are compared with the source revision the index persisted:
 * a sample shorter than it declines that generation, which seeds a process that saw no earlier length.
 * A ticket issued before the metadata was read is bound to the generation without a second one, and a
 * declined generation issues no more: the published generation keeps describing the longer file until
 * its rebuild publishes, so a ticket from every read meanwhile would fail that rebuild's publication
 * fence forever.
 */
function issueDeclineTicket(path: string, observed: UsageLogRevision | null): void {
  issueInvalidation(path, observed, getConfigDir());
}

const shorterOf = (left: UsageLogRevision | null, right: UsageLogRevision): UsageLogRevision =>
  left !== null && left.size <= right.size ? left : right;

export function observeLiveRevision(path: string, revision: UsageLogRevision | null): void {
  if (!revision) return;
  const known = liveObservations.get(path);
  if (!known || usageLogIdentityKey(known.observed) !== usageLogIdentityKey(revision)) {
    const first: LiveObservation = { observed: revision, unresolved: revision, declined: undefined };
    liveObservations.set(path, first);
    if (usageRevisionIsDestructive(revision)) {
      first.declined = null;
      issueDeclineTicket(path, revision);
    }
    return;
  }
  // Every sample waits for a metadata comparison, growth included: a file longer than this process
  // last saw can still be shorter than another process indexed it.
  known.unresolved = shorterOf(known.unresolved, revision);
  if (revision.size > known.observed.size) {
    known.observed = revision;
    return;
  }
  if (usageLogRevisionKey(revision) === usageLogRevisionKey(known.observed)) return;
  known.observed = revision;
  known.declined = null;
  issueDeclineTicket(path, revision);
}

export function observeAgainstIndex(path: string, meta: IndexMeta, revision: UsageLogRevision | null): void {
  const known = liveObservations.get(path);
  if (!known || !revision) return;
  if (known.declined === meta.generation) {
    known.unresolved = null;
    return;
  }
  const recorded = meta.revision;
  const shorterThanIndexed = (sample: UsageLogRevision | null): boolean => sample !== null && recorded !== null
    && usageLogIdentityKey(sample) === usageLogIdentityKey(recorded)
    && (sample.size < recorded.size || (sample.size === recorded.size && usageLogRevisionKey(sample) !== usageLogRevisionKey(recorded)));
  if (shorterThanIndexed(known.unresolved) || shorterThanIndexed(revision)) {
    if (known.declined !== null) issueDeclineTicket(path, shorterThanIndexed(known.unresolved) ? known.unresolved : revision);
    known.declined = meta.generation;
  } else if (known.declined === null) {
    known.declined = meta.generation;
  }
  known.unresolved = null;
}

export function resetInvalidationTrackingForTests(): void {
  pendingInvalidations.clear();
  liveObservations.clear();
}
