import { afterAll } from "bun:test";
import { API } from "typescript/async";

// The synchronous transport needs Node's private stdio handles on POSIX.
export function openUpdateLintParser(): API {
  const api = new API();
  afterAll(() => api[Symbol.asyncDispose]());
  return api;
}
