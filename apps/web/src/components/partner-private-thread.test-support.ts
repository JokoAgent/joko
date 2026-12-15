import { vi } from "vitest";

export function observePrivateThreadHeaders() {
  type Entry = Pick<IntersectionObserverEntry, "target" | "isIntersecting" | "intersectionRatio">;
  const observers = new Set<{ elements: Set<Element>; callback: (entries: Entry[]) => void }>();
  vi.stubGlobal("IntersectionObserver", class {
    private readonly subscription: { elements: Set<Element>; callback: (entries: Entry[]) => void };
    constructor(callback: (entries: Entry[]) => void) {
      this.subscription = { elements: new Set(), callback };
      observers.add(this.subscription);
    }
    observe(target: Element) { this.subscription.elements.add(target); }
    disconnect() { observers.delete(this.subscription); }
  });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  return {
    focused,
    show: (...sequences: number[]) => {
      for (const { elements, callback } of observers) callback([...elements].map(target => {
        const isIntersecting = sequences.includes(Number((target as HTMLElement).dataset.privateReadSequence));
        return { target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 };
      }));
    }
  };
}
