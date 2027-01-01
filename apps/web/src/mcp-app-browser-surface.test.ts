// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mountBrowserMcpSurface } from "./mcp-app-browser-surface.js";
import type { McpAppBrowserSurface } from "./model.js";

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
const settle = async () => { for (let count = 0; count < 8; count++) await Promise.resolve(); };

it("keeps bridge capabilities in the trusted client and fences App messages and late polls", async () => {
  const frame = document.body.appendChild(document.createElement("iframe")), abort = new AbortController();
  const polls: Array<(value: unknown) => void> = [];
  const invoke = vi.fn((request: Parameters<McpAppBrowserSurface["invoke"]>[0]): Promise<unknown> => request.op === "poll"
    ? new Promise(resolve => { polls.push(resolve); }) : Promise.resolve({}));
  const backgroundRequest = vi.fn(), present = vi.fn(), openLink = vi.fn(async () => {}), failed = vi.fn();
  const dispose = mountBrowserMcpSurface(frame, Promise.resolve({ html: "<p>private App</p>", policy: "default-src 'none'", invoke }),
    { signal: abort.signal, present, openLink, failed, backgroundRequest });
  const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  await settle();
  const send = (data: unknown, source: MessageEventSource = frame.contentWindow!, origin = "null") =>
    window.dispatchEvent(new MessageEvent("message", { data, source, origin }));
  send({ jsonrpc: "2.0", id: 1, method: "ping" }, window);
  send({ jsonrpc: "2.0", id: 2, method: "ping" }, frame.contentWindow!, "https://other.example");
  send({ jsonrpc: "2.0", method: "ui/notifications/sandbox-failed" });
  send({ type: "joko:mcp-app-link", id: "forged", url: "https://unapproved.example" });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    send({ jsonrpc: "2.0", id: 4, method: "tools/call" });
    send({ jsonrpc: "2.0", method: "ui/notifications/size-changed" });
    expect(backgroundRequest).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ jsonrpc: "2.0", id: 4,
      error: { code: -32000, message: "MCP_APP_VIEW_UNAVAILABLE" } }, "*");
    post.mockClear();
  } finally { hidden.mockRestore(); }
  send({ jsonrpc: "2.0", id: 3, method: "ping" });
  await settle();
  expect(invoke.mock.calls.filter(([request]) => request.op === "message")).toEqual([[{ op: "message", message: { jsonrpc: "2.0", id: 3, method: "ping" } }]]);
  expect(openLink).not.toHaveBeenCalled(); expect(failed).not.toHaveBeenCalled();
  const context = { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { displayMode: "fullscreen" } };
  polls.shift()!([{ seq: 1, message: context }]); await settle();
  expect(present).toHaveBeenCalledExactlyOnceWith(context); expect(post).toHaveBeenCalledWith(context, "*");
  abort.abort(); dispose();
  const before = post.mock.calls.length;
  polls.shift()!([{ seq: 2, message: { jsonrpc: "2.0", method: "late" } }]); await settle();
  send({ jsonrpc: "2.0", id: 4, method: "ping" });
  expect(post.mock.calls.length).toBe(before);
  expect(invoke.mock.calls.filter(([request]) => request.op === "message")).toHaveLength(1);
});

it("keeps app presentation separate from host navigation and validates the exact grant and lifetime", async () => {
  const frame = document.body.appendChild(document.createElement("iframe")), abort = new AbortController();
  const url = "joko://task/target?message=reply";
  const present = vi.fn(), openLink = vi.fn(async () => {}), failed = vi.fn();
  const grants = [{ url: url + "x", validForMs: 3000 }, { url, validForMs: 0 }, { url, validForMs: 30001 }, { url, validForMs: 3000 }];
  const release = Promise.withResolvers<unknown>();
  const invoke = vi.fn((request: Parameters<McpAppBrowserSurface["invoke"]>[0]): Promise<unknown> => {
    if (request.op === "poll") return request.after === 0 ? release.promise : new Promise(() => {});
    return Promise.resolve(request.op === "open-link" ? grants.shift() : {});
  });
  const dispose = mountBrowserMcpSurface(frame, Promise.resolve({ html: "<p>Form</p>", policy: "default-src 'none'", invoke }),
    { signal: abort.signal, present, openLink, failed });
  await settle();
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: {
    jsonrpc: "2.0", method: "ui/notifications/initialized", type: "joko:mcp-app-link", id: "fake", url
  } }));
  expect(present).toHaveBeenCalledExactlyOnceWith({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: undefined });
  expect(openLink).not.toHaveBeenCalled();
  release.resolve([1, 2, 3, 4].map(seq => ({ seq, openLink: { id: String(seq), url } })));
  await vi.waitFor(() => expect(invoke.mock.calls.filter(([request]) => request.op === "link-result").map(([request]) => request))
    .toEqual([1, 2, 3, 4].map(seq => ({ op: "link-result", linkId: String(seq), success: seq === 4 }))));
  expect(openLink).toHaveBeenCalledExactlyOnceWith(url);
  expect(failed).not.toHaveBeenCalled();
  abort.abort(); dispose();
});
