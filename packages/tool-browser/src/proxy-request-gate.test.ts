import { EventEmitter } from "node:events";
import type { BrowserContext } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { BrowserProxyRequestGate } from "./proxy-request-gate.js";
import { parseBrowserProxyServer, type BrowserProxyLookup } from "./proxy.js";

class BrowserPipe extends EventEmitter {
  readonly continued: string[] = [];
  error?: { readonly code: number; readonly message: string };

  async send(method: string, params: { readonly message: string; readonly sessionId: string }): Promise<unknown> {
    if (method === "Target.getTargets") return { targetInfos: [{ targetId: "page", type: "page" }] };
    if (method === "Target.attachToTarget") return { sessionId: "tab" };
    if (method !== "Target.sendMessageToTarget") return {};
    const command = JSON.parse(params.message) as { readonly id: number; readonly method: string; readonly params: { readonly requestId: string } };
    let response: object = { id: command.id, result: {} };
    if (command.method === "Fetch.continueRequest") {
      this.continued.push(command.params.requestId);
      if (this.error !== undefined) response = { id: command.id, error: this.error };
    }
    queueMicrotask(() => this.receive(response, params.sessionId));
    return {};
  }

  pause(requestId: string): void {
    this.receive({ method: "Fetch.requestPaused", params: { requestId, request: { url: "https://example.com/" } } });
  }

  receive(message: object, sessionId = "tab"): void {
    this.emit("event", { method: "Target.receivedMessageFromTarget", params: { sessionId, message: JSON.stringify(message) } });
  }

  async detach(): Promise<void> {}
}

function fixture() {
  const pipe = new BrowserPipe();
  const lookup = (async () => [{ address: "93.184.215.14", family: 4 }]) as unknown as BrowserProxyLookup;
  const failure = vi.fn();
  const context = { browser: () => ({ newBrowserCDPSession: async () => pipe }) } as unknown as BrowserContext;
  const gate = new BrowserProxyRequestGate(context, parseBrowserProxyServer("http://proxy.example:8080", ["example.com"]), failure, lookup);
  return { pipe, failure, gate };
}

describe("Browser proxy request settlement", () => {
  it("keeps the gate active when Chromium has already retired the paused request", async () => {
    const { pipe, failure, gate } = fixture();
    try {
      await gate.start();
      pipe.error = { code: -32602, message: "Invalid InterceptionId." };
      pipe.pause("ended");
      await vi.waitFor(() => expect(pipe.continued).toEqual(["ended"]));
      delete pipe.error;
      pipe.pause("next");
      await vi.waitFor(() => expect(pipe.continued).toEqual(["ended", "next"]));
      expect(failure).not.toHaveBeenCalled();
      expect(gate.active).toBe(true);
    } finally { await gate.dispose(); }
  });

  it("retires an active gate when the Fetch domain fails", async () => {
    const { pipe, failure, gate } = fixture();
    try {
      await gate.start();
      pipe.error = { code: -32000, message: "Fetch domain is not enabled" };
      pipe.pause("active");
      await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce());
      expect(gate.active).toBe(false);
    } finally { await gate.dispose(); }
  });
});
