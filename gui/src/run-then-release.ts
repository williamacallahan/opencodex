/**
 * Await `run`, then call `release` whether it resolved or threw, after `run`'s own
 * synchronous tail and before the caller continues.
 *
 * Callbacks that guard an in-flight flag use this instead of an inline `try`/`finally`: the
 * React Compiler lowers a `finally` without a `catch` incompletely and then reports the
 * callback's hook dependencies as unnecessary.
 */
export async function runThenRelease<T>(run: () => Promise<T>, release: () => void): Promise<T> {
  try {
    return await run();
  } finally {
    release();
  }
}
