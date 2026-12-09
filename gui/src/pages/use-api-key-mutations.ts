import type { Dispatch, SetStateAction } from "react";
import { createBoundedFetch } from "../bounded-fetch";
import type { RevealKeyResult } from "./api-keys-utils";

export type RotationSecret = { id: string; key: string; rotationId: string };

/** Delete and rename hold the detail pane's navigation lock while in flight,
 *  so they cannot be allowed to hang forever. Generous enough that a slow but
 *  live proxy still lands, short enough that a dead socket gives the UI back. */
export const MUTATION_TIMEOUT_MS = 15_000;

/** Bounded key mutations that report success to the detail pane instead of owning page state. */
export function useApiKeyMutations({ apiBase, setActionError, refreshKeys, setRotationSecret }: {
  apiBase: string;
  setActionError: (message: string | null) => void;
  refreshKeys: () => void;
  setRotationSecret: Dispatch<SetStateAction<RotationSecret | null>>;
}) {
  /** Resolves true only when the key is really gone, so the pane can stay put
   *  until then instead of navigating away from a failure. Bounded: this call
   *  holds the detail pane's navigation lock, so a connection that never
   *  answers would otherwise strand the rail, Back, and Overview for good. */
  const handleDelete = async (id: string): Promise<boolean> => {
    setActionError(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: bounded.signal,
      });
      if (!res.ok) return false;
      refreshKeys();
      return true;
    } catch {
      // Includes the timeout abort: the key may or may not be gone, so the
      // pane stays open on the row it was about and the next refresh decides.
      return false;
    } finally {
      bounded.clear();
    }
  };

  /** The full key for one row. Read-only, but bounded like the mutations so a
   *  stalled connection releases the cell's pending state. The 401/403 standing
   *  refusal is reported apart from transient failures so the list can offer
   *  the remedy — pairing — instead of a bare "try again". */
  const handleReveal = async (id: string): Promise<RevealKeyResult> => {
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys/reveal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: bounded.signal,
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 403) return { ok: false, kind: "denied" };
      if (!res.ok) return { ok: false, kind: "failed" };
      const body = await res.json() as { key?: unknown };
      return typeof body.key === "string" && body.key
        ? { ok: true, key: body.key }
        : { ok: false, kind: "failed" };
    } catch {
      return { ok: false, kind: "failed" };
    } finally {
      bounded.clear();
    }
  };

  /** Pessimistic: the name changes on screen only after the server accepts it,
   *  and a failure keeps the draft rather than discarding what was typed.
   *  Bounded for the same reason as delete — it holds the same lock. */
  const handleRename = async (id: string, name: string): Promise<boolean> => {
    setActionError(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, name }),
        signal: bounded.signal,
      });
      // The detail pane renders this failure next to the draft it concerns; a
      // page-level banner would say it twice and outlive the key.
      if (!res.ok) return false;
      refreshKeys();
      return true;
    } catch {
      return false;
    } finally {
      bounded.clear();
    }
  };

  const finishRotation = async (id: string, rotationId: string, operation: "commit" | "abort"): Promise<boolean> => {
    setActionError(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}${operation === "commit" ? "/api/keys/rotate/commit" : "/api/keys/rotate"}`, {
        method: operation === "commit" ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, rotationId }),
        signal: bounded.signal,
      });
      if (!res.ok) return false;
      setRotationSecret(current => current?.id === id ? null : current);
      refreshKeys();
      return true;
    } catch {
      return false;
    } finally {
      bounded.clear();
    }
  };

  return { handleDelete, handleReveal, handleRename, finishRotation };
}
