import { useEffect, useRef, type ReactNode } from "react";
import { cx } from "./cx";

export interface ActionMenuProps {
  /** Підпис для читачів екрана («Інші дії»). */
  label: string;
  children: ReactNode;
  className?: string;
}

/**
 * Компактне меню «⋯» для повторних і додаткових дій (на `<details>`, працює й без JavaScript).
 * Закривається кліком поза меню та клавішею Escape. Діалоги підтвердження всередині меню (ConfirmSubmitButton)
 * лишаються в DOM-дереві меню, тож клік у діалозі меню не закриває.
 */
export function ActionMenu({ label, children, className }: ActionMenuProps) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const el = ref.current;
      if (el?.open && e.target instanceof Node && !el.contains(e.target)) el.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      if (e.key === "Escape" && el?.open && !el.querySelector("dialog[open]")) {
        el.open = false;
        el.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  return (
    <details ref={ref} className={cx("ot-action-menu", className)}>
      <summary className="ot-button ot-button--secondary ot-button--md ot-action-menu__toggle" aria-label={label} title={label}>
        <span aria-hidden="true">⋯</span>
      </summary>
      <div className="ot-action-menu__panel" role="group" aria-label={label}>
        {children}
      </div>
    </details>
  );
}
