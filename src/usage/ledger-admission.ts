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

/**
 * Whether queued catalog totals builds may still be submitted: closed by the retention owner's last stop and opened by its start,
 * so a batch that was already queued submits nothing after a stop.
 */
let totalsAdmitted = true;
export const catalogTotalsAdmitted = (): boolean => totalsAdmitted;
export function setCatalogTotalsAdmitted(admitted: boolean): void {
  totalsAdmitted = admitted;
}

/**
 * The appender's own back-pressure: true while it is frozen with its held-row journal at three quarters of a cap. Read on every
 * turn, so it is a probe the appender installs, never a value anyone polls to keep fresh.
 */
let pressureProbe: (() => boolean) | null = null;
export const usageLedgerUnderPressure = (): boolean => pressureProbe?.() ?? false;
export function setUsageLedgerPressureProbe(probe: (() => boolean) | null): void {
  pressureProbe = probe;
}

export function setUsageLedgerAdmissionStatus(next: UsageLedgerAdmissionStatus): void {
  status = next;
}
