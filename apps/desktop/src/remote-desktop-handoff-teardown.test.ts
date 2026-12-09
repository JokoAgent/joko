import { describe, expect, it, vi } from "vitest";
import type { NativeImage } from "electron";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  clipboard: {},
  desktopCapturer: { getSources: vi.fn(async () => []) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn() },
  screen: { getAllDisplays: vi.fn(() => []) },
  session: { fromPartition: vi.fn() },
  systemPreferences: { getMediaAccessStatus: vi.fn(() => "granted") }
}));

import {
  clearTransientHandoffPaste,
  DesktopRemoteDesktopClipboard,
  type DesktopRemoteDesktopClipboardImage,
  type DesktopRemoteDesktopClipboardRuntime
} from "./remote-desktop-clipboard.js";
import { getLiveWebContents } from "./live-web-contents.js";
import { DesktopRemoteDesktopMedia } from "./remote-desktop-media.js";
import { broadcastDesktopUpdateSettings } from "./update-settings-broadcast.js";
import { broadcastDesktopWindowInteractionSettings } from "./window-interaction-settings.js";

function createFakeClipboardRuntime(initialText = ""): {
  runtime: DesktopRemoteDesktopClipboardRuntime;
  getText: () => string;
  setExternalCopy: (text: string) => void;
  clearCalls: () => number;
} {
  let text = initialText;
  let versionCounter = 1;
  let clears = 0;
  const emptyImage: DesktopRemoteDesktopClipboardImage = {
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    toPNG: () => Buffer.alloc(0)
  };
  return {
    getText: () => text,
    setExternalCopy: (next: string) => {
      text = next;
      versionCounter += 1;
    },
    clearCalls: () => clears,
    runtime: {
      platform: "darwin",
      releaseInput: () => undefined,
      pasteInput: () => undefined,
      readSelection: async () => "",
      readVersion: async () => String(versionCounter),
      availableFormats: () => (text ? ["text/plain"] : []),
      readText: () => text,
      readHtml: () => "",
      readRtf: () => "",
      readImage: () => emptyImage,
      writeText: (value: string) => {
        text = value;
        versionCounter += 1;
      },
      clear: () => {
        clears += 1;
        text = "";
        versionCounter += 1;
      },
      write: (value) => {
        text = value.text ?? "";
        versionCounter += 1;
      },
      imageFromBuffer: () => emptyImage as unknown as NativeImage
    }
  };
}

describe("Desktop transient handoff clipboard clear and BrowserWindow.webContents teardown guards", () => {
  it("clears a pending transient handoff paste synchronously before the 600ms settle wait expires", async () => {
    const fake = createFakeClipboardRuntime();
    const clipboard = new DesktopRemoteDesktopClipboard(() => undefined, fake.runtime);

    const pastePromise = clipboard.pasteContent(
      { text: "handoff-secret-value" },
      () => true,
      new AbortController().signal,
      true
    );

    await vi.waitFor(() => expect(fake.getText()).toBe("handoff-secret-value"));
    // Synchronously clears the clipboard immediately when handoff completes/cancels.
    clearTransientHandoffPaste();
    expect(fake.getText()).toBe("");
    expect(fake.clearCalls()).toBe(1);
    await pastePromise;
    expect(fake.clearCalls()).toBe(1);
  });

  it("preserves user clipboard content if something else was copied before clearTransientPaste runs", async () => {
    const fake = createFakeClipboardRuntime();
    const clipboard = new DesktopRemoteDesktopClipboard(() => undefined, fake.runtime);

    const pastePromise = clipboard.pasteText(
      "handoff-secret-value",
      () => true,
      new AbortController().signal,
      true
    );

    await vi.waitFor(() => expect(fake.getText()).toBe("handoff-secret-value"));
    fake.setExternalCopy("user-copied-afterward");
    clipboard.clearTransientPaste();
    expect(fake.getText()).toBe("user-copied-afterward");
    expect(fake.clearCalls()).toBe(0);
    await pastePromise;
    expect(fake.getText()).toBe("user-copied-afterward");
  });

  it("guards BrowserWindow.webContents reads when webContents is null or throws Object has been destroyed", () => {
    const throwingWindow = {
      isDestroyed: () => false,
      get webContents(): never {
        throw new TypeError("Object has been destroyed");
      }
    };
    const nullContentsWindow = {
      isDestroyed: () => false,
      webContents: null
    };
    const sent: unknown[] = [];
    const liveWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, payload: unknown) => {
          sent.push(payload);
        }
      }
    };

    expect(getLiveWebContents(undefined)).toBeNull();
    expect(getLiveWebContents(throwingWindow)).toBeNull();
    expect(getLiveWebContents(nullContentsWindow)).toBeNull();
    expect(getLiveWebContents(liveWindow)).toBe(liveWindow.webContents);

    expect(() =>
      broadcastDesktopUpdateSettings(
        [throwingWindow, nullContentsWindow, liveWindow],
        "desktop:update",
        { autoRelaunchOnIdle: false, isCustomized: true, defaultAutoRelaunchOnIdle: true }
      )
    ).not.toThrow();
    expect(() =>
      broadcastDesktopWindowInteractionSettings(
        [throwingWindow, nullContentsWindow, liveWindow],
        "desktop:interaction",
        { swallowActivationClick: true }
      )
    ).not.toThrow();
    expect(sent).toHaveLength(2);

    const media = new DesktopRemoteDesktopMedia("/tmp/preload.js");
    // Attach a half-destroyed BrowserWindow to private #window via stop()/setPresentation() teardown paths:
    // even when stop() or setPresentation() runs with no live window or during teardown, it never throws.
    expect(() => media.setPresentation("lease-1", true)).not.toThrow();
    expect(() => media.stop()).not.toThrow();
  });
});
