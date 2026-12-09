import type { CSSProperties, RefObject } from "react";
import { cn } from "./lib/utils";

interface ListboxOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
}

/** The open listbox of a `Select`: one button per option, the active one highlighted. */
export function SelectListbox({ menuRef, listboxId, className, label, style, options, value, activeIndex, disabled, optionId, onHighlight, onPick }: {
  menuRef: RefObject<HTMLDivElement | null>;
  listboxId: string;
  className: string;
  label?: string;
  style?: CSSProperties;
  options: ListboxOption[];
  value: string;
  activeIndex: number;
  disabled?: boolean;
  optionId: (index: number) => string;
  onHighlight: (index: number) => void;
  onPick: (index: number) => void;
}) {
  return (
    <div ref={menuRef} id={listboxId} className={className} role="listbox" aria-label={label} style={style}>
      {options.map((o, index) => (
        <button
          key={o.value}
          id={optionId(index)}
          type="button"
          role="option"
          tabIndex={-1}
          disabled={disabled || o.disabled}
          aria-disabled={o.disabled || undefined}
          aria-selected={o.value === value}
          data-value={o.value}
          className={cn(
            "select-option",
            o.value === value && "active",
            index === activeIndex && "select-option-active",
            o.disabled && "cursor-default opacity-45",
          )}
          onMouseEnter={() => { if (!o.disabled) onHighlight(index); }}
          onClick={() => onPick(index)}
        >{o.label}</button>
      ))}
    </div>
  );
}

/**
 * Keeps native constraint validation (`required` blocks submit) and form submission
 * (`name`) for a button-based control. Invisible and out of the tab order; when the
 * browser focuses it to report "please select", focus moves on to the trigger.
 */
export function SelectFormProxy({ name, required, disabled, value, onFocus }: {
  name?: string;
  required?: boolean;
  disabled?: boolean;
  value: string;
  onFocus: () => void;
}) {
  return (
    <input
      className="select-form-proxy"
      tabIndex={-1}
      aria-hidden="true"
      name={name}
      required={required}
      disabled={disabled}
      value={value}
      onChange={() => {}}
      onFocus={onFocus}
      style={{ position: "absolute", left: 0, bottom: 0, width: "100%", height: 1, opacity: 0, pointerEvents: "none", border: 0, padding: 0, margin: 0 }}
    />
  );
}
