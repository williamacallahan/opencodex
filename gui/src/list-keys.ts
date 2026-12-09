/**
 * React keys for a list whose rows have no unique id of their own.
 *
 * A key built from the array position changes whenever a row is inserted or removed ahead of it,
 * so React would reuse the wrong row's state. The key here is the row's own content, with a
 * counter appended only to a repeat of the same content, which keeps every key unique without
 * tying it to where the row sits.
 */
export function keyedByOccurrence<T>(items: readonly T[], contentOf: (item: T) => string): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map(item => {
    const content = contentOf(item);
    const occurrence = (seen.get(content) ?? 0) + 1;
    seen.set(content, occurrence);
    return { item, key: occurrence === 1 ? content : `${content}#${occurrence}` };
  });
}
