import type { Pointer } from "bun:ffi";

/**
 * The kernel `flock` the config owner lock and the archive object locks share: lazily loaded from libc,
 * always non-blocking, released by the kernel when the last descriptor of the open file description closes
 * (so closing the descriptor, or the holder dying, drops it). Linux and macOS only; anywhere `flock` cannot
 * be loaded or fails, every call answers `failed` and callers decide what that costs them.
 */
const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;

/** `locked`, `contended` (another open file description holds a conflicting lock), or `failed` (any other error, or no `flock`). */
export type FlockResult = "locked" | "contended" | "failed";
type Flock = (fd: number, operation: number) => FlockResult;
let flockFn: Flock | null | undefined;

function loadFlock(): Flock | null {
  if (flockFn !== undefined) return flockFn;
  const linux = process.platform === "linux";
  const library = linux ? "libc.so.6" : process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : null;
  flockFn = null;
  if (library === null) return null;
  // errno is thread-local, so it is read through the libc accessor right after the failed call.
  const errnoSymbol = linux ? "__errno_location" : "__error";
  const EWOULDBLOCK = linux ? 11 : 35;
  try {
    const { dlopen, FFIType, read } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen(library, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      [errnoSymbol]: { args: [], returns: FFIType.ptr },
    });
    const errnoAt = libc.symbols[errnoSymbol] as () => Pointer | null;
    flockFn = (fd, operation) => {
      if (libc.symbols.flock(fd, operation) === 0) return "locked";
      const at = errnoAt();
      return at !== null && read.i32(at, 0) === EWOULDBLOCK ? "contended" : "failed";
    };
  } catch {
    // musl, a missing libc, or a runtime without bun:ffi: no lock evidence.
  }
  return flockFn;
}

/** Whether `flock` loaded on this platform; false means every {@link tryFileFlock} answers `failed`. */
export const fileFlockAvailable = (): boolean => loadFlock() !== null;

/** Take a shared or exclusive lock on the open file description of `fd` without waiting. */
export function tryFileFlock(fd: number, mode: "shared" | "exclusive"): FlockResult {
  return loadFlock()?.(fd, (mode === "shared" ? LOCK_SH : LOCK_EX) | LOCK_NB) ?? "failed";
}
