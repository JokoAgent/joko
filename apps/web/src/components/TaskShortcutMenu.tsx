import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Gamepad2, Globe, LoaderCircle, PanelsTopLeft } from "lucide-react";
import { TaskShortcutFeed, type TaskShortcutItem, type TaskShortcutState } from "@joko/connection-transport";
import type { ExtensionCardApi, TimelineItemView } from "../model.js";
import type { RunAction, Translator } from "./types.js";
import { IconButton } from "./ui.js";

const icons = { gamepad: Gamepad2, globe: Globe, panel: PanelsTopLeft };

export function TaskShortcutMenu({ sessionId, read, timeline, catalogRevision, runAction, t }: {
  readonly sessionId: string;
  readonly read?: () => ExtensionCardApi | undefined;
  readonly timeline: readonly TimelineItemView[];
  readonly catalogRevision: bigint;
  readonly runAction: RunAction;
  readonly t: Translator;
}) {
  const change = useMemo(() => JSON.stringify(timeline.flatMap(row => {
    const card = row.extensionCard;
    return card?.sessionId === sessionId ? [[row.id, card.cardId, card.updatedAt?.seconds.toString(), card.updatedAt?.nanos]] : [];
  })), [timeline, sessionId]);
  const [state, setState] = useState<TaskShortcutState>({ items: [] });
  const [open, setOpen] = useState(false);
  const scope = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  const feed = useRef<TaskShortcutFeed | undefined>(undefined), latest = useRef(read);
  latest.current = read;
  const feedback = useRef({ runAction, t });
  feedback.current = { runAction, t };
  const menuId = useId();
  useLayoutEffect(() => {
    const retire = () => { feed.current?.dispose(); feed.current = undefined; };
    const sync = () => {
      retire(); setState({ items: [] }); setOpen(false);
      if (document.hidden) return;
      let access;
      try { access = latest.current?.()?.taskShortcuts?.(sessionId); } catch { return; }
      if (!access) return;
      const source = new TaskShortcutFeed(access, next => {
        setState(next);
        if (next.items.length < 2) setOpen(false);
      }, failure => {
        if (source !== feed.current || document.hidden) return;
        feedback.current.runAction("shortcut-ack:" + sessionId, async () => {
          throw new Error(feedback.current.t(failure === "rejected" ? "extensionCards.actionRejected" : "extensionCards.actionUnconfirmed"));
        });
      });
      feed.current = source;
      source.start();
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", retire);
    window.addEventListener("pageshow", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", retire);
      window.removeEventListener("pageshow", sync);
      retire();
    };
  }, [sessionId]);
  const previous = useRef({ change, catalogRevision });
  useLayoutEffect(() => {
    if (previous.current.change === change && previous.current.catalogRevision === catalogRevision) return;
    previous.current = { change, catalogRevision };
    feed.current?.changed();
  }, [change, catalogRevision]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => { if (!scope.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);
  const focusLast = useRef(false);
  const enabled = () => Array.from(scope.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? []);
  useLayoutEffect(() => {
    if (open) enabled().at(focusLast.current ? -1 : 0)?.focus();
  }, [open]);
  const send = (item: TaskShortcutItem) => {
    const source = feed.current;
    if (!source || document.hidden || state.busy || state.refreshing || item.pending) return;
    if (open) { setOpen(false); button.current?.focus(); }
    runAction("task-shortcut:" + sessionId, async () => {
      if (source !== feed.current || document.hidden) return;
      const failure = await source.send(item);
      if (failure && source === feed.current && !document.hidden) {
        throw new Error(t(failure === "rejected" ? "extensionCards.actionRejected" : "extensionCards.actionUnconfirmed"));
      }
    });
  };
  const first = state.items[0];
  if (!first) return null;
  const single = state.items.length === 1;
  const label = single ? first.label : t("extensionCards.taskShortcuts");
  const Icon = state.busy ? LoaderCircle : icons[state.items.some(item => item.icon === "gamepad") ? "gamepad" : first.icon];
  const busy = Boolean(state.busy || state.refreshing) || state.items.every(item => item.pending);
  if (single) return <IconButton label={label} aria-busy={busy} disabled={busy} onClick={() => send(first)}>
    <Icon aria-hidden="true" />
  </IconButton>;
  return <div ref={scope} className="header-menu" onKeyDown={event => {
    if (event.key === "Escape" && open) {
      event.preventDefault(); event.stopPropagation(); setOpen(false); button.current?.focus(); return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    focusLast.current = event.key === "ArrowUp" || event.key === "End";
    if (!open) { setOpen(true); return; }
    const items = enabled(), index = items.findIndex(item => item === document.activeElement);
    const target = event.key === "Home" ? 0 : event.key === "End" ? -1 : (index + (focusLast.current ? -1 : 1)) % items.length;
    items.at(target)?.focus();
  }}>
    <IconButton buttonRef={button} label={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      aria-busy={busy} disabled={busy} onClick={() => { focusLast.current = false; setOpen(value => !value); }}><Icon aria-hidden="true" /></IconButton>
    {open && <div role="menu" id={menuId} aria-label={label} className="menu-popover menu-popover--right session-header-menu__popover">
      {state.items.map(item => {
        const ItemIcon = icons[item.icon];
        return <button key={item.cardId} type="button" role="menuitem" disabled={item.pending || !!state.busy || state.refreshing}
          onClick={() => send(item)}><ItemIcon aria-hidden="true" /><span>{item.label}</span></button>;
      })}
    </div>}
  </div>;
}
