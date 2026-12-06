import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { withAssetDeadline } from "../src/asset-deadline";

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test("a stalled module rejects at the deadline, not before", async () => {
  jest.useFakeTimers();
  const clearTimer = spyOn(globalThis, "clearTimeout");
  let settled = false;
  const result = withAssetDeadline(new Promise<never>(() => {})).then(
    () => { settled = true; return null; },
    (error: Error) => { settled = true; return error; },
  );
  jest.advanceTimersByTime(29_999);
  await Promise.resolve();
  expect(settled).toBe(false);
  jest.advanceTimersByTime(1);
  expect((await result)?.message).toBe("Page module load timed out after 30000 ms");
  expect(clearTimer).toHaveBeenCalledTimes(1);
});

test("settled module imports preserve their result and clear their timer", async () => {
  jest.useFakeTimers();
  const clearTimer = spyOn(globalThis, "clearTimeout");
  const module = { default: "page" };
  const failure = new Error("import rejected");
  expect(await withAssetDeadline(Promise.resolve(module), 100)).toBe(module);
  await expect(withAssetDeadline(Promise.reject(failure), 100)).rejects.toBe(failure);
  expect(clearTimer).toHaveBeenCalledTimes(2);
});
