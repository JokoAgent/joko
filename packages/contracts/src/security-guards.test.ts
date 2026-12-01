import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DESKTOP_BOOTSTRAP_PROTOCOL_VERSION, parseDesktopBootstrapResponse } from "./desktop-bootstrap.js";
import { parseInputHandoffSubmission } from "./input-handoff-types.js";
import { richVisualStyle } from "./rich-answer-visual.js";
import { RichInteractionMemory, RichSubmissionController } from "./rich-answer.js";
import { extensionSettingsSdkSource } from "./extension-settings-bridge.js";

describe("contract security and parsing guards", () => {
  it("rejects non-loopback domains starting with 127. in Desktop bootstrap origins", () => {
    const token = Buffer.alloc(32, 7).toString("base64url");
    const base = {
      kind: "joko.desktop.bootstrap.response",
      protocolVersion: DESKTOP_BOOTSTRAP_PROTOCOL_VERSION,
      instanceId: randomUUID(),
      deviceId: randomUUID(),
      parentPid: 1234,
      serverId: "server-1",
      connectionId: "conn-1",
      authKey: token,
      issuedAt: 1_000,
      proof: token
    };
    expect(() => parseDesktopBootstrapResponse({ ...base, origin: "https://127.attacker.example" })).toThrow();
    expect(() => parseDesktopBootstrapResponse({ ...base, origin: "http://127.0.0.1.nip.io:8080" })).toThrow();
    expect(parseDesktopBootstrapResponse({ ...base, origin: "http://127.0.0.1:4318" }).origin).toBe("http://127.0.0.1:4318");
    expect(parseDesktopBootstrapResponse({ ...base, origin: "http://[::ffff:7f00:1]:4318" }).origin).toBe("http://[::ffff:7f00:1]:4318");
  });

  it("rejects prototype-special keys in input handoff submissions and enforces total budget", () => {
    const poisoned = JSON.parse('{"expectedRevision":1,"values":{"__proto__":"x","a":"' + "a".repeat(4000) + '","b":"' + "b".repeat(4000) + '","c":"' + "c".repeat(4000) + '"},"action":{"kind":"submit"}}');
    expect(() => parseInputHandoffSubmission(poisoned)).toThrow();
    expect(() => parseInputHandoffSubmission({
      expectedRevision: 1,
      values: { constructor: "x" },
      action: { kind: "submit" }
    })).toThrow();
  });

  it("ignores Object.prototype keys in richVisualStyle without throwing", () => {
    expect(richVisualStyle({
      id: "n1",
      kind: "group",
      props: { style: { toString: "x", valueOf: "y", textAlign: "center" } },
      children: []
    })).toEqual({ textAlign: "center" });
  });

  it("clears RichSubmissionController failed status when form text changes", async () => {
    const memory = new RichInteractionMemory();
    const controller = new RichSubmissionController(memory);
    await controller.submit("k1", "draft A", async () => false);
    expect(controller.status("k1", "draft A")).toBe("failed");
    expect(controller.status("k1", "draft B")).toBe("idle");
    expect(controller.status("k1", undefined)).toBe("idle");
  });

  it("replaces incremental password typing drafts without poisoning /kv saves with 1-char prefixes", async () => {
    const script = extensionSettingsSdkSource([]);
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const fakeWindow: Record<string, unknown> = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener: () => undefined,
      navigator: {},
      location: { origin: "https://settings.joko.invalid" },
      fetch: async () => new Response(null, { status: 404 }),
      parent: {
        postMessage: (message: unknown) => {
          const msg = message as { id: string };
          for (const fn of listeners.get("message") ?? []) {
            fn({ source: fakeWindow.parent, data: { type: "joko:extension-settings-response", version: 1, id: msg.id, ok: true, result: { ok: true } } });
          }
        }
      },
      crypto: globalThis.crypto
    };
    const run = new Function("window", "navigator", "location", "parent", "addEventListener", "removeEventListener", "crypto", script);
    run(fakeWindow, fakeWindow.navigator, fakeWindow.location, fakeWindow.parent, fakeWindow.addEventListener, fakeWindow.removeEventListener, fakeWindow.crypto);
    const target = { type: "password", value: "" };
    const emitInput = (value: string) => {
      target.value = value;
      for (const fn of listeners.get("input") ?? []) fn({ target });
    };
    for (const prefix of ["s", "sk", "sk-", "sk-secret-token"]) emitInput(prefix);
    const joko = fakeWindow.joko as { settings: (command: Record<string, unknown>) => Promise<unknown> };
    await expect(joko.settings({ kind: "routing.set", dataJson: JSON.stringify({ status: "enabled", name: "sample" }) })).resolves.toEqual({ ok: true });
    await expect(joko.settings({ kind: "routing.set", dataJson: JSON.stringify({ leaked: "sk-secret-token" }) })).rejects.toThrow("Secrets cannot be saved");
  });
});
