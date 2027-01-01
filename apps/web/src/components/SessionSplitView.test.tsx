// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { addSessionSplit, conversationPane, splitPaneId } from "../session-split-layout.js";
import { SESSION_LINK_DRAG_MIME } from "./composer-internal-drop.js";
import type { SessionView } from "../model.js";
import { SESSION_SPLIT_DRAG_TYPE, ratioWithPixelMinimum, sessionSplitMinimumSize, SessionSplitView } from "./SessionSplitView.js";

const sessions = [
  { id: "one", name: "One" },
  { id: "two", name: "Two" }
] as unknown as readonly SessionView[];

describe("SessionSplitView", () => {
  it("renders a recursive layout with real pane slots and an accessible gutter", () => {
    const layout = addSessionSplit({}, "two", "one", "right");
    const markup = renderToStaticMarkup(<SessionSplitView
      layout={layout}
      currentSessionId="one"
      focusedSessionId="two"
      sessions={sessions}
      t={(key) => key}
      renderPane={(sessionId) => <main>Pane {sessionId}</main>}
      onLayoutChange={() => undefined}
      onFocus={() => undefined}
      onClose={() => undefined}
      onDropSession={() => undefined}
    />);
    expect(markup).toContain('role="separator"');
    expect(markup).toContain("Pane one");
    expect(markup).toContain("Pane two");
  });

  it("keeps both descendants above their pixel minimum when space permits", () => {
    expect(ratioWithPixelMinimum(0.01, 1_000, "row")).toBeCloseTo(280 / 994);
    expect(ratioWithPixelMinimum(0.99, 1_000, "row")).toBeCloseTo(1 - (280 / 994));
    expect(ratioWithPixelMinimum(0.1, 800, "column")).toBeCloseTo(220 / 794);
    expect(ratioWithPixelMinimum(0.1, 300, "column")).toBe(0.5);
  });

  it("reports only the mounted task when a split contracts to tabs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", undefined);
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_200);
    const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(700);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const layout = addSessionSplit({}, "two", "one", "right");
    const publish = vi.fn();
    function Split() {
      const [focused, setFocused] = useState("one");
      return <SessionSplitView layout={layout} currentSessionId="one" focusedSessionId={focused} sessions={sessions}
        t={(key) => key} renderPane={sessionId => <main data-pane-id={sessionId}>Pane {sessionId}</main>}
        onVisibleSessionIdsChange={publish} onFocus={setFocused} onLayoutChange={() => undefined}
        onClose={() => undefined} onDropSession={() => undefined} />;
    }
    const mountedIds = () => [...container.querySelectorAll<HTMLElement>("main[data-pane-id]")].map(pane => pane.dataset.paneId);
    try {
      await act(async () => root.render(<Split />));
      expect(new Set(mountedIds())).toEqual(new Set(["one", "two"]));
      expect(publish).toHaveBeenLastCalledWith(mountedIds());
      width.mockReturnValue(360);
      await act(async () => window.dispatchEvent(new Event("resize")));
      expect(mountedIds()).toEqual(["one"]);
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
      expect(publish).toHaveBeenLastCalledWith(["one"]);
      const second = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "Two")!;
      await act(async () => second.click());
      expect(mountedIds()).toEqual(["two"]);
      expect(publish).toHaveBeenLastCalledWith(["two"]);
      width.mockReturnValue(1_200);
      await act(async () => window.dispatchEvent(new Event("resize")));
      expect(publish).toHaveBeenLastCalledWith(mountedIds());
    } finally {
      await act(async () => root.unmount());
      container.remove();
      width.mockRestore(); height.mockRestore(); vi.unstubAllGlobals();
    }
    expect(publish).toHaveBeenLastCalledWith(undefined);
  });

  it("publishes no viewed task for a compact group tab even if its group id matches a real task", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", undefined);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const target = { kind: "group", source: "computer-a", id: "two" } as const;
    const layout = addSessionSplit({}, target, "one", "right");
    const pane = conversationPane(layout, target)!;
    const publish = vi.fn();
    try {
      await act(async () => root.render(<SessionSplitView layout={layout} currentSessionId="one" focusedSessionId={splitPaneId(pane)}
        sessions={sessions} conversationNames={new Map([[pane.key, "Room A"]])}
        t={key => key} renderPane={id => <main>{id}</main>} onVisibleSessionIdsChange={publish}
        onFocus={vi.fn()} onLayoutChange={vi.fn()} onClose={vi.fn()} onDropSession={vi.fn()} />));
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Room A");
      expect(publish).toHaveBeenLastCalledWith([]);
      expect(publish).not.toHaveBeenCalledWith(["two"]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("accounts for nested descendants before deciding whether to degrade", () => {
    const two = addSessionSplit({}, "two", "one", "right");
    const three = addSessionSplit(two, "three", "two", "bottom");
    expect(sessionSplitMinimumSize(three.root)).toEqual({ width: 566, height: 446 });
    expect(ratioWithPixelMinimum(0.2, 900, "row", 280, 566)).toBeCloseTo(280 / 894);
  });

  it("yields split drop zones when dragging a session link chip over the pane composer and re-activates outside", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", undefined);
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_200);
    const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(700);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const onDropSession = vi.fn();

    function createDragEvent(type: string, clientX: number, clientY: number, includeLinkMime = true): Event {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
      const types = includeLinkMime ? [SESSION_SPLIT_DRAG_TYPE, SESSION_LINK_DRAG_MIME] : [SESSION_SPLIT_DRAG_TYPE];
      Object.defineProperty(event, "dataTransfer", {
        configurable: true,
        value: {
          types,
          dropEffect: "none",
          getData: (mime: string) => mime === SESSION_SPLIT_DRAG_TYPE ? "two" : "http://127.0.0.1:4318/#/tasks/two"
        }
      });
      return event;
    }

    try {
      await act(async () => root.render(<SessionSplitView
        layout={{}}
        currentSessionId="one"
        focusedSessionId="one"
        sessions={sessions}
        t={(key) => key}
        renderPane={() => <main>
          <div className="timeline">Messages</div>
          <div className="composer">Composer</div>
        </main>}
        onLayoutChange={() => undefined}
        onFocus={() => undefined}
        onClose={() => undefined}
        onDropSession={onDropSession}
      />));

      const pane = container.querySelector<HTMLElement>(".session-split-pane")!;
      const composer = container.querySelector<HTMLElement>(".composer")!;
      vi.spyOn(composer, "getBoundingClientRect").mockReturnValue({
        x: 100, y: 500, left: 100, top: 500, right: 900, bottom: 650, width: 800, height: 150,
        toJSON: () => ({})
      });

      // Dragging outside the composer activates the split drop zones.
      const outsideOver = createDragEvent("dragover", 300, 200);
      await act(async () => { pane.dispatchEvent(outsideOver); });
      expect(outsideOver.defaultPrevented).toBe(true);
      expect(pane.classList.contains("is-drag-target")).toBe(true);
      expect(pane.querySelector(".session-split-drop-zones")).not.toBeNull();

      // Moving pointer inside .composer yields without calling preventDefault and hides split drop zones.
      const insideComposerOver = createDragEvent("dragover", 400, 560);
      await act(async () => { composer.dispatchEvent(insideComposerOver); });
      expect(insideComposerOver.defaultPrevented).toBe(false);
      expect(pane.classList.contains("is-drag-target")).toBe(false);
      expect(pane.querySelector(".session-split-drop-zones")).toBeNull();

      // Moving pointer back outside .composer inside the pane re-activates split drop zones.
      const outsideAgain = createDragEvent("dragover", 300, 250);
      await act(async () => { pane.dispatchEvent(outsideAgain); });
      expect(outsideAgain.defaultPrevented).toBe(true);
      expect(pane.classList.contains("is-drag-target")).toBe(true);
      const dropZone = pane.querySelector<HTMLElement>(".session-split-drop-zone.is-right")!;
      expect(dropZone).not.toBeNull();

      // Even if a drop zone is still mounted at the instant the pointer crosses into .composer, drop yields.
      const dropInsideComposer = createDragEvent("drop", 450, 560);
      await act(async () => { dropZone.dispatchEvent(dropInsideComposer); });
      expect(dropInsideComposer.defaultPrevented).toBe(false);
      expect(onDropSession).not.toHaveBeenCalled();

      // Re-activate outside and drop onto the right split zone -> invokes onDropSession.
      await act(async () => { pane.dispatchEvent(createDragEvent("dragover", 300, 250)); });
      const activeRightZone = pane.querySelector<HTMLElement>(".session-split-drop-zone.is-right")!;
      const dropOutsideComposer = createDragEvent("drop", 300, 250);
      await act(async () => { activeRightZone.dispatchEvent(dropOutsideComposer); });
      expect(dropOutsideComposer.defaultPrevented).toBe(true);
      expect(onDropSession).toHaveBeenCalledExactlyOnceWith("two", "one", "right");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      width.mockRestore();
      height.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
