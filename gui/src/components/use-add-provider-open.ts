import { useEffect, useEffectEvent, useRef, type RefObject } from "react";

/**
 * Opens the add-provider dialog as a native modal, moves focus to its first control, and
 * returns focus to whatever opened it on close. `aliveRef` tells async OAuth work whether
 * the modal is still mounted.
 */
export function useAddProviderOpen({ dialogRef, cardRef, onOpen }: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  cardRef: RefObject<HTMLDivElement | null>;
  onOpen: (() => void) | undefined;
}) {
  const aliveRef = useRef(true);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const announceOpen = useEffectEvent(() => { onOpen?.(); });

  useEffect(() => {
    aliveRef.current = true;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    announceOpen();
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    const card = cardRef.current;
    if (card) {
      const focusable = card.querySelector<HTMLElement>(
        "input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      );
      if (focusable) focusable.focus();
    }
    return () => {
      aliveRef.current = false;
      previousFocusRef.current?.focus();
    };
  }, [dialogRef, cardRef]);

  return aliveRef;
}
