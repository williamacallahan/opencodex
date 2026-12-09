/** Returned by a `runSerially` step to skip every remaining item. */
export const STOP_SERIAL_RUN = "stop";

/**
 * Run an async step for each item strictly one after another, in order: a step starts only
 * after the previous one settled, and its guards are evaluated at that moment, not up front.
 * A step that returns `STOP_SERIAL_RUN` skips the rest. A step that throws rejects the whole run.
 *
 * Use it where order is the contract (writes to one shared file, ordered field patches). Work
 * that is independent belongs in `Promise.all`, which this deliberately is not.
 */
export async function runSerially<T>(
  items: readonly T[],
  step: (item: T) => Promise<typeof STOP_SERIAL_RUN | void>,
): Promise<void> {
  await items.reduce<Promise<boolean>>(
    (previous, item) => previous.then(async stopped => stopped || (await step(item)) === STOP_SERIAL_RUN),
    Promise.resolve(false),
  );
}
