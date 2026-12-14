/**
 * Whether the previous case left a quota producer running. A fixture whose settlement failed keeps
 * its home and fails its own case; the next case must not install fresh globals while that writer
 * can still reach them, so `installIsolatedCodexHome` (every pool fixture's first step) refuses.
 * No imports: the isolated-home helper and the settlement helper both read this.
 */
let undrained: string | undefined;

export function markQuotaFixtureUndrained(reason: string): void {
  undrained ??= reason;
}

/** Why the fixture is undrained, or undefined when every producer has settled. */
export function quotaFixtureUndrainedReason(): string | undefined {
  return undrained;
}

export function assertQuotaFixtureDrained(): void {
  if (undrained !== undefined) {
    throw new Error(`a previous case left quota producers running, so this case cannot take over the globals: ${undrained}`);
  }
}

/** For the case that deliberately provokes an undrained fixture and must not poison the rest of its file. */
export function resetQuotaFixtureDrainForTests(): void {
  undrained = undefined;
}
