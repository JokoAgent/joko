import { createContext, useLayoutEffect, useRef, useState, type RefObject } from "react";

interface Request {
  readonly identity: string;
  readonly sessionId: string;
}

/** Only an explicit locate request may open a folded task group. */
export const SidebarLocationContext = createContext<Request | undefined>(undefined);

export function useSidebarTaskLocation(listRef: RefObject<HTMLElement | null>, identity: string | undefined) {
  const [request, setRequest] = useState<Request>();
  const highlighted = useRef<() => void>(undefined);
  const current = request?.identity === identity ? request : undefined;
  useLayoutEffect(() => () => highlighted.current?.(), [identity]);
  useLayoutEffect(() => {
    if (!request) return;
    const list = listRef.current;
    const view = list?.ownerDocument.defaultView;
    if (!list || !view || !current) { setRequest(undefined); return; }
    const started = view.performance.now();
    let frame: number;
    const retire = () => {
      view.cancelAnimationFrame(frame);
      setRequest(previous => previous === current ? undefined : previous);
    };
    const reveal = () => {
      if (!list.isConnected || list.ownerDocument.visibilityState === "hidden" ||
        list.closest("[hidden],[inert]") || list.ownerDocument.body.classList.contains("modal-open")) { retire(); return; }
      const target = Array.from(list.querySelectorAll<HTMLElement>('.session-row [data-session-id][aria-current="page"]:not([data-machine-profile])'))
        .find(row => row.dataset.sessionId === current.sessionId && !row.closest("[hidden],[inert],[aria-hidden=true]"));
      if (!target) {
        // Owner preferences can arrive after opening the device and schedule.
        if (view.performance.now() - started < 1_000) frame = view.requestAnimationFrame(reveal);
        else retire();
        return;
      }
      const bounds = list.getBoundingClientRect(), row = target.getBoundingClientRect();
      list.scrollTop += row.top + row.height / 2 - bounds.top - list.clientHeight / 2;
      highlighted.current?.();
      target.dataset.sidebarLocated = "true";
      const clear = () => {
        view.clearTimeout(timer);
        delete target.dataset.sidebarLocated;
        if (highlighted.current === clear) highlighted.current = undefined;
      };
      const timer = view.setTimeout(clear, 1_500);
      highlighted.current = clear;
      retire();
    };
    frame = view.requestAnimationFrame(reveal);
    for (const type of ["pointerdown", "keydown", "wheel", "touchmove"]) view.addEventListener(type, retire, true);
    return () => {
      view.cancelAnimationFrame(frame);
      for (const type of ["pointerdown", "keydown", "wheel", "touchmove"]) view.removeEventListener(type, retire, true);
    };
  }, [current, listRef, request]);
  return { current, locate: (sessionId: string) => {
    if (identity) setRequest({ identity, sessionId });
  } };
}

export function useRevealScheduleGroup(request: Request | undefined, containsCurrent: boolean, expand: () => void): void {
  const opened = useRef<Request>(undefined);
  useLayoutEffect(() => {
    if (!request || !containsCurrent || opened.current === request) return;
    opened.current = request;
    expand();
  }, [request, containsCurrent, expand]);
}
