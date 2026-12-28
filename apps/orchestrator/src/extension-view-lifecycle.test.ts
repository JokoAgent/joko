import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { EXTENSION_VIEW_LIFECYCLE_SCRIPT, HOST_SETTINGS_LIFECYCLE_SCRIPT, MOBILE_SETTINGS_LIFECYCLE_SCRIPT } from "./extension-view-lifecycle.js";

describe("actual Extension page close bootstrap", () => {
  it("only exposes declared settings to authorized host views, pins the parent and retires outstanding reads", async () => {
    for (const script of [EXTENSION_VIEW_LIFECYCLE_SCRIPT, MOBILE_SETTINGS_LIFECYCLE_SCRIPT, HOST_SETTINGS_LIFECYCLE_SCRIPT]) {
      const parent = { postMessage: vi.fn() };
      const events = new Map<string, (event: unknown) => void>();
      const page = { parent, addEventListener: events.set.bind(events) } as unknown as {
        jokoView: { settings?: () => Promise<unknown> }
      };
      runInNewContext(script.toString(), { window: page, crypto, setTimeout, clearTimeout });
      if (script !== HOST_SETTINGS_LIFECYCLE_SCRIPT) {
        expect(page.jokoView.settings).toBeUndefined();
        continue;
      }
      const read = page.jokoView.settings!();
      const request = parent.postMessage.mock.calls.at(-1)![0];
      expect(request).toMatchObject({ type: "joko:extension-host-settings", version: 1, command: { operation: "get" } });
      const data = { type: "joko:extension-host-settings-result", version: 1, id: request.id, result: { ok: true } };
      events.get("message")!({ source: {}, data: { ...data, result: "forged" } });
      events.get("message")!({ source: parent, data });
      await expect(read).resolves.toEqual(data.result);
      const abandoned = page.jokoView.settings!();
      events.get("pagehide")!({});
      await expect(abandoned).resolves.toEqual({ ok: false, errorCode: "UNAVAILABLE" });
    }
  });

  it("joins registered vetoes, bounds registration, and ignores forged parent requests", async () => {
    const replies: unknown[] = []; let receive!: (event: { source: object; data: unknown }) => void;
    const parent = { postMessage: (value: unknown) => { replies.push(value); } };
    const page = { parent, addEventListener: (event: string, callback: typeof receive) => { if (event === "message") receive = callback; } } as unknown as { parent: typeof parent; addEventListener: unknown; jokoView: { onBeforeClose(callback: () => unknown): () => void } };
    runInNewContext(EXTENSION_VIEW_LIFECYCLE_SCRIPT.toString(), { window: page });
    expect(replies).toEqual([{ type: "joko:extension-close-ready", version: 1 }]);
    const remove = page.jokoView.onBeforeClose(() => false), id = `close_${"a".repeat(32)}`;
    receive({ source: {}, data: { type: "joko:extension-close", version: 1, id } }); expect(replies).toHaveLength(1);
    receive({ source: parent, data: { type: "joko:extension-close", version: 1, id } });
    await vi.waitFor(() => expect(replies.at(-1)).toEqual({ type: "joko:extension-close-result", version: 1, id, allowed: false }));
    remove(); receive({ source: parent, data: { type: "joko:extension-close", version: 1, id } });
    await vi.waitFor(() => expect(replies.at(-1)).toEqual({ type: "joko:extension-close-result", version: 1, id, allowed: true }));
    for (let index = 0; index < 16; index++) page.jokoView.onBeforeClose(() => true);
    expect(() => page.jokoView.onBeforeClose(() => true)).toThrow();
  });

  it("returns immediately from a Mobile settings form without posting to a Desktop window", async () => {
    const parent = { postMessage: vi.fn() };
    const page = { parent, addEventListener: vi.fn() } as unknown as { jokoView: { form(spec: unknown): Promise<unknown> } };
    runInNewContext(MOBILE_SETTINGS_LIFECYCLE_SCRIPT.toString(), { window: page });
    parent.postMessage.mockClear();
    await expect(page.jokoView.form({ title: "Configure" })).resolves.toEqual({ ok: false, errorCode: "UNAVAILABLE" });
    expect(parent.postMessage).not.toHaveBeenCalled();
  });
});
