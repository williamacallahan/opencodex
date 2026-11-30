/**
 * What lets a bound home start its fenced appender, and the one operation that may touch the held-row journal at a time.
 *
 * A grant is issued for one binding object by the startup coordinator or an in-process replay, after the held rows were
 * applied to the ledger a resolution proved live; the activation takes it once and carries that file's identity, which
 * the appender's first open must find. Starting any new startup or replay withdraws an earlier unspent grant.
 */
import type { FileIdentity } from "./archive-binding";

/** The live file a resolution proved: its identity, `absent` when the path named nothing, or null when the issuer proved neither. */
export type ProvedLive = FileIdentity | "absent" | null;
interface Grant { readonly binding: object; readonly ownerGeneration: number; readonly live: ProvedLive }
let grant: Grant | null = null;

export function issueReplayGrant(binding: object, ownerGeneration: number, live: ProvedLive): void {
  grant = { binding, ownerGeneration, live };
}

/** The live identity the first open must find (null when none was proved), or undefined without a grant for this binding and generation. */
export function takeReplayGrant(binding: object, ownerGeneration: number): { readonly live: ProvedLive } | undefined {
  const taken = grant?.binding === binding && grant.ownerGeneration === ownerGeneration ? grant : undefined;
  if (taken) grant = null;
  return taken && { live: taken.live };
}

export function clearReplayGrant(): void {
  grant = null;
}

/** True from the moment a worker operation is admitted until its worker has exited: an in-process replay would race the worker's journal work. */
let operationRunning = false;
export const ledgerOperationRunning = (): boolean => operationRunning;
export function setLedgerOperationRunning(running: boolean): void {
  operationRunning = running;
}
