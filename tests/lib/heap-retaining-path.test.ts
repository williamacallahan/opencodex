import { describe, expect, test } from "bun:test";
import type { DebugHeapSnapshot } from "bun:jsc";
import { firstRetainingPath } from "../helpers/heap-retaining-path";

/**
 * The walker's own cases, on a hand-built snapshot in the debug format (seven entries per node, four per edge, three per
 * root): the global (node 1) holds an anchor (2) naming a response (3), a reader (4) and a witness (5); the witness
 * names the payload target `body` (6).
 */
const EDGE = { internal: 0, property: 1 } as const;
const NAMES = ["anchor", "response", "reader", "witness", "body", "callback"] as const;
const name = (value: (typeof NAMES)[number]) => NAMES.indexOf(value);

function snapshot(options: { rootReachesGlobal?: boolean; targetIsRoot?: boolean; responseHoldsTarget?: boolean }): DebugHeapSnapshot {
  const { rootReachesGlobal = true, targetIsRoot = false, responseHoldsTarget = false } = options;
  const nodes: number[] = [];
  for (let id = 0; id <= 6; id++) nodes.push(id, 16, id === 0 ? 0 : 1, 0, 0, 0, 0);
  const edges: number[] = [];
  const edge = (from: number, to: number, type: number, data = 0) => edges.push(from, to, type, data);
  if (rootReachesGlobal) edge(0, 1, EDGE.internal);
  edge(1, 2, EDGE.property, name("anchor"));
  edge(2, 3, EDGE.property, name("response"));
  edge(2, 4, EDGE.property, name("reader"));
  edge(2, 5, EDGE.property, name("witness"));
  edge(5, 6, EDGE.property, name("body"));
  if (responseHoldsTarget) edge(3, 6, EDGE.property, name("callback"));
  return {
    version: 3, type: "GCDebugging", nodes, nodeClassNames: ["<root>", "Object"], edges, edgeTypes: ["Internal", "Property"],
    edgeNames: [...NAMES], roots: targetIsRoot ? [6, 1, 0] : [], labels: ["", "StrongReferences"],
  };
}

describe("firstRetainingPath", () => {
  test("a target that is neither a root nor reachable from the response is released", () => {
    expect(firstRetainingPath("anchor", ["body"], snapshot({}))).toBeUndefined();
  });

  test("a target reachable from the response is reported with the path", () => {
    const path = firstRetainingPath("anchor", ["body"], snapshot({ responseHoldsTarget: true }));
    expect(path).toContain("payload body is still reachable");
    expect(path).toContain("-[Property:callback]->");
  });

  test("a target that is itself a listed root is reported, even when it is also reachable from the response", () => {
    expect(firstRetainingPath("anchor", ["body"], snapshot({ targetIsRoot: true }))).toContain("payload body is a heap root (StrongReferences)");
    expect(firstRetainingPath("anchor", ["body"], snapshot({ targetIsRoot: true, responseHoldsTarget: true }))).toContain("payload body is a heap root");
  });

  test("a response that the roots do not reach fails instead of passing vacuously", () => {
    expect(() => firstRetainingPath("anchor", ["body"], snapshot({ rootReachesGlobal: false }))).toThrow("response is not reachable");
  });
});
