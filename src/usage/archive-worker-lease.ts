/** The worker thread's lease authority, built from the ticket the serving thread sent. Only the worker and its tests import this. */
import { LIVENESS_HELD, type LeaseAuthority, type WorkerLeaseTicket } from "./archive-lease";

export function workerLease(ticket: WorkerLeaseTicket): LeaseAuthority {
  const cell = new Int32Array(ticket.liveness);
  return { home: ticket.home, generation: ticket.generation, ...(ticket.homeIdentity ? { homeIdentity: ticket.homeIdentity } : {}), held: () => Atomics.load(cell, 0) === LIVENESS_HELD };
}
