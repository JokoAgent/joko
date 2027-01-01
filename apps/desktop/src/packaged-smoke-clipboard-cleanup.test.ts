import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { verifyPackagedSmokeTimeline } from "./packaged-smoke-timeline-copy.js";

import {
  cleanupPackagedSmokeClipboard,
  hasOnlyEmptyPackagedSmokeClipboardFormats,
  isPackagedSmokeRestorableClipboardFormat,
  isPackagedSmokeClipboardObservationOwned,
  packagedSmokeClipboardHtmlForWrite,
  packagedSmokeSystemClipboardText
} from "./packaged-smoke-clipboard-cleanup.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("packaged smoke Timeline copy", () => {
  const fixture = { sessionId: "task", generation: "7", runId: "final", codeText: "owner\n", tableText: "a\tb", mathSource: "x_1" };
  const action = () => ({ blockSelector: ".timeline-mermaid", buttonSelector: ".copy", assertClipboardOwner: vi.fn() });

  it("waits through a remount and dispatches once for the exact idle task generation, run and four original blocks", async () => {
    let phase = 0;
    const copy = action();
    const click = vi.fn();
    const poll = vi.fn(async () => { if (++phase > 12) throw new Error("Unexpected poll"); });
    let notify: () => void;
    class Button {
      isConnected = true;
      getAttribute(name: string) {
        if (name === "aria-label") return click.mock.calls.length ? "Copied" : "Copy";
        return "false";
      }
      click() {
        click(phase);
        if (phase < 12) this.isConnected = false;
        notify();
      }
    }
    const stableButton = new Button();
    const stableBlock = {
      querySelector: (selector: string) => selector === ".timeline-mermaid__diagram svg" ? {} : null,
      querySelectorAll: (selector: string) => selector === copy.buttonSelector ? [stableButton] : [],
      contains: (node: unknown) => node === stableButton
    };
    const evaluate = vi.fn(async (script: string) => {
      // The first complete turn is still transient. It is replaced before
      // the next observation, even though its content is byte-identical.
      const button = new Button();
      const mermaid = phase !== 10 ? stableBlock : {
        querySelector: (selector: string) => selector === ".timeline-mermaid__diagram svg" ? {} : null,
        querySelectorAll: (selector: string) => selector === copy.buttonSelector ? [button] : [],
        contains: (node: unknown) => node === button
      };
      const cells = [{ textContent: "a" }, { textContent: "b" }];
      const table = { querySelectorAll: () => [{ querySelectorAll: () => cells }] };
      // Two identical complete frames are insufficient while the renderer still
      // presents another run, a stale generation, an active task or a busy editor.
      const pane = {
        dataset: { inputSessionId: "task", inputSessionGeneration: phase === 4 || phase === 5 ? "6" : "7",
          inputSessionState: phase === 6 || phase === 7 ? "running" : "idle" },
        querySelectorAll: (selector: string) => selector === ".composer" ? [{
          getAttribute: () => phase === 8 || phase === 9 ? "true" : "false"
        }] : []
      };
      const message = {
        dataset: { messageRunId: phase < 4 ? "previous" : "final", selectionQuoteSourceEventId: "completed" },
        closest: (selector: string) => selector === ".session-pane" ? pane : null,
        contains: () => true,
        querySelector: (selector: string) => selector !== ".streaming-cursor"
      };
      const rows = new Map<string, unknown[]>([
        [".message-assistant", [message]],
        [".message-assistant__body .timeline-code-block", [{ querySelector: () => ({ textContent: phase === 1 ? "another turn" : fixture.codeText }) }]],
        [".message-assistant__body .timeline-mermaid", phase ? [mermaid] : []],
        [".message-assistant__body .timeline-copy-block--table", [{ querySelector: () => table }]],
        [".message-assistant__body .timeline-copy-block--math", [{ querySelector: () => ({ textContent: fixture.mathSource }) }]]
      ]);
      return runInNewContext(script, {
        document: { hasFocus: () => true, visibilityState: "visible", querySelectorAll: (selector: string) => rows.get(selector) },
        HTMLButtonElement: Button, setTimeout, clearTimeout,
        MutationObserver: class {
          constructor(callback: () => void) { notify = callback; }
          observe() {}
          disconnect() {}
        }
      });
    });
    await verifyPackagedSmokeTimeline(fixture, vi.fn(), evaluate, poll, copy);
    expect(click).toHaveBeenCalledExactlyOnceWith(12);
    expect(evaluate).toHaveBeenCalledTimes(13);
    expect(copy.assertClipboardOwner).toHaveBeenCalledTimes(13);
    await verifyPackagedSmokeTimeline(fixture, vi.fn(), evaluate, poll);
    expect(click).toHaveBeenCalledOnce();
  });

  it.each(["clipboard", "document"])("stops before dispatch if the %s changed during remount", async owner => {
    const copy = action();
    const document = vi.fn();
    const evaluate = vi.fn(async () => ({ ready: false, clicked: false }));
    const poll = async () => {
      (owner === "clipboard" ? copy.assertClipboardOwner : document).mockImplementation(() => { throw new Error("Owner changed"); });
    };
    await expect(verifyPackagedSmokeTimeline(fixture, document, evaluate, poll, copy)).rejects.toThrow("Owner changed");
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it.each(["failed", "retired", "timeout", "lost"])("never replays a copy after a %s response", async outcome => {
    const evaluate = vi.fn(async () => outcome === "lost" ? undefined : { ready: true, clicked: true, outcome });
    const poll = vi.fn(async () => { throw new Error("unexpected retry"); });
    await expect(verifyPackagedSmokeTimeline(fixture, vi.fn(), evaluate, poll, action())).rejects.toThrow("could not verify");
    expect(evaluate).toHaveBeenCalledOnce();
    expect(poll).not.toHaveBeenCalled();
  });
});

describe("packaged smoke clipboard cleanup", () => {
  it("matches the native Windows clipboard line-ending boundary exactly", () => {
    expect(packagedSmokeSystemClipboardText("one\ntwo\nthree", "win32")).toBe("one\r\ntwo\r\nthree");
    expect(packagedSmokeSystemClipboardText("one\r\ntwo\rthree", "win32")).toBe("one\r\ntwo\r\nthree");
    expect(packagedSmokeSystemClipboardText("one\r\ntwo", "darwin")).toBe("one\ntwo");
  });

  it("recreates macOS clipboard HTML without adding a flavor to plain text or duplicating a native prefix", () => {
    const prefix = "<meta charset='utf-8'>";
    const markup = `${prefix}<strong>测试 &amp; text</strong>`;
    expect(packagedSmokeClipboardHtmlForWrite("plain clipboard", "darwin", false)).toBeUndefined();
    expect(packagedSmokeClipboardHtmlForWrite("<p>RTF representation</p>", "darwin", false)).toBeUndefined();
    expect(packagedSmokeClipboardHtmlForWrite(prefix + markup, "darwin", true)).toBe(markup);
    expect(packagedSmokeClipboardHtmlForWrite(markup, "win32", false)).toBe(markup);
    expect(() => packagedSmokeClipboardHtmlForWrite("<p>Non-Chromium payload</p>", "darwin", true)).toThrow("native HTML");
  });

  it("treats Chromium markhtml as the HTML snapshot companion but rejects unknown custom data", () => {
    expect(isPackagedSmokeRestorableClipboardFormat("text/markhtml")).toBe(true);
    expect(isPackagedSmokeRestorableClipboardFormat("text/html")).toBe(true);
    expect(isPackagedSmokeRestorableClipboardFormat("application/x-private-owner-token")).toBe(false);
  });

  it("normalizes format-only zero-byte clipboard placeholders as semantically empty", () => {
    expect(hasOnlyEmptyPackagedSmokeClipboardFormats(["image/png"], () => 0)).toBe(true);
    expect(hasOnlyEmptyPackagedSmokeClipboardFormats(["image/png"], () => 1)).toBe(false);
    expect(hasOnlyEmptyPackagedSmokeClipboardFormats(["application/x-private-owner-token"], () => 0)).toBe(false);
    expect(hasOnlyEmptyPackagedSmokeClipboardFormats([], () => 0)).toBe(false);
  });

  it("restores immediately after both renderer writes are known to have settled", async () => {
    const waitForWritesToSettle = vi.fn(async () => false);
    const retireWriter = vi.fn();
    const restorePreviousClipboard = vi.fn();

    await cleanupPackagedSmokeClipboard({
      writesKnownSettled: true,
      waitForWritesToSettle,
      retireWriter,
      ownsCurrentClipboard: () => true,
      restorePreviousClipboard
    });

    expect(waitForWritesToSettle).not.toHaveBeenCalled();
    expect(retireWriter).not.toHaveBeenCalled();
    expect(restorePreviousClipboard).toHaveBeenCalledOnce();
  });

  it("waits for an in-flight write before restoring the owned clipboard", async () => {
    const order: string[] = [];

    await cleanupPackagedSmokeClipboard({
      writesKnownSettled: false,
      waitForWritesToSettle: async () => { order.push("settled"); return true; },
      retireWriter: () => { order.push("retired"); },
      ownsCurrentClipboard: () => { order.push("owned"); return true; },
      restorePreviousClipboard: () => { order.push("restored"); }
    });

    expect(order).toEqual(["settled", "owned", "restored"]);
  });

  it("retires a stuck writer before restoring its sentinel or output", async () => {
    const order: string[] = [];

    await cleanupPackagedSmokeClipboard({
      writesKnownSettled: false,
      waitForWritesToSettle: async () => { order.push("pending"); return false; },
      retireWriter: () => { order.push("retired"); },
      ownsCurrentClipboard: () => { order.push("owned"); return true; },
      restorePreviousClipboard: () => { order.push("restored"); }
    });

    expect(order).toEqual(["pending", "retired", "owned", "restored"]);
  });

  it("does not restore before exact writer retirement fences a late owned output", async () => {
    const retirement = deferred();
    const restorePreviousClipboard = vi.fn();
    let current = "sentinel";
    const cleanup = cleanupPackagedSmokeClipboard({
      writesKnownSettled: false,
      waitForWritesToSettle: async () => false,
      retireWriter: () => retirement.promise,
      ownsCurrentClipboard: () => current === "sentinel" || current === "nonce output",
      restorePreviousClipboard
    });

    current = "nonce output";
    await Promise.resolve();
    expect(restorePreviousClipboard).not.toHaveBeenCalled();
    retirement.resolve();
    await cleanup;
    expect(restorePreviousClipboard).toHaveBeenCalledOnce();
  });

  it("preserves an external owner that replaces the clipboard during retirement", async () => {
    const retirement = deferred();
    const restorePreviousClipboard = vi.fn();
    let current = "sentinel";
    const cleanup = cleanupPackagedSmokeClipboard({
      writesKnownSettled: false,
      waitForWritesToSettle: async () => false,
      retireWriter: () => retirement.promise,
      ownsCurrentClipboard: () => current === "sentinel" || current === "nonce output",
      restorePreviousClipboard
    });

    current = "external";
    retirement.resolve();
    await cleanup;
    expect(restorePreviousClipboard).not.toHaveBeenCalled();
    expect(current).toBe("external");
  });

  it("retires after a settlement probe failure but preserves a newer clipboard owner", async () => {
    const retireWriter = vi.fn();
    const restorePreviousClipboard = vi.fn();

    await cleanupPackagedSmokeClipboard({
      writesKnownSettled: false,
      waitForWritesToSettle: async () => { throw new Error("Document retired"); },
      retireWriter,
      ownsCurrentClipboard: () => false,
      restorePreviousClipboard
    });

    expect(retireWriter).toHaveBeenCalledOnce();
    expect(restorePreviousClipboard).not.toHaveBeenCalled();
  });

  it("adopts a nonce-bound output even when UI settlement never recorded its fingerprint", () => {
    expect(isPackagedSmokeClipboardObservationOwned(
      { text: "table nonce", imageSha256: "png-sha" },
      "sentinel",
      ["table nonce", "math nonce"]
    )).toBe(true);
    expect(isPackagedSmokeClipboardObservationOwned(
      { text: "table nonce" },
      "sentinel",
      ["table nonce", "math nonce"]
    )).toBe(false);
    expect(isPackagedSmokeClipboardObservationOwned(
      { text: "code nonce" },
      "sentinel",
      ["table nonce", "math nonce"],
      ["code nonce"]
    )).toBe(true);
    expect(isPackagedSmokeClipboardObservationOwned(
      { text: "code nonce", imageSha256: "stale-png" },
      "sentinel",
      ["table nonce", "math nonce"],
      ["code nonce"]
    )).toBe(false);
    expect(isPackagedSmokeClipboardObservationOwned(
      { text: "external", imageSha256: "png-sha" },
      "sentinel",
      ["table nonce", "math nonce"]
    )).toBe(false);
  });
});
