/**
 * Which published ledger this process currently reads for a home.
 *
 * A trim replaces `usage.jsonl` with a new file holding only the newest rows, so every offset, size, revision and
 * row count a reader derived from the old file is wrong from that moment. Readers take the token before their
 * asynchronous work and compare it by identity before they reuse, publish or return what they derived; a
 * different token means the work belongs to a retired file. A home that was never trimmed in this process has no
 * token, so the comparison holds trivially and such a home reads exactly as it did before this module existed.
 *
 * Installing a cutover swaps pointers only: no file, database or cache is touched here.
 */
import { resolve } from "node:path";
import type { LiveIdentity, PublishedCutover } from "./archive-catalog-trim";

export type LedgerAdjacentCut = Readonly<{
  opId: string;
  predecessor: LiveIdentity;
  archivedBytes: number;
  successorBytes: number;
}>;

/** `trimmedPrefixBytes` is absent only from legacy and test callers; a missing value reads as no cut. */
export type LedgerPublication = Readonly<Pick<PublishedCutover, "epoch" | "live"> & Partial<Pick<PublishedCutover, "trimmedPrefixBytes">> & { adjacentCut?: LedgerAdjacentCut }>;

export interface LedgerCutover {
  /** The canonical home the trim ran on. */
  readonly home: string;
  /** The spelling the caller configured, which readers of the same directory may use instead. */
  readonly configuredHome: string;
  readonly publication: LedgerPublication;
}

/** Tokens by canonical home. */
const installed = new Map<string, LedgerPublication>();
/** Other spellings of a canonical home (a symlinked parent, a relative path), each resolved lexically. */
const spellings = new Map<string, string>();

/**
 * Record that `spelling` names the directory whose canonical path is `canonicalHome`. The caller has verified that;
 * nothing is checked here. A spelling stays registered, so a later trim given only the canonical path still reaches
 * readers that use the spelling.
 */
export function registerLedgerHomeSpelling(spelling: string, canonicalHome: string): void {
  const canonical = resolve(canonicalHome);
  const key = resolve(spelling);
  if (key !== canonical) spellings.set(key, canonical);
}

/**
 * One stable token per installed epoch, or undefined while this process has installed no cutover for the home.
 * A reader on a hot path passes a function: the home is resolved only once some cutover has been installed, so a
 * process that never trims pays one size check.
 */
export function currentLedgerPublication(home: string | (() => string)): LedgerPublication | undefined {
  if (installed.size === 0) return undefined;
  const key = resolve(typeof home === "string" ? home : home());
  return installed.get(spellings.get(key) ?? key);
}

/** Idempotent: a repeated or older epoch keeps the token readers already hold, and still records the configured spelling. */
export function publishLedgerCutover(change: LedgerCutover): void {
  const home = resolve(change.home);
  registerLedgerHomeSpelling(change.configuredHome, home);
  const current = installed.get(home);
  const { epoch, live, trimmedPrefixBytes, adjacentCut } = change.publication;
  if (current && current.epoch >= epoch) return;
  installed.set(home, Object.freeze({ epoch, live, trimmedPrefixBytes, ...(adjacentCut && { adjacentCut: Object.freeze(adjacentCut) }) }));
}

/**
 * The homes whose trim is between freezing appends and returning from its cutover. In that span the ledger path can
 * already name the successor while the token above still describes the predecessor.
 */
const cuttingOver = new Set<string>();

/** Marks the span for `home`; `false` ends it. The spelling is registered so a reader's own spelling finds it. */
export function markLedgerCutoverInFlight(home: string, configuredHome: string, inFlight: boolean): void {
  const canonical = resolve(home);
  registerLedgerHomeSpelling(configuredHome, canonical);
  if (inFlight) cuttingOver.add(canonical);
  else cuttingOver.delete(canonical);
}

/**
 * Whether a replaced ledger file may be a cut whose token is not installed yet. A reader that finds its file replaced
 * while this holds answers its existing busy or pending outcome and keeps what it derived, so the token can explain it.
 */
export function ledgerCutoverInFlight(home: string | (() => string)): boolean {
  if (cuttingOver.size === 0) return false;
  const key = resolve(typeof home === "string" ? home : home());
  return cuttingOver.has(spellings.get(key) ?? key);
}

/** Test seam: forget every installed token and spelling, as a process that has not yet resolved its home. */
export function resetLedgerPublicationsForTests(): void {
  installed.clear();
  spellings.clear();
  cuttingOver.clear();
}
