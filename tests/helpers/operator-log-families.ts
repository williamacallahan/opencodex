/**
 * Names the operator-log family of one console line, or nothing when the line is not operator output.
 *
 * The product prints its operator log as one line per event (the continuation lines of a banner ride
 * with its first line). A family is the stable part of that line: the bracketed subsystem tag, or for
 * the proxy's own `[opencodex]` lines the severity and the event or opening words. Ids, counts, paths,
 * and durations never reach the name, so one family covers every wording a producer prints.
 *
 * `suite-operator-log-default.ts` pairs a family with the test file allowed to print it; a line this
 * returns `undefined` for (debugging output, a CLI usage dump, a JSON record) is never allowed.
 */

const SUBSYSTEM_TAG = /^\[([A-Za-z][\w:.-]*)\] /;
const PROXY_LEVELED = /^\[opencodex\] level=(\w+) (?:event=(\S+)|([A-Za-z][\w'"-]*(?: [A-Za-z][\w'"-]*)?))/;
const PROXY_PLAIN = /^\[opencodex\] ([A-Za-z][\w'"-]*(?: [A-Za-z][\w'"-]*)?)/;
const CONFIG_WARNING = /^⚠️  config\.json /;
/** Startup banners and notices the process prints with a leading symbol or its own wording. */
const PLAIN_NOTICES: readonly { family: string; pattern: RegExp }[] = [
  { family: "banner:claude-intercept", pattern: /^🔐 Claude intercept proxy active on / },
  { family: "banner:hub-management-ingress", pattern: /^🔒 Hub management ingress active on / },
  { family: "banner:unauthenticated-loopback", pattern: /^⚠️  Unauthenticated loopback listener active on / },
  { family: "notice:hub-link-listener", pattern: /^⚠ hub-link listener / },
  { family: "notice:config-location", pattern: /^opencodex config at / },
];

export function operatorLogFamilyOf(firstLine: string): string | undefined {
  if (CONFIG_WARNING.test(firstLine)) return "config.json";
  for (const { family, pattern } of PLAIN_NOTICES) if (pattern.test(firstLine)) return family;
  const leveled = PROXY_LEVELED.exec(firstLine);
  if (leveled) return `opencodex/${leveled[1]}/${leveled[2] ?? leveled[3]}`;
  const plain = PROXY_PLAIN.exec(firstLine);
  if (plain) return `opencodex/${plain[1]}`;
  const tag = SUBSYSTEM_TAG.exec(firstLine);
  return tag ? tag[1] : undefined;
}

/**
 * The family of a line whose own words name none, when product code printed it: the source file that
 * called `console`. A CLI command's user-facing output ("Claude Code settings updated.") has no
 * subsystem tag, but it can only come from `src/`, `scripts/`, or `desktop/`; a line a test file or helper prints
 * itself (a JSON dump, a debugging `console.log`) has no such caller and stays unnamed.
 */
const PRODUCT_ROOTS = ["src/", "scripts/", "desktop/"] as const;

export function productCallerFamily(callerPath: string | undefined): string | undefined {
  if (callerPath === undefined) return undefined;
  return PRODUCT_ROOTS.some(root => callerPath.startsWith(root)) ? `source:${callerPath}` : undefined;
}

export interface RunningCase {
  /** True between a case's `beforeEach` and `afterEach`; a line printed outside one cannot fail anything. */
  inCase: boolean;
  /** The repository-relative path of the running test file, when known. */
  file: string | undefined;
  /** Each test file's allowed families. */
  allowlist: Readonly<Record<string, readonly string[]>>;
}

export type OperatorLineVerdict =
  | { kind: "quiet" }
  | { kind: "print"; refusal: string | undefined };

/** The prefix of the CI timing record a test prints on purpose; it must reach the job log. */
const DELIBERATE_RECORD = /^\[test-phase\] /;
/**
 * The always-on stall monitor warns whenever the serving thread is held for 1 s or more, and records each tick
 * more than 50 ms late at info level. Whether a case does either depends on runner load, so neither the suite
 * default gate nor per-file console capture fails on them; tests of the monitor itself assert the lines directly.
 */
export const EVENT_LOOP_STALL =
  /^\[opencodex\] level=(?:warn event=event_loop\.stall stall_ms=\d+ |info event=event_loop\.late_tick pid=\d+ )/;
export const PROMPT_CACHE_PREFIX_LINE =
  /^\[opencodex\] level=info event=prompt_cache\.prefix request_id=ocx-[a-f0-9]{32} (?:outbound_items=\d+ )?outbound_prefix=(?:first|match|shorter|truncated|uncomparable|changed(?: inbound_prefix=(?:match|changed|shorter|uncomparable))?(?: inbound_change=\d+\.[a-z_0-9.\[\]]+)?(?: inbound_non_marker_change=(?:none|\d+\.[a-z_0-9.\[\]]+))?(?: outbound_change=\d+\.[a-z_0-9.\[\]]+)?)(?: outbound_predecessor_request_id=ocx-[a-f0-9]{32})?(?: codex_lb_send_id=[a-f0-9]{32})?$/;

/** Decide whether a console line stays out of the run output (`quiet`) or prints, and whether it fails the case. */
export function judgeOperatorLine(firstLine: string, running: RunningCase, callerPath?: string): OperatorLineVerdict {
  if (DELIBERATE_RECORD.test(firstLine)) return { kind: "print", refusal: undefined };
  if (EVENT_LOOP_STALL.test(firstLine)) return { kind: "quiet" };
  const family = operatorLogFamilyOf(firstLine) ?? productCallerFamily(callerPath);
  if (family === undefined) {
    return { kind: "print", refusal: running.inCase ? `no operator-log family names this line: ${firstLine}` : undefined };
  }
  if (!running.inCase) return { kind: "quiet" };
  if (running.file !== undefined && running.allowlist[running.file]?.includes(family)) return { kind: "quiet" };
  return { kind: "print", refusal: `${family} is not listed for ${running.file ?? "this file"}: ${firstLine}` };
}
