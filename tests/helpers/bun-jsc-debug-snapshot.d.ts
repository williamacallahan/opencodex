/**
 * `bun:jsc` exports `generateHeapSnapshotForDebugging` at runtime in Bun 1.4.4 (it returns a snapshot whose `type` is
 * "GCDebugging"), but bun-types 1.4.4 does not declare it. This declares only that function and its recorded shape:
 * seven entries per node (id, size, class index, flags, label index, cell address, wrapper address), four per edge
 * (from id, to id, edge type index, name or index data) and three per root.
 */
export {};

declare module "bun:jsc" {
  interface DebugHeapSnapshot {
    readonly version: number;
    readonly type: string;
    readonly nodes: ReadonlyArray<number | string>;
    readonly nodeClassNames: readonly string[];
    readonly edges: readonly number[];
    readonly edgeTypes: readonly string[];
    readonly edgeNames: readonly string[];
    readonly roots: readonly number[];
    readonly labels: readonly string[];
  }
  function generateHeapSnapshotForDebugging(): DebugHeapSnapshot;
}
