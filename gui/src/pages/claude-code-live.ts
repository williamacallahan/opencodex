import type { ClaudeCodeState, MapRow } from "./claude-code-types";

/*
 * Bumped by every successful write, per session-cache key and shared by every mount. A read
 * remembers the epoch it started in and is dropped if a write landed meanwhile: the 1P switch
 * reads through its own controller, so a GET it began before a Save (even from a page that
 * has since unmounted) could otherwise finish afterwards and put the old values back into the
 * draft, the baseline and the session cache.
 */
const writeEpochs = new Map<string, number>();
export const writeEpoch = (key: string) => writeEpochs.get(key) ?? 0;
export const bumpWriteEpoch = (key: string) => { writeEpochs.set(key, writeEpoch(key) + 1); };

/*
 * Confirmed writes, per session-cache key. A switch or a Save can be confirmed after the page
 * that started it unmounted, and the refresh after it can fail; publishing every confirmation
 * here lets whichever page is on screen take it. `source` lets the writing page skip its own
 * event, since it already applied the write with its own rules.
 */
export type LiveFields = Partial<Pick<ClaudeCodeState, "enabled" | "cliFirstParty">>;
export type Confirmation = { kind: "live"; fields: LiveFields } | { kind: "saved"; copy: { state: ClaudeCodeState; rows: MapRow[] } };
export const liveSource = Symbol("claude-code-live");
export const confirmationListeners = new Map<string, Set<(event: Confirmation, source: symbol) => void>>();
export function publishConfirmation(key: string, event: Confirmation, source: symbol) {
  for (const listener of confirmationListeners.get(key) ?? []) listener(event, source);
}
