// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { SidebarScrollAnchor } from "./SidebarScrollAnchor.js";

function renderList() {
  const host = document.createElement("div");
  document.body.append(host);
  const list = createRef<HTMLElement>();
  const root = createRoot(host);
  const render = (rows: readonly [string, number][], owner = "node", disabled = false) => act(async () => {
    root.render(<SidebarScrollAnchor list={list} scope={owner} disabled={disabled} label="Tasks">
      {rows.map(([key, top]) => <div key={key} className="session-row">
        <button data-session-id="same-task" data-machine-profile={key} data-top={top}>{key}</button>
      </div>)}
    </SidebarScrollAnchor>);
  });
  const start = async () => {
    await render([["first", 0], ["second", 40], ["third", 80]]);
    const node = list.current!;
    Object.defineProperties(node, { clientHeight: { value: 100 }, scrollHeight: { value: 600 } });
    node.scrollTop = 200;
    for (const button of node.querySelectorAll("button")) {
      button.getBoundingClientRect = () => new DOMRect(0, Number(button.dataset.top), 100, 40);
    }
    return node;
  };
  return { start, render, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

describe("sidebar scroll anchoring", () => {
  it("preserves the largest surviving part of the window after a pinned row appears", async () => {
    const view = renderList();
    try {
      const node = await view.start();
      await view.render([["new", 0], ["first", 50], ["second", 90], ["third", 170]]);
      expect(node.scrollTop).toBe(250);
      node.dispatchEvent(new Event("scroll"));
      await view.render([["other machine", 0], ["first", 0], ["second", 40]]);
      expect(node.scrollTop).toBe(200);
    } finally { await view.close(); }
  });

  it("prioritizes the operated row and never swaps it for a namesake from another device", async () => {
    const view = renderList();
    try {
      const node = await view.start();
      node.querySelectorAll("button")[2]!.focus();
      await view.render([["first", 50], ["second", 90], ["third", 60]]);
      expect(node.scrollTop).toBe(180);
      await view.render([["first", 50], ["second", 90], ["same-title", 180]]);
      expect(node.scrollTop).toBe(180);
    } finally { await view.close(); }
  });

  it.each(["top", "owner", "search", "wheel", "drag", "native scroll"])("leaves %s in control of the viewport", async mode => {
    const view = renderList();
    try {
      const node = await view.start();
      if (mode === "top") node.scrollTop = 0;
      if (mode === "wheel") node.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      if (mode === "drag") node.dispatchEvent(new Event("dragend", { bubbles: true }));
      if (mode === "native scroll") node.dispatchEvent(new Event("scroll"));
      const previous = node.scrollTop;
      await view.render([["first", 60], ["second", 100], ["third", 140]], mode === "owner" ? "another" : "node", mode === "search");
      expect(node.scrollTop).toBe(previous);
    } finally { await view.close(); }
  });

  it("clamps late changes to the end of the list", async () => {
    const view = renderList();
    try {
      const node = await view.start();
      node.scrollTop = 475;
      await view.render([["first", 60], ["second", 100], ["third", 140]]);
      expect(node.scrollTop).toBe(500);
    } finally { await view.close(); }
  });
});
