import { useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

/** Horizontal travel, in px, before a drag counts as a swipe. */
const SWIPE_THRESHOLD = 48;

/** Pointer-swipe and ArrowLeft/ArrowRight navigation for the base-variant ring; inert while `frozen`. */
export function useBaseVariantSwipe(step: (delta: number) => void, frozen: boolean) {
  /**
   * Pointer swipe. The intent check is horizontal-DOMINANT, not merely past-threshold:
   * without it a vertical scroll inside a long prompt body registers as a swipe and
   * throws the user onto another variant mid-read.
   */
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const onPointerDown = (event: ReactPointerEvent) => {
    dragStart.current = { x: event.clientX, y: event.clientY };
  };
  const onPointerUp = (event: ReactPointerEvent) => {
    const start = dragStart.current;
    dragStart.current = null;
    if (!start || frozen) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < SWIPE_THRESHOLD) return;
    if (Math.abs(dx) <= Math.abs(dy)) return;
    step(dx < 0 ? 1 : -1);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (frozen) return;
    // Only when focus is NOT in a text field, or typing in the body would navigate.
    const tag = (event.target as HTMLElement).tagName;
    if (tag === "TEXTAREA" || tag === "INPUT") return;
    if (event.key === "ArrowLeft") { event.preventDefault(); step(-1); }
    if (event.key === "ArrowRight") { event.preventDefault(); step(1); }
  };

  return { onPointerDown, onPointerUp, onKeyDown };
}
