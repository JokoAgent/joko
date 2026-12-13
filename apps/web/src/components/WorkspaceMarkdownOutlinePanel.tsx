import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { ListTree, X } from "lucide-react";

import { OUTLINE_TOGGLE_MIN_HEADINGS, type MarkdownOutlineItem } from "./workspace-markdown-outline.js";
import { IconButton } from "./ui.js";

const RAIL_MIN_WIDTH = 720;
const AUTO_SHOW_HEADINGS = 3;

export function WorkspaceMarkdownOutlinePanel({ filePath, items, label, closeLabel, onSelectLine, searchOpen = false }: {
  readonly filePath?: string;
  readonly items: readonly MarkdownOutlineItem[];
  readonly label: string;
  readonly closeLabel: string;
  readonly onSelectLine: (line: number) => void;
  readonly searchOpen?: boolean;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [railPreference, setRailPreference] = useState<boolean>();
  const [activeLine, setActiveLine] = useState<number>();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const available = items.length >= OUTLINE_TOGGLE_MIN_HEADINGS;
  const rail = wide && (railPreference ?? items.length >= AUTO_SHOW_HEADINGS);
  const popover = !wide && !searchOpen && open;
  const restoreFocus = useRef(false);

  useLayoutEffect(() => {
    // Measure the whole stage so opening the rail cannot change its own threshold.
    const stage = rootRef.current?.parentElement;
    if (!stage) return;
    const measure = () => setWide(stage.clientWidth >= RAIL_MIN_WIDTH);
    measure();
    const Observer = stage.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [available]);

  useLayoutEffect(() => {
    setOpen(false);
    setActiveLine(undefined);
    setRailPreference(undefined);
  }, [filePath]);

  useLayoutEffect(() => {
    if (wide || searchOpen || !available) setOpen(false);
    if (restoreFocus.current) {
      triggerRef.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
    }
  }, [wide, searchOpen, available, rail, open]);

  useEffect(() => {
    if (!popover) return;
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
  }, [popover]);

  if (!available) return null;
  const minLevel = Math.min(...items.map((item) => item.level));

  return <div ref={rootRef} className="workspace-markdown-outline" data-rail={rail || undefined}>
    {!rail && !searchOpen && <IconButton
      buttonRef={triggerRef}
      className="workspace-markdown-outline__toggle"
      label={label}
      aria-expanded={popover}
      aria-controls={popover ? panelId : undefined}
      onClick={() => wide ? setRailPreference(true) : setOpen(current => !current)}
    >
      <ListTree aria-hidden="true" />
    </IconButton>}
    {(rail || popover) && <nav id={panelId} className="workspace-markdown-outline__panel" aria-label={label}>
      <header className="workspace-markdown-outline__header">
        <strong>{label}</strong>
        <IconButton label={closeLabel} onClick={() => {
          restoreFocus.current = !searchOpen;
          if (rail) setRailPreference(false);
          else setOpen(false);
        }}>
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
