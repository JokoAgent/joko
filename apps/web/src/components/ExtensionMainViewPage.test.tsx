// @vitest-environment jsdom

import { Code, ConnectError } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { EXTENSION_LIBRARY_FILE_NOT_FOUND, ErrorInfoSchema, ExtensionTaskPageSchema, RevisionSchema, type ExtensionSettingsCall, type ExtensionSettingsHost } from "@joko/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import type {
  ExtensionCatalogEntryView,
  ExtensionLibraryCallView,
  ExtensionLibraryOverviewView,
  ExtensionLibrarySessionView,
  ExtensionLibrarySourceMatch,
  ExtensionMainViewSurfaceView,
  SessionView,
  ExtensionSettingsApi
} from "../model.js";
import {
  EXTENSION_LIBRARY_BRIDGE_REQUEST,
  EXTENSION_LIBRARY_BRIDGE_RESPONSE
} from "../extension-library-bridge.js";
import { ExtensionMainViewPage, sameExtensionMainViewSurface } from "./ExtensionMainViewPage.js";
import { ExtensionBodyDisplay, ExtensionHostTaskPages, ExtensionHostUiScope, ExtensionHostUiSlot, ExtensionWorkspaceMenu } from "./ExtensionHostUi.js";
import { extensionSettingsProfilePin, parsePendingExtensionSettingsOperation } from "../extension-settings-operation.js";

const EXTENSION_A = "extension_0123456789abcdef0123456789abcdef";
const EXTENSION_B = "extension_11111111111111111111111111111111";
const roots: Root[] = [];
const { fetchDocument } = vi.hoisted(() => ({ fetchDocument: vi.fn(async () => new Response("<!doctype html><p>private extension</p>", {
  headers: { "content-security-policy": "default-src 'none'; script-src data:" }
})) }));
vi.mock("@joko/connection-transport", async importOriginal => ({ ...await importOriginal<typeof import("@joko/connection-transport")>(),
  createConnectionFetch: () => fetchDocument }));

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "jokoDesktop");
  vi.restoreAllMocks();
});

describe("Extension main view", () => {
  it("shows page tasks separately, marks read only on load and retires a stale page on archive or revocation", async () => {
    const extension: ExtensionCatalogEntryView = { ...readyExtension(EXTENSION_A, "Dashboard"),
      hostUi: { supportsTaskPages: true, contributions: [] } };
    const pageId = "plugin-page-" + "a".repeat(64);
    const surface = { ...mainViewSurface(extension), purpose: "hostUi" as const, hostUi: { kind: "page" as const, id: pageId } };
    const open = vi.fn(async () => surface);
    let page = create(ExtensionTaskPageSchema, { extensionId: extension.id, extensionRevision: { value: 7n }, pageId, pageRevision: { value: 8n },
      title: "Dashboard task", hoverText: "Hover", preview: "Summary", unread: true, phase: "running" });
    const update = vi.fn<NonNullable<AppController["updateExtensionTaskPage"]>>(async (original, change) => {
      expect(original).toBe(page);
      page = create(ExtensionTaskPageSchema, { ...page, unread: false, archived: change === true, pageRevision: create(RevisionSchema, { value: page.pageRevision!.value + 1n }) });
    });
    const controller = controllerFor({ state: {
      activeProfile: { id: "original", serverId: "local", origin: "https://orchestrator.example/" },
      connectionGeneration: 1, connectionState: "connected", snapshot: { extensions: [extension], extensionCatalogRevision: 7n }
    } as unknown as AppController["state"], getExtension: async () => catalog(extension),
    listExtensionTaskPages: async () => [page, create(ExtensionTaskPageSchema, { ...page, pageId: "other", title: "Stale", extensionRevision: create(RevisionSchema, { value: 6n }) })],
    updateExtensionTaskPage: update, openExtensionHostUi: open, closeExtensionMainView: vi.fn(async () => true) });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const t = (key: string) => key;
    const render = async (enabled: boolean) => {
      await act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t} enabled={enabled}>
        <ExtensionHostTaskPages t={t} />
      </ExtensionHostUiScope>));
      await settle();
    };
    await render(true);
    expect(document.body.textContent).toContain("Summary");
    expect(document.body.textContent).not.toContain("Stale");
    const press = async (name: string) => {
      await act(async () => [...document.querySelectorAll("button")].find(node => node.textContent?.includes(name))!.click());
      await settle();
    };
    await press("Dashboard task");
    expect(open).toHaveBeenCalledWith(EXTENSION_A, 7n, surface.hostUi, undefined, expect.any(AbortSignal), undefined);
    expect(update).not.toHaveBeenCalled();
    await act(async () => { document.querySelector("iframe")!.dispatchEvent(new Event("load")); });
    await settle();
    expect(update.mock.calls[0]?.[1]).toBe("markRead");
    expect(document.querySelector(".extension-task-pages")?.textContent).not.toContain("session.archive");
    await press("extensions.pages.archive");
    expect(update.mock.calls[1]?.[1]).toBe(true);
    expect(document.querySelector("iframe")).toBeNull();
    await press("extensions.pages.archived");
    await press("extensions.pages.restore");
    expect(update.mock.calls[2]?.[1]).toBe(false);
    await render(false);
    expect(document.body.textContent).not.toContain("Dashboard task");
  });
  it("binds a live status popover to its current subscription and closes the original page on renewal", async () => {
    const extension: ExtensionCatalogEntryView = { ...readyExtension(EXTENSION_A, "Details"),
      hostUi: { contributions: [{ contributionId: "detail", title: "Details", position: "statusbar", taskScoped: true,
        inline: false, status: false, liveStatus: true, remoteSessions: true }] } };
    const hostUi = { kind: "contribution" as const, id: "detail" };
    const remoteStatus = { controllerDeviceId: "original", targetDeviceId: "peer", targetDeviceRevision: "4", relationRevision: "2" };
    const surface = { ...mainViewSurface(extension), taskSessionId: "owner", purpose: "hostUi" as const, hostUi };
    const open = vi.fn<NonNullable<AppController["openExtensionHostUi"]>>(async () => surface);
    const close = vi.fn(async () => true);
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)),
      openExtensionHostUi: open, closeExtensionMainView: close });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const render = async (statusSubscriptionId: string) => {
      await act(async () => root.render(<ExtensionMainViewPage controller={controller} extensionId={extension.id} t={key => key}
        navigationOpen={false} onOpenNavigation={() => undefined} onOpenIndependent={() => undefined}
        hostRevision={extension.revision} taskSessionId="owner" hostUiSessionGeneration={5n}
        hostUi={{ ...hostUi, remoteStatus, statusSubscriptionId }} />));
      await settle();
      expect(open).toHaveBeenLastCalledWith(extension.id, extension.revision, { ...hostUi, remoteStatus, statusSubscriptionId },
        "owner", expect.anything(), 5n);
    };
    await render("first");
    const first = open.mock.calls[0]![4]!;
    expect(first.aborted).toBe(false);
    await render("second");
    expect(first.aborted).toBe(true);
    expect(close).toHaveBeenCalledWith(surface.id);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("sends a selected message once to the verified task frame only with separate context permission (%s)", async consent => {
    const body = { contributionId: "body", title: "Display", position: "message.body" as const, taskScoped: true,
      inline: false, status: false, match: { roles: ["assistant"] } };
    const extension: ExtensionCatalogEntryView = { ...readyExtension(EXTENSION_A, "Inspector"),
      hostUi: { ...(consent && { contextEnabled: true }), contributions: [
        body, { ...body, contributionId: "detail", position: "tool.body", match: { tools: ["inspect"], plugins: ["sample"] } },
        { ...body, contributionId: "menu", title: "Only assistant", position: "message.menu" },
        { ...body, contributionId: "directory", title: "Folder details", position: "workdir.menu", match: undefined }
      ] } };
    const surface = { ...mainViewSurface(extension), taskSessionId: "owner", purpose: "hostUi" as const,
      hostUi: { kind: "contribution" as const, id: "body" } };
    const open = vi.fn(async () => surface);
    const controller = controllerFor({ state: {
      activeProfile: { id: "original", serverId: "local", origin: "https://orchestrator.example/" },
      connectionGeneration: 1, connectionState: "connected", snapshot: { extensions: [extension], extensionCatalogRevision: 7n }
    } as unknown as AppController["state"], listExtensions: vi.fn(async () => catalog(extension)), getExtension: vi.fn(async () => catalog(extension)),
    openExtensionHostUi: open, closeExtensionMainView: vi.fn(async () => true) });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const message = { clientId: "answer", role: "assistant" as const, content: "Visible answer", isStreaming: false as const };
    const tool = { clientId: "tool", name: "inspect", input: "visible tool" };
    const t = (key: string) => key;
    const render = async (generation: bigint, enabled = true) => {
      await act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t} enabled={enabled}
        session={{ id: "owner", generation } as SessionView}>
        <ExtensionBodyDisplay t={t} presentation={{ message }}><p data-reply="">Original answer</p></ExtensionBodyDisplay>
        <ExtensionBodyDisplay t={t} presentation={{ message: { ...message, role: "user" } }}>User</ExtensionBodyDisplay>
        <ExtensionBodyDisplay t={t} presentation={{ tool }} plugin="other">Other tool</ExtensionBodyDisplay>
        <ExtensionBodyDisplay t={t} presentation={{ tool }} plugin="sample">Correct tool</ExtensionBodyDisplay>
        <ExtensionHostUiSlot position="message.menu" t={t} target={{ role: "user" }} />
        <ExtensionHostUiSlot position="message.menu" t={t} target={{ role: "assistant" }} />
        <ExtensionWorkspaceMenu t={t} workingDir="/original">Directory</ExtensionWorkspaceMenu>
      </ExtensionHostUiScope>));
      await settle();
    };
    await render(4n, false);
    const original = document.querySelector("[data-reply]")!.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(original, 8, original, 15);
    for (const enabled of [true, false, true]) {
      await render(4n, enabled);
      expect(document.querySelectorAll("select")).toHaveLength(enabled ? 2 : 0);
      expect(document.querySelector("[data-reply]")!.firstChild).toBe(original);
      expect(selection.anchorNode).toBe(original);
      expect(selection.toString()).toBe(" answer");
    }
    selection.removeAllRanges();
    expect(document.body.textContent).toContain("Original answer");
    expect(document.querySelectorAll("select")).toHaveLength(2);
    expect(document.body.textContent?.match(/Only assistant/g)).toHaveLength(1);
    expect(document.body.textContent).toContain("Folder details");
    expect(open).not.toHaveBeenCalled();
    const choose = async () => {
      const select = document.querySelector("select")!;
      await act(async () => { select.selectedIndex = 1; select.dispatchEvent(new Event("change", { bubbles: true })); });
      await settle();
    };
    await choose();
    expect(open).toHaveBeenCalledWith(EXTENSION_A, 7n, surface.hostUi, "owner", expect.any(AbortSignal), 4n);
    const frame = document.querySelector("iframe")!.contentWindow!;
    const port = { postMessage: vi.fn(), close: vi.fn() };
    const ready = (source = frame, origin = "null", surfaceId = surface.id) => {
      const event = new MessageEvent("message", { source, origin, data: { type: "joko:host-presentation-ready", surfaceId } });
      Object.defineProperty(event, "ports", { value: [port] });
      window.dispatchEvent(event);
    };
    ready(window);
    ready(frame, "https://orchestrator.example");
    ready(frame, "null", "other");
    expect(port.postMessage).not.toHaveBeenCalled();
    ready();
    await render(4n);
    ready();
    if (consent) expect(port.postMessage).toHaveBeenCalledWith({ message });
    expect(port.postMessage).toHaveBeenCalledTimes(consent ? 1 : 0);
    expect(port.close).toHaveBeenCalledTimes(consent ? 1 : 0);
    await render(5n);
    ready();
    expect(port.postMessage).toHaveBeenCalledTimes(consent ? 1 : 0);
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("Original answer");
    await render(4n);
    expect(open).toHaveBeenCalledTimes(1);
    open.mockRejectedValueOnce(new Error("Revoked"));
    await choose();
    expect(document.body.textContent).toContain("Original answer");
    expect(open).toHaveBeenCalledTimes(2);
    await render(4n, false);
    expect(document.querySelector("select, details, iframe")).toBeNull();
  });
  it("opens disabled author settings before setup and confirms through an asynchronous host dialog", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Settings"), enabled: false,
      settings: { height: 480, mobileCustom: false }, setup: { state: "required" as const, revision: 1n, fields: [] } };
    const surface = { ...mainViewSurface(extension), purpose: "settings" as const };
    const apply = vi.fn();
    const call = vi.fn(async (_surface: ExtensionMainViewSurfaceView, _call: ExtensionSettingsCall, host: ExtensionSettingsHost, signal: AbortSignal) => {
      if (await host.confirm("Permission requested", "Use the declared workspace", signal)) apply();
      return { configured: true };
    });
    const api = { open: vi.fn(async () => surface), close: vi.fn(async () => true), call };
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)), extensionSettingsApi: () => api,
      getExtensionMainViewSurface: vi.fn(async () => surface) });
    const rendered = await renderMainView(controller, EXTENSION_A, true);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(api.open).toHaveBeenCalledWith(extension.id, extension.revision, expect.any(AbortSignal));
    dispatchSettings(frame, "permission", { kind: "setup.complete" }, "https://foreign.example");
    window.dispatchEvent(new MessageEvent("message", { source: window, origin: "null", data: settingsRequest("foreign", { kind: "setup.complete" }) }));
    await settle(); expect(call).not.toHaveBeenCalled();
    dispatchSettings(frame, "permission", { kind: "setup.complete" });
    dispatchSettings(frame, "permission", { kind: "setup.complete" });
    await settle();
    expect(call).toHaveBeenCalledTimes(1); expect(apply).not.toHaveBeenCalled();
    const dialog = required(document.querySelector('[role="alertdialog"]'));
    expect(dialog.textContent).toContain("Use the declared workspace");
    await act(async () => required(Array.from(dialog.querySelectorAll("button")).find(button => button.textContent === "common.confirm")).click());
    await settle(); expect(apply).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("preserves a settings document across fact refreshes and retires pending consent on a transport change", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Settings"), settings: { height: 480, mobileCustom: false } };
    const surface = { ...mainViewSurface(extension), purpose: "settings" as const };
    const apply = vi.fn(), closed = vi.fn(async () => true), nextClosed = vi.fn(async () => true);
    const api = { open: vi.fn(async () => surface), close: closed,
      call: vi.fn(async (_surface: ExtensionMainViewSurfaceView, _call: ExtensionSettingsCall, host: ExtensionSettingsHost, signal: AbortSignal) => {
        if (await host.confirm("Confirm", "Original owner only", signal)) apply(); return {};
      }) };
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)), extensionSettingsApi: () => api,
      getExtensionMainViewSurface: vi.fn(async () => surface) });
    const rendered = await renderMainView(controller, EXTENSION_A, true);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const refresh = { ...controller, state: { ...controller.state } };
    await rendered.rerender(EXTENSION_A, refresh);
    expect(rendered.container.querySelector("iframe")).toBe(frame);
    expect(api.open).toHaveBeenCalledTimes(1); expect(closed).not.toHaveBeenCalled();
    dispatchSettings(frame, "pending", { kind: "setup.complete" }); await settle();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    const next = { ...controller, state: { ...controller.state, connectionGeneration: (controller.state.connectionGeneration ?? 0) + 1 },
      extensionSettingsApi: () => ({ ...api, close: nextClosed }) };
    await rendered.rerender(EXTENSION_A, next);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull(); expect(apply).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledWith(surface.id); expect(nextClosed).not.toHaveBeenCalled();
  });

  it("never opens an author surface from a catalog lookup completed after navigation", async () => {
    const extensionA = { ...readyExtension(EXTENSION_A, "A"), settings: { height: 480, mobileCustom: false } };
    const extensionB = { ...readyExtension(EXTENSION_B, "B"), settings: { height: 480, mobileCustom: false } };
    const pending = deferred<ReturnType<typeof catalog>>();
    const open = vi.fn(async () => ({ ...mainViewSurface(extensionB), purpose: "settings" as const }));
    const controller = controllerFor({ getExtension: vi.fn(async (id: string) => id === extensionA.id ? pending.promise : catalog(extensionB)),
      extensionSettingsApi: () => ({ open, close: vi.fn(async () => true), call: vi.fn() }) });
    const rendered = await renderMainView(controller, EXTENSION_A, true);
    await rendered.rerender(EXTENSION_B); pending.resolve(catalog(extensionA)); await settle();
    expect(open).toHaveBeenCalledTimes(1); expect(open).toHaveBeenCalledWith(extensionB.id, extensionB.revision, expect.any(AbortSignal));
  });

  it("opens the cold original-result control and reports a completed directory operation without delivering another deposit to the frame", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Settings"), settings: { height: 480, mobileCustom: false } };
    const surface = { ...mainViewSurface(extension), purpose: "settings" as const };
    const profile = { id: "profile", serverId: "node", deviceId: "device", name: "Original", origin: "https://orchestrator.example/" };
    const original = parsePendingExtensionSettingsOperation({ operationId: "11111111-1111-4111-8111-111111111111", kind: "pickExtensionDirectory",
      extensionId: extension.id, resourceId: "resource-original", resourceRevision: "4", expectedRevision: "7", discoveredRevision: `sha256:${"a".repeat(64)}`,
      profile: extensionSettingsProfilePin(profile) });
    let retained: typeof original | undefined = original;
    const pending = vi.fn(async () => retained), checkOriginal = vi.fn<NonNullable<ExtensionSettingsApi["checkOriginal"]>>(async () => ({ state: "pending" })), call = vi.fn();
    const api = { open: vi.fn(async () => surface), close: vi.fn(async () => true), call, pending, checkOriginal };
    const controller = controllerFor({ state: { activeProfile: profile, connectionGeneration: 1 } as AppController["state"],
      getExtension: vi.fn(async () => catalog(extension)), extensionSettingsApi: () => api, getExtensionMainViewSurface: vi.fn(async () => surface) });
    const rendered = await renderMainView(controller, EXTENSION_A, true), frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    expect(rendered.container.textContent).toContain("extensions.settingsOperationPending"); expect(call).not.toHaveBeenCalled();
    const sent = vi.spyOn(required(frame.contentWindow), "postMessage");
    const check = () => required([...rendered.container.querySelectorAll("button")].find(button => button.textContent === "extensions.settingsOperationCheck"));
    await act(async () => { check().click(); check().click(); }); await settle();
    expect(checkOriginal).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal)); expect(rendered.container.textContent).toContain("extensions.settingsOperationPending");
    checkOriginal.mockImplementationOnce(async () => { retained = undefined; return { state: "succeeded" }; });
    await act(async () => check().click()); await settle();
    expect(rendered.container.textContent).toContain("extensions.settingsDirectoryCompleted"); expect(rendered.container.textContent).not.toContain("extensions.settingsOperationPending");
    expect(call).not.toHaveBeenCalled(); expect(sent).not.toHaveBeenCalled();
  });

  it("does not let a late original-result read update the settings page on a replacement connection", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Settings"), settings: { height: 480, mobileCustom: false } };
    const surface = { ...mainViewSurface(extension), purpose: "settings" as const };
    const profile = { id: "profile", serverId: "node", deviceId: "device", name: "Original", origin: "https://orchestrator.example/" };
    const original = parsePendingExtensionSettingsOperation({ operationId: "11111111-1111-4111-8111-111111111111", kind: "setExtensionSettingsRoutingData",
      extensionId: extension.id, resourceId: "resource-original", resourceRevision: "4", expectedRevision: "7", discoveredRevision: `sha256:${"a".repeat(64)}`,
      profile: extensionSettingsProfilePin(profile) });
    const receipt = deferred<{ state: "succeeded" }>();
    const api = { open: vi.fn(async () => surface), close: vi.fn(async () => true), call: vi.fn(), pending: vi.fn(async () => original),
      checkOriginal: vi.fn<NonNullable<ExtensionSettingsApi["checkOriginal"]>>(() => receipt.promise) };
    const controller = controllerFor({ state: { activeProfile: profile, connectionGeneration: 1 } as AppController["state"],
      getExtension: vi.fn(async () => catalog(extension)), extensionSettingsApi: () => api, getExtensionMainViewSurface: vi.fn(async () => surface) });
    const rendered = await renderMainView(controller, EXTENSION_A, true);
    await act(async () => required([...rendered.container.querySelectorAll("button")].find(button => button.textContent === "extensions.settingsOperationCheck")).click());
    expect(api.checkOriginal).toHaveBeenCalledOnce(); const signal = api.checkOriginal.mock.calls[0]![1];
    const replacement = { ...controller, state: { ...controller.state, connectionGeneration: 2 },
      extensionSettingsApi: () => ({ ...api, pending: vi.fn(async () => undefined) }) };
    await rendered.rerender(EXTENSION_A, replacement); expect(signal.aborted).toBe(true);
    await act(async () => receipt.resolve({ state: "succeeded" })); await settle();
    expect(rendered.container.textContent).not.toContain("extensions.settingsOperationSucceeded"); expect(rendered.container.textContent).not.toContain("extensions.settingsOperationPending");
    expect(api.call).not.toHaveBeenCalled();
  });

  it("resumes the original settings document when its retained routing conflict is confirmed", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Settings"), settings: { height: 480, mobileCustom: false } };
    const surface = { ...mainViewSurface(extension), purpose: "settings" as const };
    const profile = { id: "profile", serverId: "node", deviceId: "device", name: "Original", origin: "https://orchestrator.example/" };
    const original = parsePendingExtensionSettingsOperation({ operationId: "11111111-1111-4111-8111-111111111111", kind: "setExtensionSettingsRoutingData",
      extensionId: extension.id, resourceId: "resource-original", resourceRevision: "4", expectedRevision: "7", discoveredRevision: `sha256:${"a".repeat(64)}`,
      profile: extensionSettingsProfilePin(profile) });
    let retained: typeof original | undefined;
    const call = vi.fn<ExtensionSettingsApi["call"]>(async (_surface, command) => {
      if (command.kind === "routing.set") { retained = original; throw new ConnectError("Routing revision changed", Code.Aborted); }
      return { revision: "2", dataJson: '{"from":"other settings page"}' };
    });
    const api = { open: vi.fn(async () => surface), close: vi.fn(async () => true), call, pending: vi.fn(async () => retained),
      checkOriginal: vi.fn<NonNullable<ExtensionSettingsApi["checkOriginal"]>>(async () => { retained = undefined; return { state: "failed" }; }) };
    const controller = controllerFor({ state: { activeProfile: profile, connectionGeneration: 1 } as AppController["state"],
      getExtension: vi.fn(async () => catalog(extension)), extensionSettingsApi: () => api, getExtensionMainViewSurface: vi.fn(async () => surface) });
    const rendered = await renderMainView(controller, EXTENSION_A, true), frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const post = vi.spyOn(required(frame.contentWindow), "postMessage").mockImplementation(() => undefined);

    await act(async () => dispatchSettings(frame, "routing-write", { kind: "routing.set", revision: "1", dataJson: "{}" }));
    await settle();
    await act(async () => dispatchSettings(frame, "before-confirmation", { kind: "routing.get" }));
    expect(call).toHaveBeenCalledOnce();
    const check = required([...rendered.container.querySelectorAll("button")].find(button => button.textContent === "extensions.settingsOperationCheck"));
    await act(async () => check.click());
    expect(api.checkOriginal).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal));
    expect(rendered.container.textContent).toContain("extensions.settingsOperationFailed");
    await act(async () => dispatchSettings(frame, "after-confirmation", { kind: "routing.get" }));
    await settle();
    expect(call.mock.calls.map(args => args[1].kind)).toEqual(["routing.set", "routing.get"]);
    expect(postedResponse(post, "after-confirmation")).toMatchObject({ ok: true, result: { revision: "2", dataJson: '{"from":"other settings page"}' } });
    expect(rendered.container.querySelector("iframe")).toBe(frame);
  });

  it("refreshes the native receipt control when reloading retires a settings document with an in-flight effect", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Settings"), settings: { height: 480, mobileCustom: false } };
    const surface = { ...mainViewSurface(extension), purpose: "settings" as const };
    const profile = { id: "profile", serverId: "node", deviceId: "device", name: "Original", origin: "https://orchestrator.example/" };
    const original = parsePendingExtensionSettingsOperation({ operationId: "11111111-1111-4111-8111-111111111111", kind: "setExtensionSettingsRoutingData",
      extensionId: extension.id, resourceId: "resource-original", resourceRevision: "4", expectedRevision: "7", discoveredRevision: `sha256:${"a".repeat(64)}`,
      profile: extensionSettingsProfilePin(profile) });
    let retained: typeof original | undefined;
    const call = vi.fn<ExtensionSettingsApi["call"]>(async () => { retained = original; return new Promise(() => undefined); });
    const api = { open: vi.fn(async () => surface), close: vi.fn(async () => true), call, pending: vi.fn(async () => retained),
      checkOriginal: vi.fn<NonNullable<ExtensionSettingsApi["checkOriginal"]>>(async () => ({ state: "pending" })) };
    const controller = controllerFor({ state: { activeProfile: profile, connectionGeneration: 1 } as AppController["state"],
      getExtension: vi.fn(async () => catalog(extension)), extensionSettingsApi: () => api, getExtensionMainViewSurface: vi.fn(async () => surface) });
    const rendered = await renderMainView(controller, EXTENSION_A, true), frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    dispatchSettings(frame, "original-effect", { kind: "routing.set", revision: "0", dataJson: "{}" }); await settle();
    expect(call).toHaveBeenCalledOnce();
    await act(async () => buttonWithLabel(rendered.container, "extensions.mainView.reload").click()); await settle();
    expect(call.mock.calls[0]![3].aborted).toBe(true); expect(rendered.container.querySelector("iframe")).not.toBe(frame);
    expect(rendered.container.textContent).toContain("extensions.settingsOperationPending");
    await act(async () => required([...rendered.container.querySelectorAll("button")].find(button => button.textContent === "extensions.settingsOperationCheck")).click());
    expect(api.checkOriginal).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal)); expect(call).toHaveBeenCalledOnce();
  });

  it("opens an exact surface in a script-only sandbox, reloads, and fails closed when revoked", async () => {
    const extension = readyExtension(EXTENSION_A, "Review");
    const surface = mainViewSurface(extension);
    const closeExtensionMainView = vi.fn(async () => true);
    const getExtensionMainViewSurface = vi.fn(async () => surface);
    const controller = controllerFor({
      getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface),
      getExtensionMainViewSurface,
      closeExtensionMainView
    });
    const rendered = await renderMainView(controller, EXTENSION_A);

    const iframe = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.src).toMatch(/\/isolated-surface\.html#v1-[a-f0-9]{32}$/u);
    expect(iframe.src).not.toContain(surface.endpoint);
    expect(fetchDocument).toHaveBeenCalledWith(`https://orchestrator.example${surface.endpoint}`, expect.objectContaining({ headers: { "x-joko-isolated-document": "1" } }));
    expect(iframe.hasAttribute("allow")).toBe(false);
    await act(async () => iframe.dispatchEvent(new Event("load")));
    expect(rendered.container.textContent).not.toContain("extensions.mainView.loadingContent");

    await act(async () => buttonWithLabel(rendered.container, "extensions.mainView.reload").click());
    await settle();
    expect(getExtensionMainViewSurface).toHaveBeenCalledWith(surface.id);
    expect(rendered.container.querySelector("iframe")).not.toBe(iframe);

    getExtensionMainViewSurface.mockRejectedValueOnce(new Error("revoked"));
    await act(async () => buttonWithLabel(rendered.container, "extensions.mainView.reload").click());
    await settle();
    expect(rendered.container.textContent).toContain("extensions.mainView.revoked");
    expect(rendered.container.querySelector("iframe")).toBeNull();
    expect(closeExtensionMainView).toHaveBeenCalledWith(surface.id);
  });

  it("keeps the mounted document when the foreground probe extends its lease", async () => {
    const extension = readyExtension(EXTENSION_A, "Review"), surface = mainViewSurface(extension);
    const intervals = vi.spyOn(window, "setInterval");
    const read = vi.fn(async () => ({ ...surface, expiresAt: surface.expiresAt + 15_000 }));
    const close = vi.fn(async () => true);
    const rendered = await renderMainView(controllerFor({ getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface), getExtensionMainViewSurface: read, closeExtensionMainView: close }), EXTENSION_A);
    const frame = required(rendered.container.querySelector("iframe"));
    const tick = intervals.mock.calls.find(([, delay]) => delay === 15_000)?.[0];
    if (typeof tick !== "function") throw new Error("Expected a foreground surface probe.");
    await act(async () => { tick(); });
    expect(read).toHaveBeenCalledExactlyOnceWith(surface.id, expect.any(AbortSignal), true);
    expect(rendered.container.querySelector("iframe")).toBe(frame);
    expect(close).not.toHaveBeenCalled();

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => { tick(); });
    expect(read).toHaveBeenCalledOnce();
  });

  it("retains a local page for a minute, checks its identity before reuse and opens a fresh page after expiry", async () => {
    const extension = readyExtension(EXTENSION_A, "Review"), surface = mainViewSurface(extension);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const resume = deferred<ExtensionMainViewSurfaceView>();
    const read = vi.fn<AppController["getExtensionMainViewSurface"]>(async (_id, _signal, action) =>
      action === "resume" ? resume.promise : surface);
    const close = vi.fn(async () => true), open = vi.fn(async () => surface);
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: open, getExtensionMainViewSurface: read, closeExtensionMainView: close });
    Object.assign(controller.state.activeProfile!, { managedLocal: true });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector("iframe"));
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    const change = async (value: "hidden" | "visible") => act(async () => {
      visibility.mockReturnValue(value);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    vi.useFakeTimers();
    try {
      await change("hidden");
      expect(frame.inert).toBe(true);
      await act(async () => { vi.advanceTimersByTime(59_999); });
      await change("visible");
      expect(read.mock.calls.map(call => call[2])).toEqual(["hidden", "resume"]);
      expect(frame.inert).toBe(true);
      await act(async () => { resume.resolve(surface); });
      expect(frame.inert).toBe(false);
      expect(rendered.container.querySelector("iframe")).toBe(frame);
      expect(close).not.toHaveBeenCalled();
      await change("hidden");
      await act(async () => { vi.advanceTimersByTime(30_000); });
      await change("hidden");
      await act(async () => { vi.advanceTimersByTime(30_000); });
      expect(close).toHaveBeenCalledExactlyOnceWith(surface.id);
      expect(rendered.container.querySelector("iframe")).toBeNull();
      expect(open).toHaveBeenCalledOnce();
      await change("visible");
      expect(open).toHaveBeenCalledTimes(2);
      expect(required(rendered.container.querySelector("iframe"))).not.toBe(frame);
    } finally { vi.useRealTimers(); }
  });

  it("blocks background form requests and releases only the sending plugin page", async () => {
    const extension = readyExtension(EXTENSION_A, "Review"), surface = mainViewSurface(extension);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const close = vi.fn(async () => true), request = vi.fn<AppController["requestExtensionForm"]>();
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface), getExtensionMainViewSurface: vi.fn(async () => surface),
      requestExtensionForm: request, closeExtensionMainView: close });
    Object.assign(controller.state.activeProfile!, { managedLocal: true });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector("iframe"));
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    await act(async () => { visibility.mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); });
    const send = async (source: Window) => act(async () => {
      window.dispatchEvent(new MessageEvent("message", { source, origin: "null",
        data: { type: "joko:extension-form", version: 1, id: "form_" + "1".repeat(32) } }));
    });
    await send(window);
    expect(close).not.toHaveBeenCalled();
    await send(frame.contentWindow!);
    expect(close).toHaveBeenCalledExactlyOnceWith(surface.id);
    expect(rendered.container.querySelector("iframe")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("retires the retained page when its original permission changes while hidden", async () => {
    const extension = readyExtension(EXTENSION_A, "Review"), surface = mainViewSurface(extension);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const close = vi.fn(async () => true);
    const read = vi.fn<AppController["getExtensionMainViewSurface"]>(async (_id, _signal, action) =>
      action === "resume" ? { ...surface, backendGeneration: surface.backendGeneration + 1 } : surface);
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface), getExtensionMainViewSurface: read, closeExtensionMainView: close });
    Object.assign(controller.state.activeProfile!, { managedLocal: true });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector("iframe"));
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    for (const value of ["hidden", "visible"] as const) {
      await act(async () => { visibility.mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange")); });
    }
    expect(rendered.container.querySelector("iframe")).toBeNull();
    expect(rendered.container.textContent).toContain("extensions.mainView.revoked");
    expect(close).toHaveBeenCalledExactlyOnceWith(surface.id);
  });

  it("closes a surface returned after its route request became stale", async () => {
    const extensionA = readyExtension(EXTENSION_A, "Review");
    const extensionB = readyExtension(EXTENSION_B, "Build");
    const surfaceA = mainViewSurface(extensionA);
    const surfaceB = mainViewSurface(extensionB);
    const pendingA = deferred<ExtensionMainViewSurfaceView>();
    const closeExtensionMainView = vi.fn(async () => true);
    const controller = controllerFor({
      getExtension: vi.fn(async (extensionId: string) => catalog(extensionId === EXTENSION_A ? extensionA : extensionB)),
      openExtensionMainView: vi.fn(async (extensionId: string) => extensionId === EXTENSION_A ? pendingA.promise : surfaceB),
      getExtensionMainViewSurface: vi.fn(async () => surfaceB),
      closeExtensionMainView
    });
    const rendered = await renderMainView(controller, EXTENSION_A);
    await rendered.rerender(EXTENSION_B);
    pendingA.resolve(surfaceA);
    await settle();

    expect(required(rendered.container.querySelector<HTMLIFrameElement>("iframe")).src)
      .toMatch(/\/isolated-surface\.html#v1-/u);
    expect(closeExtensionMainView).toHaveBeenCalledWith(surfaceA.id);
    expect(sameExtensionMainViewSurface(surfaceA, surfaceB)).toBe(false);
  });

  it("mediates a declared Library through one generation-fenced session without leaking its host path", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Review"), library: { schemaVersion: 1 as const } };
    const surface = mainViewSurface(extension);
    const opening = deferred<ExtensionLibrarySessionView>();
    const openExtensionLibrary = vi.fn(async () => opening.promise);
    const callExtensionLibrary = vi.fn(async (_sessionId: string, call: unknown) => ({
      kind: "read" as const,
      path: (call as { path: string }).path,
      content: new Uint8Array([4, 5]),
      sha256: "b".repeat(64)
    }));
    const closeExtensionLibrary = vi.fn(async () => true);
    const controller = controllerFor({
      getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface),
      getExtensionMainViewSurface: vi.fn(async () => surface),
      closeExtensionMainView: vi.fn(async () => true),
      getExtensionLibraryOverview: vi.fn(async (): Promise<ExtensionLibraryOverviewView> => ({
        extensionId: extension.id,
        name: extension.name,
        state: "ready",
        location: { kind: "custom", path: "D:\\private\\library", generation: 3n },
        files: 1,
        bytes: 2n,
        diskFreeBytes: 9n,
        softLimitBytes: 8_589_934_592n,
        softLimitExceeded: false,
        orphaned: false,
        trashCount: 0,
        graceCount: 0
      })),
      openExtensionLibrary,
      callExtensionLibrary,
      closeExtensionLibrary
    });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const target = required(frame.contentWindow);
    const postMessage = vi.spyOn(target, "postMessage").mockImplementation(() => undefined);

    dispatchBridge(frame, "status-1", { kind: "status" });
    dispatchBridge(frame, "read-1", { kind: "read", path: "notes/a.txt" });
    dispatchBridge(frame, "read-2", { kind: "read", path: "notes/b.txt" });
    dispatchBridge(frame, "ignored-origin", { kind: "open" }, "https://extension.invalid");
    window.dispatchEvent(new MessageEvent("message", {
      data: bridgeRequest("ignored-source", { kind: "open" }),
      origin: "null",
      source: window
    }));
    await settle();
    expect(openExtensionLibrary).toHaveBeenCalledTimes(1);
    expect(openExtensionLibrary).toHaveBeenCalledWith(extension.id, extension.revision, surface.id, expect.any(AbortSignal));
    expect(callExtensionLibrary).not.toHaveBeenCalled();

    const statusResponse = postedResponse(postMessage, "status-1");
    expect(statusResponse).toMatchObject({
      type: EXTENSION_LIBRARY_BRIDGE_RESPONSE,
      ok: true,
      result: { state: "ready", location: "custom", files: 1, bytes: 2n }
    });
    expect((statusResponse.result as Record<string, unknown>)["path"]).toBeUndefined();
    expect(postMessage.mock.calls.some(([value]) => (value as { id?: string }).id === "ignored-origin")).toBe(false);
    expect(postMessage.mock.calls.some(([value]) => (value as { id?: string }).id === "ignored-source")).toBe(false);

    opening.resolve(librarySession(extension.id));
    await settle();
    expect(callExtensionLibrary).toHaveBeenCalledTimes(2);
    expect(postedResponse(postMessage, "read-1")).toMatchObject({ ok: true, result: { kind: "read", path: "notes/a.txt" } });
    expect(postedResponse(postMessage, "read-2")).toMatchObject({ ok: true, result: { kind: "read", path: "notes/b.txt" } });

    dispatchBridge(frame, "open-1", { kind: "open" });
    await settle();
    expect(postedResponse(postMessage, "open-1")).toMatchObject({
      ok: true,
      result: { extensionId: extension.id, bindingGeneration: 3n }
    });
    expect((postedResponse(postMessage, "open-1").result as Record<string, unknown>)["id"]).toBeUndefined();
  });

  it("retires the Library session and suppresses a late frame response on reload", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Review"), library: { schemaVersion: 1 as const } };
    const surface = mainViewSurface(extension);
    const late = deferred<{ readonly kind: "stat"; readonly entry: never }>();
    const closeExtensionLibrary = vi.fn(async () => true);
    const controller = controllerFor({
      getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface),
      getExtensionMainViewSurface: vi.fn(async () => surface),
      closeExtensionMainView: vi.fn(async () => true),
      openExtensionLibrary: vi.fn(async () => librarySession(extension.id)),
      callExtensionLibrary: vi.fn(async () => late.promise),
      closeExtensionLibrary
    });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const postMessage = vi.spyOn(required(frame.contentWindow), "postMessage").mockImplementation(() => undefined);
    dispatchBridge(frame, "late-1", { kind: "stat", path: "art/output.png" });
    await settle();

    await act(async () => buttonWithLabel(rendered.container, "extensions.mainView.reload").click());
    await settle();
    expect(closeExtensionLibrary).toHaveBeenCalledWith("library_session_0123456789abcdef0123456789abcdef");
    late.resolve({ kind: "stat", entry: undefined as never });
    await settle();
    expect(postMessage.mock.calls.some(([value]) => (value as { id?: string }).id === "late-1")).toBe(false);
  });

  it("returns stable Library failure categories without exposing the service error text", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Review"), library: { schemaVersion: 1 as const } };
    const surface = mainViewSurface(extension);
    const controller = controllerFor({
      getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface),
      getExtensionMainViewSurface: vi.fn(async () => surface),
      closeExtensionMainView: vi.fn(async () => true),
      openExtensionLibrary: vi.fn(async () => librarySession(extension.id)),
      closeExtensionLibrary: vi.fn(async () => true),
      callExtensionLibrary: vi.fn(async () => {
        throw new ConnectError("D:\\private\\library capacity details", Code.ResourceExhausted);
      })
    });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const postMessage = vi.spyOn(required(frame.contentWindow), "postMessage").mockImplementation(() => undefined);

    dispatchBridge(frame, "limited-1", { kind: "read", path: "notes/a.txt" });
    await settle();

    expect(postedResponse(postMessage, "limited-1")).toMatchObject({
      ok: false,
      error: {
        code: "LIMIT_EXCEEDED",
        message: "Extension Library request exceeded a storage or result limit."
      }
    });
    expect(JSON.stringify(postedResponse(postMessage, "limited-1"))).not.toContain("private");
  });

  it("keeps a Library write stream after a missing file and retires a missing session", async () => {
    const extension = { ...readyExtension(EXTENSION_A, "Review"), library: { schemaVersion: 1 as const } };
    const expiresAt = Date.now() + 60_000;
    const surface = { ...mainViewSurface(extension), expiresAt }, session = { ...librarySession(extension.id), expiresAt };
    const openExtensionLibrary = vi.fn(async () => session), closeExtensionLibrary = vi.fn(async () => true);
    const streamId = "library-stream-original";
    const callExtensionLibrary = vi.fn(async (_sessionId: string, call: ExtensionLibraryCallView) => {
      switch (call.kind) {
        case "writeBegin": return { kind: "stream" as const, streamId, receivedBytes: 0n, nextSequence: 0, aborted: false };
        case "writeChunk": return { kind: "stream" as const, streamId, receivedBytes: BigInt(call.sequence + 1), nextSequence: call.sequence + 1, aborted: false };
        case "writeCommit": return { kind: "write" as const, path: "notes/new.txt", bytes: 2n, sha256: "a".repeat(64) };
        case "read": throw new ConnectError("Library read was unavailable.", Code.NotFound, undefined, call.path === "notes/missing.txt"
          ? [{ desc: ErrorInfoSchema, value: create(ErrorInfoSchema, { code: EXTENSION_LIBRARY_FILE_NOT_FOUND }) }] : undefined);
        default: throw new Error("Unexpected Library command.");
      }
    });
    const controller = controllerFor({ getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface), getExtensionMainViewSurface: vi.fn(async () => surface), closeExtensionMainView: vi.fn(async () => true),
      openExtensionLibrary, closeExtensionLibrary, callExtensionLibrary });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const post = vi.spyOn(required(frame.contentWindow), "postMessage").mockImplementation(() => undefined);
    dispatchBridge(frame, "begin", { kind: "writeBegin", path: "notes/new.txt", totalBytes: 2n }); await settle();
    dispatchBridge(frame, "first", { kind: "writeChunk", streamId, sequence: 0, content: Uint8Array.of(1) }); await settle();
    expect(postedResponse(post, "first")).toMatchObject({ ok: true, result: { streamId, receivedBytes: 1n, nextSequence: 1 } });
    dispatchBridge(frame, "missing-file", { kind: "read", path: "notes/missing.txt" }); await settle();
    expect(postedResponse(post, "missing-file")).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    dispatchBridge(frame, "second", { kind: "writeChunk", streamId, sequence: 1, content: Uint8Array.of(2) }); await settle();
    dispatchBridge(frame, "commit", { kind: "writeCommit", streamId }); await settle();
    expect(postedResponse(post, "second")).toMatchObject({ ok: true, result: { streamId, receivedBytes: 2n } });
    expect(postedResponse(post, "commit")).toMatchObject({ ok: true, result: { bytes: 2n } });
    expect(openExtensionLibrary).toHaveBeenCalledOnce();
    expect(callExtensionLibrary.mock.calls.map(([sessionId]) => sessionId)).toEqual(Array<string>(5).fill(session.id));
    expect(closeExtensionLibrary).not.toHaveBeenCalled();
    dispatchBridge(frame, "missing-session", { kind: "read", path: "notes/new.txt" }); await settle();
    expect(postedResponse(post, "missing-session")).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(closeExtensionLibrary).toHaveBeenCalledExactlyOnceWith(session.id);
  });

  it("keeps reveal, save, and PNG clipboard gestures in the trusted parent and returns no host path", async () => {
    const reveal = vi.fn(async () => true);
    const beginSave = vi.fn(async () => ({ cancelled: false as const, ticketId: `extension_library_save_${"c".repeat(32)}` }));
    const sourceBytes = new TextEncoder().encode("bytes from other node");
    const commitSave = vi.fn<NonNullable<Window["jokoDesktop"]>["extensionLibraries"]["commitSave"]>(async (request, source) => {
      expect(await source.read(0, request.totalBytes)).toEqual(sourceBytes);
      await source.verify();
      return request.totalBytes;
    });
    const cancelSave = vi.fn(async () => undefined);
    const clipboardWrite = vi.fn<NonNullable<Window["jokoDesktop"]>["extensionLibraries"]["clipboardWrite"]>(async request => request.bytes.byteLength);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        capabilities: ["extension.libraryGestures"],
        extensionLibraries: { reveal, beginSave, commitSave, cancelSave, clipboardWrite, pickLocation: vi.fn() }
      }
    });
    const extension = { ...readyExtension(EXTENSION_A, "Review"), library: { schemaVersion: 1 as const } };
    const surface = mainViewSurface(extension);
    let authorityCurrent = true;
    const tag = `"${"a".repeat(64)}"`;
    const callExtensionLibrary = vi.fn(async (_sessionId: string, call: ExtensionLibraryCallView, _signal?: AbortSignal, source?: ExtensionLibrarySourceMatch) => {
      if (source?.tag === "*") source.capture?.(tag);
      else if (source !== undefined) {
        expect(source.tag).toBe(tag);
        if (!authorityCurrent) throw new ConnectError("Original Library was disabled.", Code.FailedPrecondition);
      }
      if (call.kind === "read") return { kind: "read" as const, path: call.path, content: sourceBytes, sha256: "f".repeat(64) };
      if (call.kind !== "stat") throw new Error("Unexpected Library operation.");
      return { kind: "stat" as const, entry: { path: call.path, kind: "file" as const, bytes: BigInt(sourceBytes.length), modifiedAt: 1_800_000_000_000 } };
    });
    const controller = controllerFor({
      getExtension: vi.fn(async () => catalog(extension)),
      openExtensionMainView: vi.fn(async () => surface),
      getExtensionMainViewSurface: vi.fn(async () => surface),
      closeExtensionMainView: vi.fn(async () => true),
      openExtensionLibrary: vi.fn(async () => librarySession(extension.id)),
      closeExtensionLibrary: vi.fn(async () => true),
      callExtensionLibrary,
      getExtensionLibraryOverview: vi.fn(async (): Promise<ExtensionLibraryOverviewView> => ({
        extensionId: extension.id,
        name: extension.name,
        state: "ready",
        location: { kind: "custom", path: "D:\\private\\library", generation: 3n },
        files: 1,
        bytes: 21n,
        softLimitBytes: 8_589_934_592n,
        softLimitExceeded: false,
        orphaned: false,
        trashCount: 0,
        graceCount: 0
      }))
    });
    const rendered = await renderMainView(controller, EXTENSION_A);
    const frame = required(rendered.container.querySelector<HTMLIFrameElement>("iframe"));
    const postMessage = vi.spyOn(required(frame.contentWindow), "postMessage").mockImplementation(() => undefined);

    dispatchBridge(frame, "capabilities-native", { kind: "capabilities" });
    dispatchBridge(frame, "reveal-native", { kind: "reveal", path: "exports/art.png" });
    dispatchBridge(frame, "save-native", { kind: "saveAs", path: "exports/art.png", name: "drawing.png" });
    dispatchBridge(frame, "clipboard-native", { kind: "clipboardWrite", content: new Uint8Array(18_000_000) });
    await settle();
    await settle();

    expect(postedResponse(postMessage, "capabilities-native")).toMatchObject({
      ok: true,
      result: { operations: expect.arrayContaining(["reveal", "saveAs", "clipboardWrite"]) }
    });
    expect(reveal).toHaveBeenCalledWith({
      extensionId: extension.id,
      root: "D:\\private\\library",
      path: "exports/art.png"
    });
    expect(beginSave).toHaveBeenCalledWith({ extensionId: extension.id, name: "drawing.png" });
    expect(commitSave).toHaveBeenCalledWith({
      extensionId: extension.id,
      ticketId: `extension_library_save_${"c".repeat(32)}`,
      totalBytes: sourceBytes.length
    }, { read: expect.any(Function), verify: expect.any(Function) });
    expect(callExtensionLibrary).toHaveBeenCalledWith(expect.any(String),
      { kind: "read", path: "exports/art.png", offset: 0n, length: BigInt(sourceBytes.length) }, expect.any(AbortSignal), { tag });
    expect(clipboardWrite).toHaveBeenCalledOnce();
    expect(clipboardWrite.mock.calls[0]?.[0].extensionId).toBe(extension.id);
    expect(clipboardWrite.mock.calls[0]?.[0].bytes.byteLength).toBe(18_000_000);
    expect(cancelSave).not.toHaveBeenCalled();
    expect(postedResponse(postMessage, "reveal-native")).toMatchObject({ ok: true, result: { path: "exports/art.png" } });
    expect(postedResponse(postMessage, "save-native")).toMatchObject({
      ok: true, result: { cancelled: false, path: "exports/art.png", bytes: sourceBytes.length }
    });
    expect(postedResponse(postMessage, "clipboard-native")).toMatchObject({ ok: true, result: { bytes: 18_000_000 } });
    for (const id of ["reveal-native", "save-native", "clipboard-native"]) {
      expect(JSON.stringify(postedResponse(postMessage, id))).not.toContain("private");
    }

    dispatchBridge(frame, "clipboard-too-large", { kind: "clipboardWrite", content: new Uint8Array(20_000_001) });
    expect(postedResponse(postMessage, "clipboard-too-large")).toMatchObject({ ok: false, error: { code: "TOO_LARGE" } });
    expect(clipboardWrite).toHaveBeenCalledOnce();

    clipboardWrite.mockRejectedValueOnce({ code: "RATE_LIMITED" });
    dispatchBridge(frame, "clipboard-rate", { kind: "clipboardWrite", content: new Uint8Array([1, 2, 3, 4]) });
    await settle();
    expect(clipboardWrite).toHaveBeenCalledTimes(2);
    expect(postedResponse(postMessage, "clipboard-rate")).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });

    commitSave.mockImplementationOnce(async (request, source) => {
      await source.read(0, request.totalBytes);
      authorityCurrent = false;
      await source.verify();
      throw new Error("A revoked save must fail verification.");
    });
    dispatchBridge(frame, "save-revoked", { kind: "saveAs", path: "exports/art.png" });
    await settle();
    await settle();
    expect(postedResponse(postMessage, "save-revoked")).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(cancelSave).toHaveBeenCalledTimes(1);
  });
});

function controllerFor(methods: Partial<AppController>): AppController {
  return {
    state: { activeProfile: { origin: "https://orchestrator.example/" } },
    navigate: vi.fn(),
    ...methods
  } as unknown as AppController;
}

async function renderMainView(controller: AppController, extensionId: string, settings = false): Promise<{
  readonly container: HTMLDivElement;
  readonly rerender: (nextExtensionId: string, nextController?: AppController) => Promise<void>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = async (nextExtensionId: string, nextController = controller): Promise<void> => {
    await act(async () => root.render(<ExtensionMainViewPage
      controller={nextController}
      extensionId={nextExtensionId}
      t={(key) => key}
      navigationOpen
      onOpenNavigation={() => undefined}
      onOpenIndependent={() => undefined}
      settings={settings}
    />));
    await settle();
  };
  await render(extensionId);
  return { container, rerender: render };
}

function readyExtension(id: string, name: string): ExtensionCatalogEntryView {
  return {
    id,
    revision: 7n,
    owner: { kind: "resource", resourceId: `resource-${id}`, discoveredRevision: `sha256:${id}`, resourceRevision: 4n },
    source: "local",
    installed: true,
    installState: "installed",
    name,
    description: `${name} surface`,
    enabled: true,
    mainView: { title: name, icon: "layout" },
    sidebarSupported: true,
    sidebarVisible: true,
    tools: [],
    permissions: [],
    commands: [],
    setup: { state: "ready", attemptId: `attempt-${id}`, revision: 2n, fields: [] },
    useSupported: false
  };
}

function mainViewSurface(extension: ExtensionCatalogEntryView): ExtensionMainViewSurfaceView {
  if (extension.owner.kind !== "resource") throw new Error("Expected a Resource-owned Extension.");
  const suffix = extension.id.slice("extension_".length);
  return {
    id: `extension_surface_${suffix}`,
    extensionId: extension.id,
    owner: extension.owner,
    backendId: "backend-1",
    backendRevision: 3n,
    backendGeneration: 5,
    endpoint: `/v1/extensions/main-views/extension_surface_${suffix}/${"a".repeat(64)}/index.html`,
    title: extension.name,
    icon: "layout",
    expiresAt: Date.UTC(2026, 8, 14, 2)
  };
}

function catalog(extension: ExtensionCatalogEntryView) {
  return { revision: 11n, extensions: [extension], recoveredFromCorruption: false };
}

function librarySession(extensionId: string): ExtensionLibrarySessionView {
  return {
    id: "library_session_0123456789abcdef0123456789abcdef",
    extensionId,
    expiresAt: Date.UTC(2026, 8, 14, 3),
    bindingGeneration: 3n,
    limits: {
      maximumReadBytes: 16_777_216n,
      maximumWriteBytes: 16_777_216n,
      maximumStreamBytes: 8_589_934_592n,
      maximumPathCharacters: 512,
      maximumPathSegments: 32,
      maximumListPageSize: 500,
      maximumFiles: 50_000,
      softLimitBytes: 8_589_934_592n,
      diskReserveBytes: 1_073_741_824n
    }
  };
}

function bridgeRequest(id: string, operation: unknown) {
  return { type: EXTENSION_LIBRARY_BRIDGE_REQUEST, version: 1, id, operation };
}

function settingsRequest(id: string, command: unknown) { return { type: "joko:extension-settings-request", version: 1, id, command }; }
function dispatchSettings(frame: HTMLIFrameElement, id: string, command: unknown, origin = "null"): void {
  window.dispatchEvent(new MessageEvent("message", { data: settingsRequest(id, command), origin, source: required(frame.contentWindow) }));
}

function dispatchBridge(frame: HTMLIFrameElement, id: string, operation: unknown, origin = "null"): void {
  window.dispatchEvent(new MessageEvent("message", {
    data: bridgeRequest(id, operation),
    origin,
    source: required(frame.contentWindow)
  }));
}

function postedResponse(
  postMessage: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } },
  id: string
): Record<string, unknown> {
  const value = postMessage.mock.calls.map((call) => call[0])
    .find((message: unknown) => (message as { id?: string }).id === id);
  return required(value) as Record<string, unknown>;
}

function buttonWithLabel(container: ParentNode, label: string): HTMLButtonElement {
  return required(container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`));
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected rendered value.");
  return value;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
