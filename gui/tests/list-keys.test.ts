import { expect, test } from "bun:test";
import { keyedByOccurrence } from "../src/list-keys";

test("repeated content gets a counter and a row keeps its key when another row is inserted before it", () => {
  const before = keyedByOccurrence(["a", "b", "a"], value => value);
  expect(before.map(row => row.key)).toEqual(["a", "b", "a#2"]);

  const after = keyedByOccurrence(["c", "a", "b", "a"], value => value);
  expect(after.map(row => row.key)).toEqual(["c", "a", "b", "a#2"]);
  expect(after.filter(row => before.some(old => old.key === row.key)).map(row => row.key)).toEqual(["a", "b", "a#2"]);
});
