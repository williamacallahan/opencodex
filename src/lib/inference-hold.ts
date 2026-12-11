/**
 * A leaf slot through which an optional subsystem can hold inference admission without the lifecycle
 * importing it (the lifecycle sits on every install's request path). The Codex quota store registers
 * here when its authority switch is on; with nothing registered the hold is never active.
 */
let activeHold: (() => boolean) | undefined;

/** Register the hold predicate: true while admission must wait (answered with a retryable 503). */
export function registerInferenceHold(hold: (() => boolean) | undefined): void { activeHold = hold; }

export function inferenceHoldActive(): boolean { return activeHold?.() === true; }
