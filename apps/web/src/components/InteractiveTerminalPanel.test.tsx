// @vitest-environment jsdom
import { Code, ConnectError } from "@connectrpc/connect";
import { act } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { applyAppearanceTypography, DEFAULT_APPEARANCE_PREFERENCES } from "../appearance-settings.js";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { TerminalAppearanceView, TerminalCapabilitiesView, TerminalUpdateView, TerminalView } from "../model.js";
import { InteractiveTerminalPanel } from "./InteractiveTerminalPanel.js";

const mocks = vi.hoisted(() => ({ terminals: [] as any[], fit: vi.fn(), links: [] as ((event: MouseEvent, uri: string) => void)[] }));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  options: any; cols = 90; rows = 30; input = (_data: string) => {}; key = (_event: KeyboardEvent) => true;
  selection = ""; write = vi.fn((_data: string, parsed?: () => void) => parsed?.()); reset = vi.fn(); dispose = vi.fn(); focus = vi.fn(() => this.textarea?.focus()); element: HTMLElement | undefined; resize = vi.fn();
  textarea: HTMLTextAreaElement | undefined; modes = { sendFocusMode: false };
  parser = { registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })), registerDcsHandler: vi.fn(() => ({ dispose: vi.fn() })), registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };
  constructor(options: any) { this.options = options; mocks.terminals.push(this); }
  open(slot: HTMLElement) {
    this.element = slot;
    this.textarea = slot.appendChild(slot.ownerDocument.createElement("textarea"));
    this.textarea.className = "xterm-helper-textarea";
    this.textarea.addEventListener("focus", () => { if (this.modes.sendFocusMode && !this.options.disableStdin) this.input("\x1b[I"); });
    this.textarea.addEventListener("blur", () => { if (this.modes.sendFocusMode && !this.options.disableStdin) this.input("\x1b[O"); });
  }
  loadAddon() {} attachCustomKeyEventHandler(handler: typeof this.key) { this.key = handler; }
  onData(handler: typeof this.input) { this.input = handler; return { dispose: vi.fn() }; }
  hasSelection() { return this.selection !== ""; } getSelection() { return this.selection; }
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = mocks.fit; } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class { constructor(handler: (event: MouseEvent, uri: string) => void) { mocks.links.push(handler); } } }));

let root: Root | undefined;
beforeAll(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  root = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  mocks.terminals.splice(0); mocks.links.splice(0); mocks.fit.mockClear();
});

const capabilities: TerminalCapabilitiesView = { support: "supported", shells: [{ id: "shell", label: "Shell" }], defaultShellId: "shell", canList: true, maximumTerminals: 16, maximumInputBytes: 5, maximumColumns: 500, maximumRows: 200 };
const initial: TerminalView = { id: "terminal-one", sessionId: "session-one", targetId: "target-one", generation: 1n, status: "running", exitConfirmed: false, shellId: "shell", shellLabel: "Shell", cwd: "/workspace", columns: 80, rows: 24, createdAt: 1, updatedAt: 1 };
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);

it("fits the open terminal in the new typeface after it loads", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  const rootElement = document.documentElement;
  const priorStyle = rootElement.getAttribute("style");
  vi.spyOn(window, "getComputedStyle").mockImplementation(() => {
    const style = document.createElement("div").style;
    style.fontFamily = rootElement.style.getPropertyValue("--app-font-terminal").split(",")[0] || "monospace";
    style.fontSize = rootElement.style.getPropertyValue("--app-terminal-font-size") || "14px";
    for (const name of ["--surface", "--text", "--surface-hover", "--text-soft", "--red", "--green", "--amber", "--blue", "--purple"]) {
      style.setProperty(name, "#123456");
    }
    return style;
  });
  let releaseFont!: () => void;
  const load = vi.fn((_font: string) => new Promise<FontFace[]>((resolve) => { releaseFont = () => resolve([]); }));
  const priorFonts = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", { configurable: true, value: {
    ready: Promise.resolve(), check: (font: string) => !font.includes("Fixture Mono"), load
  } });
  const watchTerminal = vi.fn<AppController["watchTerminal"]>(async (_session, _terminal, _generation, _appearance, update, _after, signal) => {
    await update({ kind: "reset", terminal: initial, appearanceRevision: 1n, activeColorOverrides: "", sequence: 1n, data: "Original screen" });
    if (signal === undefined || signal.aborted) return;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const controller = {
    state: { connectionState: "connected" }, watchTerminal, getTerminal: vi.fn(async () => initial),
    updateTerminalAppearance: vi.fn<AppController["updateTerminalAppearance"]>(async (_session, _terminal, _generation, appearance) => ({
      accepted: true, acceptedViewRevision: appearance.viewRevision, appearanceRevision: 1n, ownsDefaults: false
    }))
  } as unknown as AppController;
  try {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root!.render(<InteractiveTerminalPanel active controller={controller} sessionId={initial.sessionId}
      terminalId={initial.id} capabilities={capabilities} t={t} onState={vi.fn()} />));
    await vi.waitFor(() => expect(mocks.fit).toHaveBeenCalled());
    const terminal = mocks.terminals[0];
    const fits = mocks.fit.mock.calls.length;
    expect(terminal.options).toMatchObject({ fontFamily: "monospace", fontSize: 14 });

    await act(async () => applyAppearanceTypography({ ...DEFAULT_APPEARANCE_PREFERENCES,
      terminalFamily: '"Fixture Mono"', terminalSize: 18
    }, [rootElement]));
    await vi.waitFor(() => expect(load).toHaveBeenCalledExactlyOnceWith('18px "Fixture Mono"'));
    expect(terminal.options).toMatchObject({ fontFamily: "monospace", fontSize: 14 });
    await act(async () => releaseFont());
    await vi.waitFor(() => expect(terminal.options).toMatchObject({ fontFamily: '"Fixture Mono"', fontSize: 18 }));
    expect(mocks.fit.mock.calls.length).toBeGreaterThan(fits);
    expect(watchTerminal).toHaveBeenCalledOnce();
    expect(terminal.write).toHaveBeenCalledWith("Original screen", expect.any(Function));
    expect(terminal.dispose).not.toHaveBeenCalled();
  } finally {
    if (priorFonts === undefined) Reflect.deleteProperty(document, "fonts");
    else Object.defineProperty(document, "fonts", priorFonts);
    if (priorStyle === null) rootElement.removeAttribute("style"); else rootElement.setAttribute("style", priorStyle);
  }
});

it("waits for the live appearance acknowledgement, replays current overrides after queued theme changes and retires old connections", async () => {
  vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); disconnect = vi.fn(); });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  let color = "#123456";
  vi.spyOn(window, "getComputedStyle").mockReturnValue({ getPropertyValue: () => color, fontFamily: "monospace", fontSize: "14px" } as unknown as CSSStyleDeclaration);
  const watches: { update: (frame: TerminalUpdateView) => Promise<void>; signal: AbortSignal; appearance: TerminalAppearanceView }[] = [];
  let acceptFirst!: () => void;
  const updateAppearance = vi.fn(async (_session: string, _id: string, _generation: bigint, appearance: TerminalAppearanceView, _claim: boolean, expected: bigint) => {
    const first = updateAppearance.mock.calls.length === 1;
    if (first) await new Promise<void>((resolve) => { acceptFirst = resolve; });
    return { accepted: !first, acceptedViewRevision: first ? 1n : appearance.viewRevision, appearanceRevision: first ? 3n : expected + 1n, ownsDefaults: !first };
  });
  const api = {
    getTerminal: vi.fn(async () => initial),
    watchTerminal: vi.fn(async (_session: string, _id: string, _generation: bigint, appearance: TerminalAppearanceView, update: (frame: TerminalUpdateView) => Promise<void>, _cursor: bigint | undefined, signal: AbortSignal) => {
      watches.push({ update, signal, appearance });
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }),
    updateTerminalAppearance: updateAppearance, writeTerminal: vi.fn(async () => undefined), resizeTerminal: vi.fn(async () => undefined),
    openHttpLink: vi.fn(async () => undefined)
  };
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const render = async (methods = api, currentCapabilities = capabilities) => act(async () => root!.render(<InteractiveTerminalPanel controller={{ ...methods, state: { connectionState: "connected", activeProfile: { id: "profile", serverId: "server" } } } as unknown as AppController} sessionId="session-one" terminalId="terminal-one" active capabilities={currentCapabilities} t={t} onState={vi.fn()} />));
  await render();
  const terminal = mocks.terminals[0]!;
  expect(watches[0]!.appearance.palette.foregroundRgb).toBe(0x123456);
  expect(terminal.options.disableStdin).toBe(true);
  let first!: Promise<void>;
  await act(async () => { first = watches[0]!.update({ kind: "reset", terminal: initial, sequence: 1n, appearanceRevision: 1n, activeColorOverrides: "", data: "screen" }); });
  expect(updateAppearance).toHaveBeenCalledTimes(1);
  await act(async () => terminal.input("before ack"));
  expect(api.writeTerminal).not.toHaveBeenCalled();
  await act(async () => { acceptFirst(); await first; });
  expect(terminal.options.disableStdin).toBe(false);
  expect(updateAppearance.mock.calls[0]?.[3].viewRevision).toBe(updateAppearance.mock.calls[1]?.[3].viewRevision);
  expect(updateAppearance.mock.calls[1]?.[5]).toBe(3n);
  const readOnlyCapabilities: TerminalCapabilitiesView = { ...capabilities, support: "disabledByPolicy", reason: "This task only permits review reads." };
  await render(api, readOnlyCapabilities);
  expect(terminal.options.disableStdin).toBe(true);
  expect(host.textContent).toContain(readOnlyCapabilities.reason);
  await act(async () => terminal.input("read-only input"));
  await act(async () => watches[0]!.update({ kind: "state", terminal: initial, sequence: 2n, appearanceRevision: 1n, data: "" }));
  expect(terminal.options.disableStdin).toBe(true);
  expect(api.writeTerminal).not.toHaveBeenCalled();
  expect(terminal.dispose).not.toHaveBeenCalled();
  await render();
  expect(terminal.options.disableStdin).toBe(false);
  const override = "\x1b]11;rgb:1111/2222/3333\x1b\\";
  let parsed!: () => void;
  terminal.write.mockImplementationOnce((_data: string, done: () => void) => { parsed = done; });
  let output!: Promise<void>;
  await act(async () => { output = watches[0]!.update({ kind: "output", sequence: 2n, appearanceRevision: 2n, activeColorOverrides: override, data: override }); });
  color = "#654321";
  await act(async () => document.documentElement.setAttribute("data-theme", "dark"));
  expect(terminal.options.theme.background).toBe("#123456");
  await act(async () => { parsed(); await output; });
  expect(terminal.options.theme.background).toBe("#654321");
  expect(terminal.write).toHaveBeenLastCalledWith(override, expect.any(Function));
  expect(updateAppearance.mock.calls.at(-1)?.[4]).toBe(false);
  expect(updateAppearance.mock.calls.at(-1)?.[3].palette.foregroundRgb).toBe(0x654321);
  let releaseBackground!: () => void;
  updateAppearance.mockImplementationOnce(async (_session, _id, _generation, appearance) => new Promise((resolve) => {
    releaseBackground = () => resolve({ accepted: true, acceptedViewRevision: appearance.viewRevision, appearanceRevision: 90n, ownsDefaults: false });
  }));
  color = "#102030";
  await act(async () => document.documentElement.setAttribute("data-theme", "queued"));
  await act(async () => terminal.input("retired focus input"));
  const outside = document.body.appendChild(document.createElement("button"));
  await act(async () => outside.focus());
  await act(async () => terminal.focus());
  const beforeClaim = updateAppearance.mock.calls.length;
  await act(async () => releaseBackground());
  expect(updateAppearance.mock.calls.length).toBe(beforeClaim + 1);
  expect(api.writeTerminal).not.toHaveBeenCalled();
  await act(async () => terminal.input("ok"));
  expect(api.writeTerminal).toHaveBeenCalledWith("session-one", "terminal-one", 1n, expect.any(String), 1n, "ok", expect.any(AbortSignal));
  terminal.modes.sendFocusMode = true;
  const beforeBlur = updateAppearance.mock.calls.length;
  await act(async () => outside.focus());
  expect(api.writeTerminal).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, watches[0]!.appearance.viewId, 2n, "\x1b[O", expect.any(AbortSignal));
  expect(updateAppearance).toHaveBeenCalledTimes(beforeBlur);
  await act(async () => terminal.input("\x1b[O"));
  expect(api.writeTerminal).toHaveBeenCalledTimes(2);
  terminal.modes.sendFocusMode = false;
  await act(async () => watches[0]!.update({ kind: "output", sequence: 3n, appearanceRevision: 100n, data: "" }));
  let confirmFocus!: () => void;
  updateAppearance.mockImplementationOnce(async (_session, _id, _generation, appearance, _claim, expected) => new Promise((resolve) => {
    confirmFocus = () => resolve({ accepted: true, acceptedViewRevision: appearance.viewRevision, appearanceRevision: expected + 1n, ownsDefaults: true });
  }));
  await act(async () => terminal.focus());
  expect(updateAppearance).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, expect.anything(), true, 100n, expect.any(AbortSignal));
  expect(terminal.options.disableStdin).toBe(false);
  await act(async () => terminal.input("x"));
  expect(api.writeTerminal).toHaveBeenCalledTimes(2);
  await act(async () => confirmFocus());
  expect(api.writeTerminal).toHaveBeenCalledTimes(3);
  expect(api.writeTerminal).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, watches[0]!.appearance.viewId, 3n, "x", expect.any(AbortSignal));
  await act(async () => watches[0]!.update({ kind: "output", sequence: 4n, appearanceRevision: 200n, data: "" }));
  updateAppearance.mockRejectedValueOnce(new Error("view claim unavailable"));
  await act(async () => terminal.input("a"));
  expect(api.writeTerminal).toHaveBeenCalledTimes(3);
  expect(terminal.options.disableStdin).toBe(true);
  expect(host.textContent).toContain("view claim unavailable");
  await act(async () => outside.focus());
  await act(async () => terminal.focus());
  expect(terminal.options.disableStdin).toBe(false);
  expect(host.textContent).not.toContain("view claim unavailable");
  await act(async () => terminal.input("b"));
  expect(api.writeTerminal).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, watches[0]!.appearance.viewId, 4n, "b", expect.any(AbortSignal));
  let rejectOld!: (reason: Error) => void;
  updateAppearance.mockImplementationOnce(async () => new Promise((_, reject) => { rejectOld = reject; }));
  color = "#abcdef";
  await act(async () => document.documentElement.setAttribute("data-theme", "light"));
  expect(terminal.options.disableStdin).toBe(true);
  const other = { ...api, watchTerminal: vi.fn(api.watchTerminal.getMockImplementation()!) };
  await render(other);
  expect(watches[0]!.signal.aborted).toBe(true);
  expect(watches[1]!.appearance.viewId).not.toBe(watches[0]!.appearance.viewId);
  await act(async () => rejectOld(new Error("old appearance failure")));
  expect(host.textContent).not.toContain("old appearance failure");
  expect(mocks.terminals[1]!.options.disableStdin).toBe(true);
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(watches[1]!.signal.aborted).toBe(true);
  await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  expect(watches).toHaveLength(3);
  expect(watches[2]!.appearance.viewId).not.toBe(watches[1]!.appearance.viewId);
  const ended = { ...initial, status: "exited" as const, exitConfirmed: true, exitCode: 0 };
  const beforeEnded = updateAppearance.mock.calls.length;
  await act(async () => watches[2]!.update({ kind: "reset", terminal: ended, sequence: 3n, appearanceRevision: 3n, activeColorOverrides: "", data: "finished" }));
  expect(updateAppearance.mock.calls).toHaveLength(beforeEnded);
  expect(host.textContent).toContain(t("terminal.restart"));
  await render(other, readOnlyCapabilities);
  expect([...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")))?.disabled).toBe(true);
  await render(other);
  expect([...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")))?.disabled).toBe(false);
  expect(host.textContent).not.toContain("Terminal view retired");
  expect(mocks.terminals[1]!.options.disableStdin).toBe(true);
  const readOnlyConnection = { ...api, watchTerminal: vi.fn(api.watchTerminal.getMockImplementation()!) };
  const appearanceCalls = updateAppearance.mock.calls.length;
  await render(readOnlyConnection, readOnlyCapabilities);
  await act(async () => watches.at(-1)!.update({ kind: "reset", terminal: initial, sequence: 4n, appearanceRevision: 3n, activeColorOverrides: "", data: "read-only checkpoint" }));
  expect(mocks.terminals.at(-1)!.write).toHaveBeenCalledWith("read-only checkpoint", expect.any(Function));
  expect(mocks.terminals.at(-1)!.options.disableStdin).toBe(true);
  expect(updateAppearance).toHaveBeenCalledTimes(appearanceCalls);
  expect(host.textContent).toContain(readOnlyCapabilities.reason);
  expect(host.textContent).not.toContain(t("terminal.reconnecting"));
  await render(readOnlyConnection);
  expect(mocks.terminals.at(-1)!.options.disableStdin).toBe(false);
  document.documentElement.removeAttribute("data-theme");
});

it("keeps the terminal writable when clipboard focus moves during a dispatched focus report", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(window, "getComputedStyle").mockReturnValue({
    getPropertyValue: () => "#123456", fontFamily: "monospace", fontSize: "14px"
  } as unknown as CSSStyleDeclaration);
  let publishFrame!: (frame: TerminalUpdateView) => void | Promise<void>;
  const watchTerminal = vi.fn<AppController["watchTerminal"]>(async (_session, _id, _generation, _appearance, update, _after, signal) => {
    publishFrame = update;
    if (signal === undefined || signal.aborted) return;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  let acknowledgeFocus!: () => void;
  const writeTerminal = vi.fn<AppController["writeTerminal"]>(async () => undefined);
  writeTerminal.mockImplementationOnce(async (_session, _id, _generation, _writer, _sequence, _data, signal) => {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      acknowledgeFocus = () => { signal?.removeEventListener("abort", abort); resolve(); };
    });
  });
  const controller = {
    state: { connectionState: "connected" }, watchTerminal, getTerminal: async () => initial, writeTerminal,
    resizeTerminal: async () => undefined,
    updateTerminalAppearance: vi.fn<AppController["updateTerminalAppearance"]>(async (_session, _id, _generation, appearance, claim, expected) => ({
      accepted: true, acceptedViewRevision: appearance.viewRevision, appearanceRevision: claim ? expected + 1n : 1n, ownsDefaults: true
    }))
  } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div"));
  const clipboard = document.body.appendChild(document.createElement("textarea"));
  root = createRoot(host);
  await act(async () => root!.render(<InteractiveTerminalPanel active controller={controller} sessionId={initial.sessionId}
    terminalId={initial.id} capabilities={capabilities} t={t} onState={vi.fn()} />));
  const terminal = mocks.terminals[0]!;
  await act(async () => clipboard.focus());
  await act(async () => publishFrame({ kind: "reset", terminal: initial, appearanceRevision: 1n, sequence: 1n, data: "Original terminal" }));
  expect(terminal.options.disableStdin).toBe(false);
  terminal.modes.sendFocusMode = true;
  await act(async () => terminal.focus());
  expect(document.activeElement).toBe(terminal.textarea);
  expect(writeTerminal.mock.calls[0]?.slice(4, 6)).toEqual([1n, "\x1b[I"]);
  await act(async () => clipboard.focus());
  expect(writeTerminal.mock.calls[0]?.[6]?.aborted).toBe(false);
  await act(async () => acknowledgeFocus());
  await act(async () => terminal.focus());
  await act(async () => terminal.input("x"));
  expect(writeTerminal.mock.calls.map((call) => call.slice(4, 6))).toEqual([
    [1n, "\x1b[I"], [2n, "\x1b[O"], [3n, "\x1b[I"], [4n, "x"]
  ]);
  expect(terminal.options.disableStdin).toBe(false);
  expect(host.textContent).not.toContain(t("terminal.inputUncertain"));
});

it("owns the emulator, ordered input and recovery while hidden, reattached or restarted without closing the process", async () => {
  const observe = vi.fn();
  vi.spyOn(window, "getComputedStyle").mockImplementation((element) => ({ getPropertyValue: (name: string) => (element as HTMLElement).style.getPropertyValue(name) || "#123456", fontFamily: "monospace", fontSize: "14px" }) as CSSStyleDeclaration);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("ResizeObserver", class { observe = observe; disconnect = vi.fn(); });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(720);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(420);
  const clipboard = { writeText: vi.fn(async () => undefined) };
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: clipboard });
  const watches: { update: (value: TerminalUpdateView) => void; fail: (reason: Error) => void; signal: AbortSignal; appearance: TerminalAppearanceView; after?: bigint }[] = [];
  let descriptor = initial;
  const restartedRequests = new Set<string>();
  let restartSpawns = 0;
  let loseNextRestartAcknowledgement = true;
  let finishFirst!: () => void;
  const writeTerminal = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; })).mockResolvedValue(undefined);
  const methods = {
    getTerminal: vi.fn(async () => descriptor),
    watchTerminal: vi.fn(async (_session: string, _id: string, _generation: bigint, appearance: TerminalAppearanceView, update: (value: TerminalUpdateView) => void, after: bigint | undefined, signal: AbortSignal) => {
      await new Promise<void>((resolve, reject) => {
        watches.push({ update, fail: reject, signal, appearance, ...(after === undefined ? {} : { after }) });
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }),
    updateTerminalAppearance: vi.fn(async (_session: string, _id: string, _generation: bigint, appearance: TerminalAppearanceView) => ({ accepted: true, acceptedViewRevision: appearance.viewRevision, appearanceRevision: 1n, ownsDefaults: true })),
    writeTerminal,
    resizeTerminal: vi.fn(async (_session: string, _id: string, _generation: bigint, _viewId: string, _columns: number, _rows: number, _signal?: AbortSignal) => undefined),
    closeTerminal: vi.fn(),
    restartTerminal: vi.fn(async (_session: string, _id: string, generation: bigint, requestId: string) => {
      if (restartedRequests.has(requestId)) return descriptor;
      if (generation !== descriptor.generation) throw new Error("terminal generation changed");
      restartedRequests.add(requestId);
      restartSpawns += 1;
      descriptor = { ...initial, generation: generation + 1n };
      if (loseNextRestartAcknowledgement) {
        loseNextRestartAcknowledgement = false;
        throw new Error("restart acknowledgement lost");
      }
      return descriptor;
    }),
    openHttpLink: vi.fn(async () => undefined)
  };
  const host = document.body.appendChild(document.createElement("div"));
  const mount = host.appendChild(document.createElement("div"));
  root = createRoot(host.appendChild(document.createElement("div")));
  const render = async (active = true, connected = true) => act(async () => {
    const panel = <InteractiveTerminalPanel controller={{ ...methods, state: { connectionState: connected ? "connected" : "reconnecting", activeProfile: { id: "profile", serverId: "server" } } } as unknown as AppController} sessionId="session-one" terminalId="terminal-one" active={active} capabilities={capabilities} viewDocument={mount.ownerDocument} t={t} onState={vi.fn()} />;
    root!.render(createPortal(panel, mount));
  });
  await render();
  const terminal = mocks.terminals[0];
  expect(watches[0]?.after).toBeUndefined();
  const outside = host.appendChild(document.createElement("button"));
  await act(async () => outside.focus());
  await act(async () => watches[0]!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "reset", terminal: initial, sequence: 8n, data: "\x1b[31mprior screen" }));
  expect(methods.updateTerminalAppearance).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, expect.anything(), false, 0n, expect.any(AbortSignal));
  expect(terminal.reset).toHaveBeenCalledTimes(1);
  expect(terminal.resize).toHaveBeenCalledWith(80, 24);
  expect(terminal.resize.mock.invocationCallOrder[0]).toBeLessThan(terminal.reset.mock.invocationCallOrder[0]);
  expect(terminal.reset.mock.invocationCallOrder[0]).toBeLessThan(terminal.write.mock.invocationCallOrder[0]);
  expect(terminal.write).toHaveBeenCalledWith("\x1b[31mprior screen", expect.any(Function));
  await act(async () => watches[0]!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "output", sequence: 9n, data: "live output" }));
  expect(terminal.write).toHaveBeenLastCalledWith("live output", expect.any(Function));
  await act(async () => terminal.focus());
  expect(methods.updateTerminalAppearance).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, expect.anything(), true, 1n, expect.any(AbortSignal));
  expect(writeTerminal).not.toHaveBeenCalled();
  await act(async () => terminal.input("a😀b"));
  expect(writeTerminal).not.toHaveBeenCalled();
  expect(host.textContent).toContain(t("terminal.inputTooLarge", { maximum: 5 }));
  await act(async () => terminal.input("a😀"));
  expect(writeTerminal.mock.calls.map((call) => [call[4], call[5]])).toEqual([[1n, "a😀"]]);
  await act(async () => terminal.input("b"));
  await act(async () => finishFirst());
  expect(writeTerminal.mock.calls.map((call) => [call[4], call[5]])).toEqual([[1n, "a😀"], [2n, "b"]]);
  expect(writeTerminal.mock.calls[0]?.[3]).toBe(writeTerminal.mock.calls[1]?.[3]);
  expect(writeTerminal.mock.calls[0]?.[3]).toBe(watches[0]!.appearance.viewId);
  terminal.selection = "selected output";
  const copy = new KeyboardEvent("keydown", { code: "KeyC", ctrlKey: true, cancelable: true });
  expect(terminal.key(copy)).toBe(false);
  expect(copy.defaultPrevented).toBe(true);
  expect(clipboard.writeText).toHaveBeenCalledWith("selected output");
  terminal.selection = "";
  expect(terminal.key(new KeyboardEvent("keydown", { code: "KeyC", ctrlKey: true }))).toBe(true);
  terminal.options.linkHandler.activate(new MouseEvent("click"), "https://example.org/osc-link");
  mocks.links[0]!(new MouseEvent("click"), "https://example.org/bare-link");
  expect(methods.openHttpLink).toHaveBeenCalledWith("https://example.org/osc-link", { forceExternal: true });
  expect(methods.openHttpLink).toHaveBeenCalledWith("https://example.org/bare-link", { forceExternal: true });
  await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  expect(methods.resizeTerminal).toHaveBeenCalledWith("session-one", "terminal-one", 1n, expect.any(String), 90, 30, expect.any(AbortSignal));
  expect(methods.resizeTerminal.mock.calls[0]?.[3]).toBe(watches[0]!.appearance.viewId);
  const resizeCount = methods.resizeTerminal.mock.calls.length;
  await act(async () => watches[0]!.update({
    appearanceRevision: 1n,
    activeColorOverrides: "",
    kind: "state",
    terminal: { ...initial, columns: 120, rows: 40 },
    sequence: 10n,
    data: ""
  }));
  await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  expect(methods.resizeTerminal).toHaveBeenCalledTimes(resizeCount + 1);
  expect(methods.resizeTerminal).toHaveBeenLastCalledWith("session-one", "terminal-one", 1n, watches[0]!.appearance.viewId, 90, 30, expect.any(AbortSignal));
  await render(false);
  await act(async () => terminal.input("hidden"));
  expect(writeTerminal).toHaveBeenCalledTimes(2);
  expect(terminal.dispose).not.toHaveBeenCalled();
  await render();
  expect(mocks.terminals).toHaveLength(1);
  expect(methods.watchTerminal).toHaveBeenCalledTimes(1);
  let finishOutput!: () => void;
  terminal.write.mockImplementationOnce((_data: string, parsed: () => void) => { finishOutput = parsed; });
  await act(async () => { void watches[0]!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "output", sequence: 10n, data: "pending parse" }); });
  await render(true, false);
  expect(watches[0]!.signal.aborted).toBe(true);
  await render();
  expect(methods.getTerminal).toHaveBeenCalledTimes(1);
  await act(async () => finishOutput());
  expect(watches[1]!.after).toBe(10n);
  const screen = host.querySelector<HTMLElement>(".interactive-terminal__screen")!;
  screen.style.setProperty("--surface", "#f4f4f4");
  screen.style.setProperty("--red", "#b33a32");
  terminal.options.theme = { background: "#112233", red: "#445566" };
  terminal.write.mockImplementationOnce((_data: string, parsed: () => void) => {
    expect(terminal.options.theme).toMatchObject({ background: "#f4f4f4", red: "#b33a32" });
    parsed();
  });
  await act(async () => watches[1]!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "reset", terminal: initial, sequence: 11n, data: "checkpoint after colors reset while offline" }));
  writeTerminal.mockRejectedValueOnce(new Error("input acknowledgement lost"));
  await act(async () => terminal.input("x"));
  expect(host.textContent).toContain(t("terminal.inputUncertain"));
  await act(async () => terminal.input("do not replay"));
  expect(writeTerminal).toHaveBeenCalledTimes(3);
  terminal.focus.mockClear();
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.reconnect")))!.click());
  expect(terminal.options.disableStdin).toBe(true);
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, kind: "state", terminal: initial, sequence: 12n, data: "" }));
  await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  expect(terminal.focus).toHaveBeenCalledTimes(1);
  await act(async () => terminal.input("z"));
  expect(writeTerminal.mock.calls.at(-1)?.[4]).toBe(1n);
  expect(writeTerminal.mock.calls.at(-1)?.[3]).not.toBe(writeTerminal.mock.calls[0]?.[3]);
  let rejectOldInput!: (reason: Error) => void;
  writeTerminal.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectOldInput = reject; }));
  await act(async () => terminal.input("old"));
  const oldWriter = writeTerminal.mock.calls.at(-1)?.[3];
  await act(async () => watches.at(-1)!.fail(new Error("stream disconnected")));
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.reconnect")))!.click());
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, kind: "state", terminal: initial, sequence: 13n, data: "" }));
  await act(async () => terminal.input("fresh"));
  const freshWriter = writeTerminal.mock.calls.at(-1)?.[3];
  expect(freshWriter).not.toBe(oldWriter);
  expect(writeTerminal.mock.calls.at(-1)?.slice(4, 6)).toEqual([1n, "fresh"]);
  await act(async () => rejectOldInput(new Error("old input acknowledgement lost")));
  expect(host.textContent).not.toContain(t("terminal.inputUncertain"));
  expect(terminal.options.disableStdin).toBe(false);
  await act(async () => terminal.input("next"));
  expect(writeTerminal.mock.calls.at(-1)?.slice(3, 6)).toEqual([freshWriter, 2n, "next"]);
  const sentBeforeUnknown = writeTerminal.mock.calls.length;
  descriptor = { ...initial, status: "failed", failureCode: "TERMINAL_UNKNOWN", exitConfirmed: false };
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: descriptor, sequence: 14n, data: "" }));
  expect(host.textContent).toContain(t("terminal.stateUnknown"));
  expect(host.textContent).toContain(t("terminal.transportUnconfirmed"));
  expect(host.textContent).not.toContain("TERMINAL_UNKNOWN");
  expect([...host.querySelectorAll("button")].some((button) => button.textContent?.includes(t("terminal.restart")))).toBe(false);
  expect(terminal.options.disableStdin).toBe(true);
  await act(async () => terminal.input("must not be sent"));
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.reconnect")))!.click());
  expect(methods.restartTerminal).not.toHaveBeenCalled();
  expect(writeTerminal).toHaveBeenCalledTimes(sentBeforeUnknown);
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: descriptor, sequence: 15n, data: "" }));
  expect(host.textContent).toContain(t("terminal.stateUnknown"));
  descriptor = { ...descriptor, failureCode: "unrecognized-runtime-code" };
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: descriptor, sequence: 16n, data: "" }));
  expect(host.textContent).toContain(t("terminal.failed"));
  expect(host.textContent).toContain(t("terminal.exitUnconfirmed"));
  expect(host.textContent).not.toContain("unrecognized-runtime-code");
  const exited = { ...initial, status: "exited" as const, exitConfirmed: true, exitCode: 7 };
  descriptor = exited;
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: exited, sequence: 12n, data: "" }));
  expect(host.textContent).toContain(t("terminal.exited", { code: 7 }));
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: { ...exited, exitSignal: 15 }, sequence: 13n, data: "" }));
  expect(host.textContent).toContain(t("terminal.signalled", { signal: 15 }));
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")))!.click());
  expect(host.textContent).toContain("restart acknowledgement lost");
  expect(host.textContent).toContain(t("terminal.signalled", { signal: 15 }));
  expect(terminal.options.disableStdin).toBe(true);
  await render();
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")))!.click());
  expect(methods.restartTerminal.mock.calls[1]?.[3]).toBe(methods.restartTerminal.mock.calls[0]?.[3]);
  expect(restartSpawns).toBe(1);
  expect(methods.restartTerminal).toHaveBeenCalledWith("session-one", "terminal-one", 1n, expect.any(String));
  expect(watches.at(-1)!.after).toBeUndefined();
  terminal.focus.mockClear();
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "reset", terminal: descriptor, sequence: 11n, data: "new shell" }));
  await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  expect(terminal.focus).toHaveBeenCalledTimes(1);
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "output", sequence: 12n, data: "later output" }));
  await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  expect(terminal.focus).toHaveBeenCalledTimes(1);
  descriptor = { ...descriptor, status: "exited", exitConfirmed: true, exitCode: 0 };
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: descriptor, sequence: 13n, data: "" }));
  loseNextRestartAcknowledgement = true;
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")))!.click());
  expect(methods.restartTerminal.mock.calls[2]?.[3]).not.toBe(methods.restartTerminal.mock.calls[0]?.[3]);
  expect(host.textContent).toContain("restart acknowledgement lost");
  const inputCountBeforeRefresh = writeTerminal.mock.calls.length;
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.reconnect")))!.click());
  expect(methods.restartTerminal).toHaveBeenCalledTimes(3);
  expect(restartSpawns).toBe(2);
  expect(watches.at(-1)!.after).toBeUndefined();
  await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "reset", terminal: descriptor, sequence: 14n, data: "already restarted shell" }));
  expect(host.textContent).toContain(t("terminal.running"));
  expect(host.textContent).not.toContain("restart acknowledgement lost");
  expect(terminal.options.disableStdin).toBe(false);
  expect(writeTerminal).toHaveBeenCalledTimes(inputCountBeforeRefresh);
  const restartImplementation = methods.restartTerminal.getMockImplementation()!;
  for (const outcome of ["rejected", "resolved"] as const) {
    descriptor = { ...descriptor, status: "exited", exitConfirmed: true, exitCode: 0 };
    await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "state", terminal: descriptor, sequence: 15n, data: "" }));
    let settleObservedRestart!: () => void;
    methods.restartTerminal.mockImplementationOnce(async (...parameters) => {
      const restarted = await restartImplementation(...parameters);
      return new Promise<TerminalView>((resolve, reject) => {
        settleObservedRestart = () => outcome === "rejected" ? reject(new Error("late restart failure")) : resolve(restarted);
      });
    });
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")))!.click());
    await render(true, false);
    await render();
    expect(watches.at(-1)!.after).toBeUndefined();
    await act(async () => watches.at(-1)!.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "reset", terminal: descriptor, sequence: 16n, data: "observed current shell" }));
    await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
    const currentWatchCount = watches.length;
    terminal.focus.mockClear();
    await act(async () => settleObservedRestart());
    await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
    expect(watches).toHaveLength(currentWatchCount);
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("late restart failure");
    expect(terminal.options.disableStdin).toBe(false);
    expect(writeTerminal).toHaveBeenCalledTimes(inputCountBeforeRefresh);
  }
  const frame = document.body.appendChild(document.createElement("iframe"));
  const detachedDocument = frame.contentDocument!;
  const detachedWindow = frame.contentWindow!;
  vi.spyOn(detachedWindow, "getComputedStyle").mockReturnValue({ getPropertyValue: () => "#654321" } as unknown as CSSStyleDeclaration);
  const detachedObserve = vi.fn();
  Object.defineProperty(detachedWindow, "ResizeObserver", { value: class { observe = detachedObserve; disconnect = vi.fn(); } });
  Object.defineProperty(detachedWindow, "requestAnimationFrame", { value: window.requestAnimationFrame.bind(window) });
  Object.defineProperty(detachedWindow, "cancelAnimationFrame", { value: window.cancelAnimationFrame.bind(window) });
  const detachedClipboard = { writeText: vi.fn(async () => undefined) };
  Object.defineProperty(detachedWindow.navigator, "clipboard", { value: detachedClipboard });
  const formerWatch = watches.at(-1)!;
  detachedDocument.body.append(mount);
  await render();
  expect(terminal.dispose).toHaveBeenCalledTimes(1);
  expect(formerWatch.signal.aborted).toBe(true);
  const detachedWatch = watches.at(-1)!;
  expect(detachedWatch.after).toBeUndefined();
  expect(detachedObserve.mock.calls[0]?.[0].ownerDocument).toBe(detachedDocument);
  expect(detachedDocument.querySelector("textarea")).not.toBeNull();
  const detachedTerminal = mocks.terminals.at(-1)!;
  await act(async () => detachedWatch.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "reset", terminal: descriptor, sequence: 17n, data: "screen during handoff" }));
  await act(async () => detachedWatch.update({ appearanceRevision: 1n, activeColorOverrides: "", kind: "output", sequence: 18n, data: "live child output" }));
  expect(detachedTerminal.write.mock.calls).toEqual([
    ["screen during handoff", expect.any(Function)], ["live child output", expect.any(Function)]
  ]);
  detachedTerminal.selection = "detached selection";
  detachedTerminal.key(new KeyboardEvent("keydown", { code: "KeyC", ctrlKey: true }));
  expect(detachedClipboard.writeText).toHaveBeenCalledWith("detached selection");
  await act(async () => detachedWatch.update({ appearanceRevision: 1n, kind: "state", terminal: { ...descriptor, status: "exited", exitCode: 7 }, sequence: 19n, data: "" }));
  expect(detachedDocument.body.textContent).toContain(t("terminal.exited", { code: 7 }));
  host.append(mount);
  await render();
  expect(detachedWatch.signal.aborted).toBe(true);
  expect(detachedTerminal.dispose).toHaveBeenCalledOnce();
  expect(watches.at(-1)!.after).toBeUndefined();
  expect(methods.closeTerminal).not.toHaveBeenCalled();
  await act(async () => root!.unmount());
  root = undefined;
  expect(watches.at(-1)!.signal.aborted).toBe(true);
  expect(methods.closeTerminal).not.toHaveBeenCalled();
});

it("maps ResourceExhausted restart failures to the actionable capacity recovery message", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(window, "getComputedStyle").mockReturnValue({
    getPropertyValue: () => "#123456", fontFamily: "monospace", fontSize: "14px"
  } as unknown as CSSStyleDeclaration);
  const exited: TerminalView = { ...initial, status: "exited", exitConfirmed: true, exitCode: 0 };
  let publishFrame!: (frame: TerminalUpdateView) => void | Promise<void>;
  const watchTerminal = vi.fn<AppController["watchTerminal"]>(async (_session, _id, _generation, _appearance, update, _after, signal) => {
    publishFrame = update;
    if (signal === undefined || signal.aborted) return;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const restartTerminal = vi.fn<AppController["restartTerminal"]>(async () => {
    throw new ConnectError("TERMINAL_LIMIT", Code.ResourceExhausted);
  });
  const controller = {
    state: { connectionState: "connected" },
    watchTerminal,
    getTerminal: async () => exited,
    writeTerminal: async () => undefined,
    resizeTerminal: async () => undefined,
    restartTerminal,
    updateTerminalAppearance: vi.fn(async (_s, _i, _g, appearance) => ({
      accepted: true, acceptedViewRevision: appearance.viewRevision, appearanceRevision: 1n, ownsDefaults: true
    }))
  } as unknown as AppController;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<InteractiveTerminalPanel active controller={controller} sessionId={exited.sessionId}
    terminalId={exited.id} capabilities={capabilities} t={t} onState={vi.fn()} />));
  await act(async () => publishFrame({ kind: "reset", terminal: exited, appearanceRevision: 1n, sequence: 1n, data: "done" }));
  const restartButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(t("terminal.restart")));
  expect(restartButton).toBeDefined();
  await act(async () => { restartButton!.click(); });
  expect(restartTerminal).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain(t("terminal.capacityReached"));
});
