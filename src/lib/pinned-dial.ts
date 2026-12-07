export type PinnedAddress = { address: string; family: number };

type LookupCallback = (...args: unknown[]) => void;

/**
 * Dial options for a connection restricted to addresses the destination policy already
 * validated. `lookup` answers with every validated address and `autoSelectFamily` lets the
 * socket fall back to the next one on a connect failure, so one unreachable family (an IPv6
 * route that refuses) does not fail a request an alternate address could serve. Nothing
 * outside the validated list can be dialed.
 */
export function pinnedDialOptions(addresses: readonly PinnedAddress[]): {
  autoSelectFamily: true;
  lookup: never;
  _pinnedPoolKey: string;
} {
  if (addresses.length === 0) throw new Error("pinned dial requires at least one validated address");
  const answers = addresses.map(({ address, family }) => ({ address, family }));
  const lookup = (_hostname: string, lookupOptions: unknown, callback?: LookupCallback): void => {
    const cb = typeof lookupOptions === "function" ? (lookupOptions as LookupCallback) : callback;
    if (!cb) return;
    const opts = typeof lookupOptions === "function" ? undefined : lookupOptions;
    if (opts && typeof opts === "object" && (opts as { all?: boolean }).all) {
      cb(null, answers.map(answer => ({ ...answer })));
      return;
    }
    cb(null, answers[0]!.address, answers[0]!.family);
  };
  return {
    autoSelectFamily: true,
    lookup: lookup as never,
    _pinnedPoolKey: answers.map(answer => `${answer.address}:${answer.family}`).join(","),
  };
}
