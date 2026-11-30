/**
 * Whether the usage ledger has been proved fit to take rows, as one in-memory value.
 *
 * A slot with no imports, so the request lifecycle can read it on every admission without pulling the
 * retention modules into the request path. `ready` is the default: a home with no archive binding and no
 * size limit never leaves it. `pending` holds from before the first listener exists until startup has
 * resolved and replayed the home's journal; `failed` is a refusal that no plain writer may stand in for.
 */
export type UsageLedgerAdmissionStatus = "pending" | "ready" | "failed";

let status: UsageLedgerAdmissionStatus = "ready";

export function usageLedgerAdmissionStatus(): UsageLedgerAdmissionStatus {
  return status;
}

export function setUsageLedgerAdmissionStatus(next: UsageLedgerAdmissionStatus): void {
  status = next;
}
