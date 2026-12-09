/** Native Messages beta schemas. One table owns caller admission and body-field pairing. */
type Rec = Record<string, unknown>;
function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";
export const COMPACT_BETA = "compact-2026-01-12";
export const COMPACT_ON_DEMAND_BETA = "compact-2026-09-04";
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
/** Server-side refusal fallback, whose `fallbacks: "default"` form needs this exact date. It is the
 * proxy's own opt-in on the translated lane, never a caller-forwarded beta: a fallback bills at the
 * serving model's rates and keeps sticky-routing state, which the passthrough allowlist excludes.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback */
export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Claude Code auto mode: server-side review of tool calls; the review context rides in the
 * top-level `safeguards` field and the verdicts come back in `message_delta.delta.safeguard_results`. */
export const DANGEROUS_TOOL_USE_BETA = "dangerous-tool-use-2026-09-03";

interface BetaBodyPair {
  beta: string;
  path: readonly string[];
  nativeClientOnly: boolean;
  hasBeta?: (sentBetas: ReadonlySet<string>) => boolean;
  accepts?: (body: Rec) => boolean;
  forWire?: (value: unknown, toolNames?: ReadonlyMap<string, string>, sentBetas?: ReadonlySet<string>) => unknown;
}

/** Both schemas are supported on the first-party Messages endpoint (key and OAuth).
 * Cloud vendor endpoints and third-party compatible hosts have separate beta contracts.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking */
export const ANTHROPIC_BETA_BODY_PAIRS: readonly BetaBodyPair[] = [
  {
    beta: CONTEXT_MANAGEMENT_BETA, path: ["context_management"], nativeClientOnly: true,
    hasBeta: sentBetas => sentBetas.has(CONTEXT_MANAGEMENT_BETA) || sentBetas.has(COMPACT_BETA),
    forWire: contextManagementForWire,
  },
  {
    beta: COMPACT_ON_DEMAND_BETA, path: ["compaction"], nativeClientOnly: true,
  },
  {
    beta: DANGEROUS_TOOL_USE_BETA, path: ["safeguards"], nativeClientOnly: true,
  },
  {
    beta: THINKING_BINDING_BETA, path: ["thinking", "block_binding"], nativeClientOnly: false,
    accepts: body => isRec(body.thinking) && (body.thinking.type === "adaptive" || body.thinking.type === "enabled"),
  },
];

/** Filter `compact_*` vs non-compact edits to match admitted betas and rewrite OAuth `exclude_tools`. Copy-on-write. */
export function contextManagementForWire(
  value: unknown,
  oauthToolNames?: ReadonlyMap<string, string>,
  sentBetas?: ReadonlySet<string>,
): unknown {
  if (!isRec(value) || !Array.isArray(value.edits)) return value;
  const allowCompact = !sentBetas || sentBetas.has(COMPACT_BETA);
  const allowContextManagement = !sentBetas || sentBetas.has(CONTEXT_MANAGEMENT_BETA);
  const callerToWire = oauthToolNames?.size
    ? new Map([...oauthToolNames].map(([wire, caller]) => [caller, wire]))
    : undefined;
  let changed = false;
  const edits: unknown[] = [];
  for (const edit of value.edits) {
    if (isRec(edit) && typeof edit.type === "string") {
      const isCompact = edit.type.startsWith("compact_");
      if (isCompact ? !allowCompact : !allowContextManagement) {
        changed = true;
        continue;
      }
    } else if (!allowContextManagement) {
      changed = true;
      continue;
    }
    if (!callerToWire || !isRec(edit) || !Array.isArray(edit.exclude_tools)) {
      edits.push(edit);
      continue;
    }
    let renamed = false;
    const exclude_tools = edit.exclude_tools.map((name: unknown) => {
      const wire = typeof name === "string" ? callerToWire.get(name) ?? name : name;
      if (wire !== name) renamed = true;
      return wire;
    });
    if (renamed) {
      changed = true;
      edits.push({ ...edit, exclude_tools });
    } else {
      edits.push(edit);
    }
  }
  if (!changed) return value;
  return value.edits.length > 0 && edits.length === 0 ? undefined : { ...value, edits };
}

function valueAt(body: Rec, path: readonly string[]): unknown {
  let value: unknown = body;
  for (const key of path) value = isRec(value) ? value[key] : undefined;
  return value;
}

/** Replace or omit one known schema path, cloning only changed ancestors. */
function withValue(body: Rec, path: readonly string[], value: unknown): Rec {
  const [key, ...rest] = path;
  if (key === undefined) return body;
  if (rest.length > 0) {
    if (!isRec(body[key])) return body;
    const nested = withValue(body[key], rest, value);
    return nested === body[key] ? body : { ...body, [key]: nested };
  }
  if (value === body[key]) return body;
  const out = { ...body };
  if (value === undefined) delete out[key];
  else out[key] = value;
  return out;
}

/** Apply after all header merges: no beta-gated field can outlive its effective beta.
 * A beta without its optional field is valid (e.g. thinking transformation diagnostics).
 * Operator headers remain trusted, but cannot turn a compatible host into first-party support.
 */
export function pairAnthropicBetaBody(
  wireBody: Rec,
  source: Readonly<Rec>,
  betaHeader: string | undefined,
  firstParty: boolean,
  oauthToolNames?: ReadonlyMap<string, string>,
): Rec {
  const sentBetas = new Set((betaHeader ?? "").split(",").map(beta => beta.trim().toLowerCase()));
  let out = wireBody;
  for (const pair of ANTHROPIC_BETA_BODY_PAIRS) {
    const allowed = firstParty
      && (pair.hasBeta ? pair.hasBeta(sentBetas) : sentBetas.has(pair.beta))
      && (!pair.accepts || pair.accepts(wireBody));
    const value = allowed ? valueAt(source, pair.path) : undefined;
    out = withValue(
      out,
      pair.path,
      pair.forWire && value !== undefined ? pair.forWire(value, oauthToolNames, sentBetas) : value,
    );
  }
  return out;
}
