import { useEffect, useId, useRef, useState, type JSX } from "react";
import { ListTree, X } from "lucide-react";

import { OUTLINE_TOGGLE_MIN_HEADINGS, type MarkdownOutlineItem } from "./workspace-markdown-outline.js";
import { IconButton } from "./ui.js";

export function WorkspaceMarkdownOutlinePanel({ filePath, items, label, closeLabel, onSelectLine }: {
  readonly filePath?: string;
  readonly items: readonly MarkdownOutlineItem[];
  readonly label: string;
  readonly closeLabel: string;
  readonly onSelectLine: (line: number) => void;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [activeLine, setActiveLine] = useState<number>();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    setOpen(false);
    setActiveLine(undefined);
  }, [filePath]);

  useEffect(() => {
    if (!open) return;
    const ownerDocument = rootRef.current?.ownerDocument ?? document;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Yield Escape to foreground modal dialogs or menus.
      if (ownerDocument.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"], [role="menu"], [role="listbox"]') !== null) {
        return;
      }
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    ownerDocument.addEventListener("pointerdown", onPointerDown, true);
    ownerDocument.addEventListener("keydown", onKeyDown);
    return () => {
      ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
      ownerDocument.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (items.length < OUTLINE_TOGGLE_MIN_HEADINGS) return null;
  const minLevel = Math.min(...items.map((item) => item.level));

  return <div ref={rootRef} className="workspace-markdown-outline">
    <IconButton
      buttonRef={triggerRef}
      className="workspace-markdown-outline__toggle"
      label={label}
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      onClick={() => setOpen((current) => !current)}
    >
      <ListTree aria-hidden="true" />
    </IconButton>
    {open && <nav id={panelId} className="workspace-markdown-outline__panel" aria-label={label}>
      <header className="workspace-markdown-outline__header">
        <strong>{label}</strong>
        <IconButton label={closeLabel} onClick={() => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); }}>
          <X aria-hidden="true" />
        </IconButton>
      </header>
      <ul className="workspace-markdown-outline__list">
        {items.map((item) => {
          const isActive = activeLine === item.line;
          return (
            <li key={item.id} style={{ paddingLeft: `${Math.max(0, item.level - minLevel) * 12}px` }}>
              <button
                type="button"
                title={item.text}
                aria-current={isActive ? "location" : undefined}
                className={isActive ? "is-active" : undefined}
                onClick={() => {
                  setActiveLine(item.line);
                  onSelectLine(item.line);
                  setOpen(false);
                }}
              >
                <span>{item.text}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>}
  </div>;
}
