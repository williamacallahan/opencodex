/// <reference path="./bun-jsc-debug-snapshot.d.ts" />
import { generateHeapSnapshotForDebugging, type DebugHeapSnapshot } from "bun:jsc";

/**
 * Whether a live strong path still runs from the heap roots to named payload targets, read from one debug heap
 * snapshot instead of from a garbage-collection race.
 *
 * A test anchors one object holding three named properties on a test-only global: `response`, `reader` and
 * `witness`. The witness holds the payload targets under their own property names, so the snapshot finds them
 * without depending on collection, size or string identity. The walk starts at the synthetic root and at every
 * root the snapshot lists, follows every recorded edge, and never expands the witness: `witness -> body` is the
 * instrumentation, while `response -> callback -> request -> body` is the retention under test.
 *
 * Limit: this proves JavaScript ownership. It does not prove that native backing storage held through another view
 * was released, so "no recorded path" is not universal proof that the bytes are freeable.
 */
export interface HeapPathTarget { readonly name: string; readonly nodeId: number }

const NODE_STRIDE = 7;
const EDGE_STRIDE = 4;

/** Returns the first retaining path to any target as printable text, or undefined when none exists. */
export function firstRetainingPath(
  anchorGlobal: string,
  targetNames: readonly string[],
  snapshot: DebugHeapSnapshot = generateHeapSnapshotForDebugging(),
): string | undefined {
  const { nodes, nodeClassNames, edges, edgeTypes, edgeNames, roots, labels } = snapshot;
  const classOf = new Map<number, string>();
  for (let at = 0; at < nodes.length; at += NODE_STRIDE) classOf.set(nodes[at] as number, nodeClassNames[nodes[at + 2] as number] ?? "?");

  interface Edge { to: number; kind: string; name: string }
  const outgoing = new Map<number, Edge[]>();
  for (let at = 0; at < edges.length; at += EDGE_STRIDE) {
    const [from, to, typeIndex, data] = [edges[at]!, edges[at + 1]!, edges[at + 2]!, edges[at + 3]!];
    const kind = edgeTypes[typeIndex] ?? "?";
    const name = kind === "Property" || kind === "Variable" ? (edgeNames[data] ?? "?") : kind === "Index" ? String(data) : "";
    let list = outgoing.get(from);
    if (!list) { list = []; outgoing.set(from, list); }
    list.push({ to, kind, name });
  }
  const propertyTarget = (from: number, name: string): number | undefined =>
    outgoing.get(from)?.find(edge => edge.kind === "Property" && edge.name === name)?.to;

  // The anchor object: the one reachable object that names all three of response, reader and witness.
  const globalNode = [...outgoing.entries()].find(([, list]) => list.some(edge => edge.kind === "Property" && edge.name === anchorGlobal));
  if (!globalNode) throw new Error(`the snapshot has no global property ${anchorGlobal}`);
  const anchor = propertyTarget(globalNode[0], anchorGlobal)!;
  const witness = propertyTarget(anchor, "witness");
  if (witness === undefined) throw new Error("the anchor has no witness");
  for (const name of ["response", "reader"]) {
    if (propertyTarget(anchor, name) === undefined) throw new Error(`the anchor has no ${name}`);
  }
  const targets = new Map<number, string>();
  for (const name of targetNames) {
    const node = propertyTarget(witness, name);
    if (node === undefined) throw new Error(`the witness has no target ${name}`);
    targets.set(node, name);
  }

  // Every root the snapshot lists is a strong one (StrongHandles, StrongReferences, ProtectedValues): the conservative
  // stack scan is not recorded as a root, so a stale stack word never seeds this walk. A target that is itself a listed
  // root is therefore retained and is reported at once; targets are checked on every edge and at every seed,
  // independently of whether the node was already visited.
  const rootReason = new Map<number, string>();
  for (let at = 0; at < roots.length; at += 3) rootReason.set(roots[at]!, labels[roots[at + 1]!] ?? "root");
  const parent = new Map<number, { from: number; edge: Edge } | null>();
  const queue: number[] = [];
  let firstHit: string | undefined;
  const seed = (id: number) => {
    if (targets.has(id) && rootReason.has(id)) firstHit ??= `payload ${targets.get(id)} is a heap root (${rootReason.get(id)}): ${classOf.get(id)}#${id}`;
    if (!parent.has(id)) { parent.set(id, null); queue.push(id); }
  };
  seed(0);
  for (const id of rootReason.keys()) seed(id);
  const stepText = (from: number, edge: Edge, to: number) =>
    `${classOf.get(from)}#${from} -[${edge.kind}${edge.name ? `:${edge.name}` : ""}]-> ${classOf.get(to)}#${to}`;
  const stepsTo = (node: number): string[] => {
    const steps: string[] = [];
    for (let link = parent.get(node); link; link = parent.get(node)) { steps.push(stepText(link.from, link.edge, node)); node = link.from; }
    return steps.reverse();
  };
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    if (current === witness) continue;
    for (const edge of outgoing.get(current) ?? []) {
      if (targets.has(edge.to)) {
        firstHit ??= `payload ${targets.get(edge.to)} is still reachable from the heap roots:\n  ${[...stepsTo(current), stepText(current, edge, edge.to)].join("\n  ")}`;
      }
      if (parent.has(edge.to)) continue;
      parent.set(edge.to, { from: current, edge });
      queue.push(edge.to);
    }
  }
  // The anchor only names the response and the reader; the check is that the roots really reach them, or a path
  // to a target could never exist and the assertion would pass vacuously.
  for (const name of ["response", "reader"]) {
    if (!parent.has(propertyTarget(anchor, name)!)) throw new Error(`the ${name} is not reachable from the heap roots`);
  }
  return firstHit;
}
