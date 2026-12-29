import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MobileState } from "./mobile-client";

type Page = Pick<MobileState, "window" | "historyEnd" | "windowHasNewer">;

/** Some native scrolls (including the status-bar shortcut) move the list
 * without drag callbacks. Stationary layout events do not extend the wait. */
class ReadingMotion {
  #last?: number;
  #until = 0;
  #drag = false;
  #coasting = false;

  begin() { this.#drag = true; this.#coasting = false; }
  release() { this.#drag = false; this.#until = Date.now() + 160; }
  coast(active: boolean) { this.#coasting = active; }
  sample(y: number, positioning: boolean) {
    if (!Number.isFinite(y)) return;
    if (y !== this.#last && !positioning) this.#until = Date.now() + 160;
    this.#last = y;
  }
  moving() { return this.#drag || this.#coasting || Date.now() < this.#until; }
  reset() { this.#last = undefined; this.#until = 0; this.#drag = this.#coasting = false; }
}

/** Only defer a genuine prepend. The client preserves the original Event
 * objects when extending a detached page. Clearing the window can also mean
 * revocation, deletion or a history reset and must always take effect now. */
export function useMobileHistoryViewport(incoming: Page, owner: string | undefined, target: string | undefined) {
  const detached = incoming.window !== undefined;
  const motion = useMemo(() => new ReadingMotion(), [owner, detached]);
  const previous = useRef<{ motion: ReadingMotion; page: Page; target?: string; anchored: boolean } | undefined>(undefined);
  const [, release] = useState(0);
  const prior = previous.current;
  const retargeted = target !== undefined && target !== prior?.target;
  const same = owner && prior?.motion === motion && !retargeted ? prior : undefined;
  const rows = same?.page.window, next = incoming.window;
  const index = rows?.length && next && next.length > rows.length ? next.indexOf(rows[0]!) : -1;
  const prepended = !!rows && !!next && index > 0 && rows.every((row, i) => row === next[index + i]);
  const held = prepended && motion.moving();
  const page = held ? same!.page : incoming;
  const anchored = prepended || !!same?.anchored;
  useLayoutEffect(() => {
    if (retargeted) motion.reset();
    previous.current = { motion, page: { window: page.window, historyEnd: page.historyEnd, windowHasNewer: page.windowHasNewer },
      target, anchored };
  });
  useEffect(() => {
    if (!held) return;
    const timer = setInterval(() => {
      if (!motion.moving()) release(value => value + 1);
    }, 80);
    return () => clearInterval(timer);
  }, [held, motion]);
  return { window: page.window, historyEnd: page.historyEnd, hasNewer: page.windowHasNewer, held, anchored, motion };
}
