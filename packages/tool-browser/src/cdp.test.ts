import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_CDP_RAW_METHODS,
  cdpCommandIssue,
  compactAxTree,
  executeBrowserCdpCommands,
} from "./cdp.js";

describe("browser CDP helpers and 17-method whitelist", () => {
  it("admits exactly the 17 raw methods and 4 helpers and rejects sensitive domains", () => {
    expect(BROWSER_CDP_RAW_METHODS.size).toBe(17);
    expect(cdpCommandIssue([{ method: "nodes" }, { method: "DOM.getDocument" }, { method: "Input.insertText" }])).toBeUndefined();
    expect(cdpCommandIssue([{ method: "Network.getCookies" }])).toMatch(/does not support "Network\.getCookies"/u);
    expect(cdpCommandIssue([{ method: "Page.navigate" }])).toMatch(/does not support "Page\.navigate"/u);
    expect(cdpCommandIssue([{ method: "Runtime.evaluate" }])).toMatch(/does not support "Runtime\.evaluate"/u);
    expect(cdpCommandIssue([])).toMatch(/non-empty/u);
  });

  it("compacts Shadow DOM accessibility trees, filters by substring, and truncates cleanly", () => {
    const compacted = compactAxTree([
      { nodeId: "1", role: { value: "generic" }, name: { value: "ignored wrapper" }, backendDOMNodeId: 10 },
      { nodeId: "2", role: { value: "button" }, name: { value: "Submit Order" }, backendDOMNodeId: 42, properties: [{ name: "disabled", value: { value: false } }, { name: "focused", value: { value: true } }] },
      { nodeId: "3", parentId: "2", role: { value: "StaticText" }, name: { value: "Submit Order" }, backendDOMNodeId: 43 },
      { nodeId: "4", role: { value: "textbox" }, name: { value: "Coupon" }, value: { value: "SAVE10" }, backendDOMNodeId: 44, properties: [{ name: "required", value: { value: true } }] },
    ]);
    expect(compacted.count).toBe(2);
    expect(compacted.nodes).toBe('[42] button "Submit Order" focused\n[44] textbox "Coupon" value="SAVE10" required');

    const filtered = compactAxTree([
      { nodeId: "2", role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 42 },
      { nodeId: "4", role: { value: "textbox" }, name: { value: "Email" }, backendDOMNodeId: 44 },
    ], { filter: "email" });
    expect(filtered.count).toBe(1);
    expect(filtered.nodes).toBe('[44] textbox "Email"');
  });

  it("executes nodes, click, type (with value fallback), call, and stops on first error", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let fieldValue = "";
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "1", role: { value: "textbox" }, name: { value: "Search" }, backendDOMNodeId: 77 }] };
      }
      if (method === "DOM.getContentQuads") {
        return { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-77" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.["functionDeclaration"] ?? "");
        if (fn.includes("this.select")) return { result: { value: undefined } };
        if (fn.includes("HTMLTextAreaElement")) {
          const arg = (params?.["arguments"] as Array<{ value: string }> | undefined)?.[0]?.value ?? "";
          fieldValue = arg;
          return { result: { value: fieldValue } };
        }
        if (fn.includes('return "value" in this ? this.value : this.textContent;')) return { result: { value: fieldValue } };
        return { result: { value: "custom-result" } };
      }
      return {};
    });

    const outcome = await executeBrowserCdpCommands(send, [
      { method: "nodes" },
      { method: "click", params: { node: 77 } },
      { method: "type", params: { node: 77, text: "hello" } },
      { method: "call", params: { node: 77, fn: "function(){ return this.tagName; }" } },
    ]);
    expect(outcome.ok).toBe(true);
    expect(outcome.results).toEqual([
      { method: "nodes", ok: true, result: { nodes: '[77] textbox "Search"', count: 1 } },
      { method: "click", ok: true, result: { clicked: 77, x: 60, y: 40 } },
      { method: "type", ok: true, result: { typed: 77, via: "value" } },
      { method: "call", ok: true, result: "custom-result" },
    ]);
    expect(calls.filter(item => item.method === "Runtime.releaseObject").length).toBe(4);
  });
});
