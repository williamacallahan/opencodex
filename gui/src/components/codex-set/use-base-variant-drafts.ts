import { useEffect, useRef, useState } from "react";
import type { BaseVariantDto } from "./BaseVariantDialog";

/** One step of the ring: the default, then each authored variant, then an empty slot. */
export interface Slot {
  kind: "default" | "variant" | "new";
  variant?: BaseVariantDto;
}

/** The parked draft for a slot that has no saved value: an empty one is not dirty. */
export const NEW_SLOT_KEY = "new";

/**
 * Parked drafts, save reconciliation, and the parked-dirty flag for the base-variant ring.
 * The refs are returned because the dialog's save handler reads and updates them.
 */
export function useBaseVariantDrafts({ variants, editingKey, slot }: {
  variants: readonly BaseVariantDto[];
  editingKey: string | null;
  slot: Slot;
}) {
  const [title, setTitle] = useState(slot.variant?.title ?? "");
  const [body, setBody] = useState(slot.variant?.body ?? "");
  /**
   * Unsaved edits parked while the user swipes between slots.
   *
   * Same hazard as the custom-layer editor: ring navigation swaps the editor's
   * contents, so moving away from a half-written variant used to erase it. A draft
   * that differs from its slot's saved value is live user work - it is restored on
   * return, and it is part of what a close has to confirm.
   */
  const draftsRef = useRef(new Map<string, { title: string; body: string }>());
  const lastKeyRef = useRef(editingKey);
  /**
   * The slot the outgoing draft belongs to, kept because by the time a
   * transition runs its variant may already be gone from `variants` (a save
   * landing, or a delete), and the park check still needs its stored values.
   */
  const lastSlotRef = useRef(slot);
  /**
   * The save currently in flight, recorded so reconciliation can bind the
   * landing to a stable variant id — never to "the slot I navigated to happens
   * to carry the same text", which used to mistake an equal-content draft for
   * a completed save and drop it.
   */
  const pendingSaveRef = useRef<{ id: string | null; title: string; body: string } | null>(null);
  /**
   * Ids seen on the previous variants change. Starts empty rather than mapped
   * from `variants`: the mount effect runs before any save can be in flight,
   * and an eager initializer would pay a map+alloc on every render.
   */
  const prevIdsRef = useRef<ReadonlySet<string>>(new Set());
  const liveRef = useRef({ title, body });
  useEffect(() => { liveRef.current = { title, body }; }, [title, body]);

  /** Park outgoing work before reconciling the snapshot, in one ordered effect. */
  useEffect(() => {
    const previousIds = prevIdsRef.current;
    const nextIds = new Set(variants.map(v => v.id));
    const pendingSave = pendingSaveRef.current;
    const landed = pendingSave !== null && (pendingSave.id !== null
      ? variants.some(v => v.id === pendingSave.id && v.title === pendingSave.title && v.body === pendingSave.body)
      : variants.some(v => !previousIds.has(v.id) && v.title === (pendingSave.title || v.id) && v.body === pendingSave.body));

    if (lastKeyRef.current !== editingKey && lastKeyRef.current !== null) {
      const outgoing = liveRef.current;
      const saved = variants.find(v => v.id === lastKeyRef.current) ?? lastSlotRef.current.variant;
      const unedited = saved === undefined
        ? outgoing.title === "" && outgoing.body === ""
        : outgoing.title === saved.title && outgoing.body === saved.body;
      const deleted = lastKeyRef.current !== NEW_SLOT_KEY && !nextIds.has(lastKeyRef.current);
      const savedOutgoing = landed && pendingSave !== null
        && lastKeyRef.current === (pendingSave.id ?? NEW_SLOT_KEY)
        && outgoing.title === pendingSave.title && outgoing.body === pendingSave.body;
      if (unedited || deleted || savedOutgoing) draftsRef.current.delete(lastKeyRef.current);
      else draftsRef.current.set(lastKeyRef.current, outgoing);
    }

    // Reconciliation must follow parking: a removed id or the saved new slot
    // cannot be reintroduced by a later outgoing-draft effect.
    for (const key of [...draftsRef.current.keys()]) {
      if (key !== NEW_SLOT_KEY && !nextIds.has(key)) draftsRef.current.delete(key);
    }
    if (pendingSave && landed) draftsRef.current.delete(pendingSave.id ?? NEW_SLOT_KEY);
    if (pendingSave && (landed || (pendingSave.id !== null && !nextIds.has(pendingSave.id)))) {
      pendingSaveRef.current = null;
    }
    prevIdsRef.current = nextIds;

    if (lastKeyRef.current !== editingKey) {
      const parked = editingKey === null ? undefined : draftsRef.current.get(editingKey);
      setTitle(parked?.title ?? slot.variant?.title ?? "");
      setBody(parked?.body ?? slot.variant?.body ?? "");
    }
    lastKeyRef.current = editingKey;
    lastSlotRef.current = slot;
  }, [editingKey, setBody, setTitle, slot, variants]);

  /**
   * A parked draft that differs from its slot's stored value still counts as
   * unsaved work. The visible slot is excluded: its inputs supersede the parked
   * copy the moment the user navigates back to it.
   *
   * Ref refreshed by an effect, not computed in render: the drafts live in a
   * ref, and reading ref.current during render is what the react-compiler rule
   * rejects.
   */
  const parkedDirtyRef = useRef(false);
  useEffect(() => {
    parkedDirtyRef.current = ([...draftsRef.current].some(([key, draft]) => {
      if (key === editingKey) return false;
      if (key === NEW_SLOT_KEY) return draft.title !== "" || draft.body !== "";
      const saved = variants.find(candidate => candidate.id === key);
      return saved === undefined || draft.title !== saved.title || draft.body !== saved.body;
    }));
  }, [editingKey, variants, title, body]);

  return { title, setTitle, body, setBody, draftsRef, lastKeyRef, pendingSaveRef, liveRef, parkedDirtyRef };
}
