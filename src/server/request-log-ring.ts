/**
 * Head-indexed O(1) ring buffer backing the in-memory request log and its parallel ledger
 * position array. Avoids repeated O(N) `Array.prototype.shift()` copies on eviction while
 * exposing a lazily cached dense snapshot for read callers.
 */
export class RequestLogRing<TEntry, TPos> {
  private entries: Array<TEntry | undefined> = [];
  private positions: Array<TPos | undefined> = [];
  private head = 0;
  private cachedEntries: TEntry[] | undefined;

  get length(): number {
    return this.entries.length - this.head;
  }

  oldest(): TEntry | undefined {
    return this.head < this.entries.length ? this.entries[this.head] : undefined;
  }

  push(entry: TEntry, position: TPos): void {
    this.entries.push(entry);
    this.positions.push(position);
    this.cachedEntries = undefined;
  }

  shift(): TEntry | undefined {
    if (this.head >= this.entries.length) return undefined;
    const entry = this.entries[this.head];
    this.entries[this.head] = undefined;
    this.positions[this.head] = undefined;
    this.head += 1;
    if (this.head === this.entries.length) {
      this.entries.length = 0;
      this.positions.length = 0;
      this.head = 0;
    } else if (this.head >= 256 && this.head * 2 >= this.entries.length) {
      this.entries.splice(0, this.head);
      this.positions.splice(0, this.head);
      this.head = 0;
    }
    this.cachedEntries = undefined;
    return entry;
  }

  filterInPlace(keep: (entry: TEntry, position: TPos) => boolean): void {
    let kept = 0;
    for (let index = this.head; index < this.entries.length; index += 1) {
      const entry = this.entries[index] as TEntry;
      const position = this.positions[index] as TPos;
      if (!keep(entry, position)) continue;
      this.entries[kept] = entry;
      this.positions[kept] = position;
      kept += 1;
    }
    this.entries.length = kept;
    this.positions.length = kept;
    this.head = 0;
    this.cachedEntries = undefined;
  }

  toArray(): TEntry[] {
    if (this.cachedEntries) return this.cachedEntries;
    const snapshot = this.entries.slice(this.head) as TEntry[];
    this.cachedEntries = snapshot;
    return snapshot;
  }

  clear(): void {
    this.entries.length = 0;
    this.positions.length = 0;
    this.head = 0;
    this.cachedEntries = undefined;
  }
}
