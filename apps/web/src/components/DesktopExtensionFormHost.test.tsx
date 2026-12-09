// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AnswerDesktopExtensionFormRequestSchema, decodeExtensionFormValues, parseExtensionForm, WatchDesktopExtensionFormsResponseSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import type { AppController } from "../controller.js";
import { DesktopExtensionFormHost, ExtensionFormDialog } from "./DesktopExtensionFormHost.js";

it("keeps edits on the original window through blur, and retires the dialog when the connection changes", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const streams = new Map<string, () => void>();
  const host = {
    watch: vi.fn((_server: string, nonce: string, _receive: (bytes: Uint8Array) => void) => new Promise<void>(resolve => streams.set(nonce, resolve))),
    close: vi.fn(async (nonce: string) => { streams.get(nonce)?.(); streams.delete(nonce); }),
    answer: vi.fn(async (_nonce: string, _bytes: Uint8Array) => true)
  };
  vi.stubGlobal("jokoDesktop", { extensionForms: host });
  const state = { activeProfile: { id: "local", serverId: "service", managedLocal: true }, connectionGeneration: 1, connectionState: "connected",
    managedOrchestratorStatus: { state: "ready", connection: { serverId: "service" } } };
  const spec = parseExtensionForm({ title: "Configure", fields: [{ key: "enabled", type: "switch", label: "Enabled" }] });
  const node = document.createElement("div"); document.body.appendChild(node);
  const root = createRoot(node);
  const render = (connectionState: string) => root.render(<DesktopExtensionFormHost controller={{ state: { ...state, connectionState } } as unknown as AppController} t={(key, data) => translate("en", key, data)} />);
  const deliver = (index: number, requestId: string, present = true) => host.watch.mock.calls[index]![2](toBinary(WatchDesktopExtensionFormsResponseSchema,
    create(WatchDesktopExtensionFormsResponseSchema, { requestId, extensionName: "Installed", ...(present && { spec }) })));
  try {
    await act(async () => render("connected"));
    await act(async () => deliver(0, "original"));
    const enabled = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    await act(async () => enabled.click());
    focus.mockReturnValue(false);
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(host.close).not.toHaveBeenCalled();
    expect(enabled.checked).toBe(true);
    focus.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(host.watch).toHaveBeenCalledTimes(1);
    await act(async () => document.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    const [nonce, bytes] = host.answer.mock.calls[0]!;
    expect(nonce).toBe(host.watch.mock.calls[0]![1]);
    const answer = fromBinary(AnswerDesktopExtensionFormRequestSchema, bytes);
    expect(answer.requestId).toBe("original");
    expect(decodeExtensionFormValues(answer.values)).toEqual({ enabled: true });
    await act(async () => deliver(0, "original", false));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => deliver(1, "second"));
    await act(async () => render("disconnected"));
    expect(host.close).toHaveBeenLastCalledWith(host.watch.mock.calls[1]![1]);
    await act(async () => deliver(1, "stale"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.answer).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals(); focus.mockRestore(); }
});

it("uses the installed name, editable list values, required fields and a separate destructive-action confirmation", async () => {
  const spec = parseExtensionForm({ title: "Edit items", fields: [{ type: "list", key: "items", label: "Items", itemLabel: "Item",
    maxItems: 2, fields: [{ type: "text", key: "name", label: "Name", required: true }, { type: "switch", key: "enabled", label: "Enabled" }] }],
    values: { items: [{ id: "original", name: "One", enabled: true }] }, action: { id: "remove", text: "Delete all", danger: true, confirm: "Delete these entries?" } });
  const node = document.createElement("div"); document.body.appendChild(node);
  const root = createRoot(node), answer = vi.fn();
  const button = (text: string) => [...document.querySelectorAll("button")].find(item => item.textContent === text)!;
  try {
    await act(async () => root.render(<ExtensionFormDialog spec={spec} extensionName="Installed extension" answer={answer} t={(key, data) => translate("en", key, data)} />));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Installed extension");
    await act(async () => button("Save").click());
    expect(answer).toHaveBeenLastCalledWith("submit", { items: [{ id: "original", name: "One", enabled: true }] });
    answer.mockClear();
    await act(async () => button("Add").click());
    expect(button("Save").disabled).toBe(true);
    await act(async () => button("Delete all").click());
    expect(document.body.textContent).toContain("Delete these entries?");
    expect(answer).not.toHaveBeenCalled();
    await act(async () => button("Cancel").click());
    expect(button("Save").disabled).toBe(true);
    await act(async () => button("Delete all").click());
    await act(async () => button("Delete all").click());
    expect(answer).toHaveBeenCalledExactlyOnceWith("action");
  } finally { await act(async () => root.unmount()); node.remove(); }
});

it("auto-grows textarea fields from 2 rows up to 240px, scrolls beyond 240px, preserves user-dragged height, and disconnects ResizeObserver", async () => {
  const observers: FakeResizeObserver[] = [];
  class FakeResizeObserver {
    readonly disconnect = vi.fn();
    constructor(readonly callback: () => void) { observers.push(this); }
    observe() {}
    unobserve() {}
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  let natural = 46;
  let width = 320;
  const proto = HTMLTextAreaElement.prototype;
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => natural });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => width });
  const spec = parseExtensionForm({
    title: "Feedback",
    fields: [{ type: "textarea", key: "notes", label: "Notes", maxLength: 800 }],
    values: { notes: "Initial two-line note" }
  });
  const node = document.createElement("div"); document.body.appendChild(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<ExtensionFormDialog spec={spec} extensionName="Installed" answer={vi.fn()} t={(key, data) => translate("en", key, data)} />));
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(textarea.rows).toBe(2);
    expect(textarea.style.height).toBe("48px");
    expect(textarea.style.overflowY).toBe("hidden");

    // Grows with content up to 240px cap, then switches to inner scroll
    natural = 300;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(textarea, "Longer content\n".repeat(15));
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.style.height).toBe("240px");
    expect(textarea.style.overflowY).toBe("auto");

    // Narrower container re-measures when not dragged
    natural = 110;
    width = 200;
    await act(async () => observers.at(-1)!.callback());
    expect(textarea.style.height).toBe("112px");
    expect(textarea.style.overflowY).toBe("hidden");

    // User-dragged height is preserved across further edits
    textarea.style.height = "360px";
    await act(async () => observers.at(-1)!.callback());
    expect(textarea.style.overflowY).toBe("auto");
    natural = 500;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(textarea, "Dragged and still typing");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.style.height).toBe("360px");
    expect(textarea.style.overflowY).toBe("auto");
  } finally {
    await act(async () => root.unmount());
    node.remove();
    expect(observers.length).toBeGreaterThan(0);
    expect(observers.every((observer) => observer.disconnect.mock.calls.length > 0)).toBe(true);
    Reflect.deleteProperty(proto, "scrollHeight");
    Reflect.deleteProperty(proto, "clientWidth");
    vi.unstubAllGlobals();
  }
});
