// @vitest-environment jsdom
import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { DeviceSshAccessSchema, ChangeDeviceSshAccessRequestSchema, DeviceTerminalSettingsSchema, SetDeviceTerminalSettingsRequestSchema } from "@joko/contracts";

import { translate } from "../i18n.js";
import { DesktopRemoteDesktopSettings } from "./DesktopRemoteDesktopSettings.js";
import { DesktopRemoteDesktopStatus } from "./DesktopRemoteDesktopStatus.js";

const t = (key: Parameters<typeof translate>[1], values?: Readonly<Record<string, string | number>>): string =>
  translate("en", key, values);
let previousDesktop: JokoDesktopApi | undefined;
const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  previousDesktop = window.jokoDesktop;
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
  if (previousDesktop === undefined) Reflect.deleteProperty(window, "jokoDesktop");
  else Object.defineProperty(window, "jokoDesktop", { configurable: true, value: previousDesktop });
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("DesktopRemoteDesktopSettings", () => {
  it("stays absent without the host capability", async () => {
    const fixture = remoteDesktopFixture(snapshot());
    installDesktop(fixture.api, []);
    const view = await render(<DesktopRemoteDesktopSettings t={t} />);
    expect(view.host.textContent).toBe("");
    expect(fixture.api.getState).not.toHaveBeenCalled();
  });

  it("renders opt-in, permissions, active authority, and accessible host actions", async () => {
    const fixture = remoteDesktopFixture(snapshot({
      enabled: true,
      active: true,
      controlling: true,
      controllerDeviceId: "phone-1",
      displayId: "display-2",
      permissions: { screenRecording: "granted", accessibility: "missing" }
    }));
    fixture.api.showPermissionGuide = vi.fn(async () => ({
      screenRecording: "granted" as const,
      accessibility: "granted" as const
    }));
    installDesktop(fixture.api);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />);

    expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("Remote Desktop");
    expect(host.textContent).toContain("Off by default");
    expect(host.textContent).toContain("Screen Recording: Allowed");
    expect(host.textContent).toContain("Accessibility: Required");
    expect(host.textContent).toContain("Device phone-1 · Display display-2");
    expect(switchControl(host).getAttribute("aria-checked")).toBe("true");

    await act(async () => button(host, "Open permission guide").click());
    expect(fixture.api.showPermissionGuide).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("Accessibility: Allowed");
    const disconnect = requireElement<HTMLButtonElement>(host, 'button[aria-label="Disconnect Remote Desktop"]');
    await act(async () => disconnect.click());
    expect(fixture.api.disconnect).toHaveBeenCalledOnce();
  });

  it("gates SSH independently and confirms targeted removal and retry against the last Desktop receipt", async () => {
    const fixture = remoteDesktopFixture(snapshot());
    const publicKey = "ssh-ed25519 " + "A".repeat(68);
    const received: string[] = [];
    let revision = 6n;
    let enabled = false, added = false, pending = false;
    const bridge = vi.fn(async (value?: Uint8Array) => {
      if (value) {
        const request = fromBinary(ChangeDeviceSshAccessRequestSchema, value);
        expect(request.targetDeviceId).toBe("original");
        expect(request.expectedRevision).toBe(revision);
        revision++;
        const change = request.change;
        received.push(change.case!);
        if (change.case === "enabled") enabled = change.value;
        if (change.case === "controller") {
          expect(change.value).toMatchObject({ deviceId: "peer-id", authority: "relation-4", allowed: true });
        }
        if (change.case === "add") {
          expect(change.value).toMatchObject({ publicKey, label: "desktop" });
          added = true;
        }
        if (change.case === "removeFingerprint") {
          expect(change.value).toBe("SHA256:original");
          pending = true;
          added = false;
        }
        if (change.case === "retry") pending = false;
      }
      return toBinary(DeviceSshAccessSchema, create(DeviceSshAccessSchema, {
        supported: true, canEndSessions: true, canEndKeySessions: true,
        lastCleanup: received.includes("endAllSessions") ? { ended: 2, remaining: 1, allSessions: true } : undefined,
        targetDeviceId: "original", enabled, revision, remoteControlEnabled: (await fixture.api.getState()).enabled,
        endpoint: { user: "fixture", port: 2222, addresses: ["studio.local"], reachable: received.includes("controller"),
          hostKeys: [{ algorithm: "ssh-ed25519", fingerprint: "SHA256:host" }] },
        controllers: [{ name: "Laptop", deviceId: "peer-id", allowed: received.includes("controller"), authority: "relation-4" }],
        pendingReconciliation: pending, keys: added ? [{ fingerprint: "SHA256:original", label: "desktop" }] : []
      }));
    });
    installDesktop(fixture.api, ["remote.desktopHost"], undefined, bridge);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />);
    const toggle = () => requireElement<HTMLButtonElement>(host, 'button[aria-label="Allow SSH access"]');
    expect(toggle().disabled).toBe(true);
    await act(async () => switchControl(host).click());
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await act(async () => button(host, "Add public key").click());
    const input = requireElement<HTMLInputElement>(host, 'input[name="publicKey"]');
    input.value = "private key";
    await act(async () => button(host, "Add").click());
    expect(host.textContent).toContain("Paste a single public key");
    expect(received).toEqual(["enabled"]);
    input.value = publicKey;
    requireElement<HTMLInputElement>(host, 'input[name="label"]').value = "desktop";
    await act(async () => button(host, "Add").click());
    expect(host.textContent).toContain("SHA256:original");
    expect(host.textContent).not.toContain(publicKey);
    await act(async () => button(host, "Remove").click());
    expect(received).toEqual(["enabled", "add"]);
    await act(async () => button(host, "Remove this key").click());
    expect(host.textContent).toContain("Removed keys may still work");
    await act(async () => button(host, "Retry").click());
    expect(received).toEqual(["enabled", "add", "removeFingerprint", "retry"]);
    expect(host.textContent).not.toContain("Removed keys may still work");
    await act(async () => button(host, "End SSH sessions").click());
    expect(host.textContent).toContain("Unsaved work may be lost.");
    await act(async () => button(host, "Cancel").click());
    expect(received).not.toContain("endAllSessions");
    await act(async () => button(host, "End SSH sessions").click());
    await act(async () => button(host, "Disconnect all SSH sessions").click());
    expect(received.at(-1)).toBe("endAllSessions");
    expect(host.textContent).toContain("Ended 2 · Still connected 1 · Unknown key 0");
    const allow = () => requireElement<HTMLButtonElement>(host, 'button[aria-label="Allow SSH from Laptop"]');
    expect(host.textContent).toContain("peer-id");
    expect(host.textContent).toContain("Enable Remote Login");
    expect(host.textContent).toContain("Account fixture · Port 2222");
    expect(host.textContent).toContain("studio.local");
    expect(host.textContent).toContain("ssh-ed25519 · SHA256:host");
    expect(allow().getAttribute("aria-checked")).toBe("false");
    await act(async () => allow().click());
    expect(received.at(-1)).toBe("controller");
    expect(host.textContent).not.toContain("Enable Remote Login");
    expect(allow().getAttribute("aria-checked")).toBe("true");
  });

  it("uses the independent native opt-in revision and only enables terminals after Remote Desktop is enabled", async () => {
    const fixture = remoteDesktopFixture(snapshot());
    const remoteDesktopEnabled = vi.mocked(fixture.api.getState);
    let revision = 41n, enabled = false;
    const bridge = vi.fn(async (value?: Uint8Array) => {
      if (value) {
        const request = fromBinary(SetDeviceTerminalSettingsRequestSchema, value);
        expect(request.expectedRevision).toBe(revision);
        enabled = request.enabled;
        revision += 1n;
      }
      return toBinary(DeviceTerminalSettingsSchema, create(DeviceTerminalSettingsSchema,
        { revision, enabled, remoteControlEnabled: (await remoteDesktopEnabled()).enabled }));
    });
    installDesktop(fixture.api, ["remote.desktopHost"], bridge);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />);
    const terminal = requireElement<HTMLButtonElement>(host, 'button[aria-label="Allow device terminals"]');
    expect(terminal.disabled).toBe(true);
    expect(terminal.getAttribute("aria-checked")).toBe("false");
    await act(async () => switchControl(host).click());
    expect(terminal.disabled).toBe(false);
    await act(async () => terminal.click());
    expect(terminal.getAttribute("aria-checked")).toBe("true");
    expect(revision).toBe(42n);
    await act(async () => terminal.click());
    expect(terminal.getAttribute("aria-checked")).toBe("false");
    expect(revision).toBe(43n);
  });

  it("disables actions during hydration, persists opt-in, and exposes local retry copy", async () => {
    const hydration = deferred<JokoDesktopRemoteDesktopSnapshot>();
    const fixture = remoteDesktopFixture(snapshot());
    fixture.api.getState = vi.fn()
      .mockImplementationOnce(() => hydration.promise)
      .mockResolvedValue(snapshot());
    installDesktop(fixture.api);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />, false);

    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(button(host, "Open permission guide").disabled).toBe(true);
    await act(async () => hydration.reject(new Error("private path")));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Remote Desktop status could not be loaded.");
    expect(host.textContent).not.toContain("private path");
    await act(async () => button(host, "Retry").click());
    await act(async () => switchControl(host).click());
    expect(fixture.api.setEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(switchControl(host).getAttribute("aria-checked")).toBe("true");
  });

  it("authorizes and removes the current process service with explicit local failure recovery", async () => {
    const fixture = remoteDesktopFixture(snapshot({ enabled: true, windowsSupport: "missing" }));
    fixture.api.configureWindowsSupport = vi.fn()
      .mockRejectedValueOnce(new Error("private elevation output"))
      .mockResolvedValueOnce(snapshot({ enabled: true, windowsSupport: "ready" }))
      .mockResolvedValueOnce(snapshot({ enabled: true, windowsSupport: "missing" }));
    installDesktop(fixture.api);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />);
    expect(fixture.api.getState).toHaveBeenCalledExactlyOnceWith(true);
    expect(host.textContent).toContain("Allow control of the lock screen and administrator prompts.");
    expect(host.textContent).not.toContain("Host permissions");
    await act(async () => button(host, "Authorize").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Authorization was not completed. Try again on this computer.");
    expect(host.textContent).not.toContain("private elevation output");
    expect(button(host, "Authorize").disabled).toBe(false);
    await act(async () => button(host, "Authorize").click());
    expect(host.textContent).toContain("Restarting Joko requires administrator authorization again.");
    await act(async () => button(host, "Remove service").click());
    expect(fixture.api.configureWindowsSupport).toHaveBeenNthCalledWith(3, false);
    expect(button(host, "Authorize").disabled).toBe(false);
  });

  it.each([
    ["installRequired", "Lock-screen setup is unavailable for this installation"],
    ["unavailable", "The system service is unavailable"]
  ] as const)("shows %s recovery without offering authorization", async (windowsSupport, message) => {
    const fixture = remoteDesktopFixture(snapshot({ enabled: true, windowsSupport }));
    installDesktop(fixture.api);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />);
    expect(host.textContent).toContain(message);
    expect(button(host, "Authorize").disabled).toBe(true);
    expect(fixture.api.configureWindowsSupport).not.toHaveBeenCalled();
  });

  it("shows safe setup step and OS diagnostics for administrator recovery", async () => {
    const fixture = remoteDesktopFixture(snapshot({ enabled: true, windowsSupport: "missing",
      windowsSupportDiagnostic: { step: "elevate-child", childStep: "protected-reparse", osError: 5 } }));
    installDesktop(fixture.api);
    const { host } = await render(<DesktopRemoteDesktopSettings t={t} />);
    expect(host.textContent).toContain("Setup step: elevate-child/protected-reparse. Windows error: 5.");
    expect(button(host, "Authorize").disabled).toBe(false);
  });
});

describe("DesktopRemoteDesktopStatus", () => {
  it("announces view/control state and keeps disconnect failures visible", async () => {
    const active = snapshot({
      enabled: true,
      active: true,
      controlling: false,
      controllerDeviceId: "tablet-7",
      displayId: "main",
      permissions: { screenRecording: "notRequired", accessibility: "notRequired" }
    });
    const fixture = remoteDesktopFixture(active);
    fixture.api.disconnect = vi.fn(async () => { throw new Error("private IPC detail"); });
    installDesktop(fixture.api);
    const { host } = await render(<DesktopRemoteDesktopStatus t={t} />);

    const surface = requireElement<HTMLElement>(host, 'aside[aria-label="Remote Desktop session"]');
    expect(surface.querySelector('[role="status"]')?.textContent).toContain("Desktop being viewed");
    expect(surface.textContent).toContain("Device tablet-7 · Display main");
    const disconnect = requireElement<HTMLButtonElement>(surface, 'button[aria-label="Disconnect Remote Desktop"]');
    await act(async () => disconnect.click());
    expect(fixture.api.disconnect).toHaveBeenCalledOnce();
    expect(surface.querySelector('[role="alert"]')?.textContent)
      .toBe("The Remote Desktop session could not be disconnected.");
    expect(surface.textContent).not.toContain("private IPC detail");
    expect(disconnect.disabled).toBe(false);
  });
});

async function render(element: JSX.Element, settle = true): Promise<{ readonly host: HTMLDivElement }> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(element);
    if (settle) {
      await Promise.resolve();
      await Promise.resolve();
    }
  });
  return { host };
}

function installDesktop(
  remoteDesktop: JokoDesktopApi["remoteDesktop"],
  capabilities: readonly JokoDesktopCapability[] = ["remote.desktopHost"],
  deviceTerminalSettings?: JokoDesktopApi["deviceTerminalSettings"],
  deviceSshAccess?: JokoDesktopApi["deviceSshAccess"]
): void {
  Object.defineProperty(window, "jokoDesktop", {
    configurable: true,
    value: { capabilities, remoteDesktop, deviceTerminalSettings, deviceSshAccess } as unknown as JokoDesktopApi
  });
}

function remoteDesktopFixture(initial: JokoDesktopRemoteDesktopSnapshot): {
  readonly api: JokoDesktopApi["remoteDesktop"];
} {
  const listeners = new Set<(value: JokoDesktopRemoteDesktopSnapshot) => void>();
  let current = initial;
  const publish = (value: JokoDesktopRemoteDesktopSnapshot): JokoDesktopRemoteDesktopSnapshot => {
    current = value;
    for (const listener of listeners) listener(value);
    return value;
  };
  return {
    api: {
      getState: vi.fn(async () => current),
      setEnabled: vi.fn(async (enabled) => publish(snapshot({ ...current, enabled }))),
      configureWindowsSupport: vi.fn(async (enabled) => publish(snapshot({ ...current, windowsSupport: enabled ? "ready" : "missing" }))),
      disconnect: vi.fn(async () => publish(snapshot({
        ...current,
        active: false,
        controlling: false,
        controllerDeviceId: undefined,
        displayId: undefined
      }))),
      getPermissions: vi.fn(async () => current.permissions),
      showPermissionGuide: vi.fn(async () => current.permissions),
      onStateChanged: vi.fn((listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      })
    }
  };
}

function snapshot(
  overrides: Partial<JokoDesktopRemoteDesktopSnapshot> = {}
): JokoDesktopRemoteDesktopSnapshot {
  return {
    enabled: false,
    active: false,
    controlling: false,
    permissions: { screenRecording: "unknown", accessibility: "unknown" },
    ...overrides
  };
}

function switchControl(container: ParentNode): HTMLButtonElement {
  return requireElement<HTMLButtonElement>(container, 'button[role="switch"]');
}

function button(container: ParentNode, text: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent === text);
  if (match === undefined) throw new Error(`Missing button: ${text}`);
  return match;
}

function requireElement<T extends Element>(container: ParentNode, selector: string): T {
  const value = container.querySelector<T>(selector);
  if (value === null) throw new Error(`Missing element: ${selector}`);
  return value;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}
