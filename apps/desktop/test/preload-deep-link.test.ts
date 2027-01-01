import { runInNewContext } from "node:vm";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { installNativeTrackpad } from "../src/native-trackpad.js";
import { describe, expect, it, vi } from "vitest";
import {
  DESKTOP_CHANNELS,
  isDesktopSessionDragPreviewRequest,
  isDesktopSessionWindowContext,
  isDesktopSessionWindowOpenRequest,
  type DesktopSessionWindowContext
} from "../src/channels.js";
import { buildTaskShareInvitation, LocalAgentAccessDecision, type DesktopRemoteDesktopApi } from "@joko/contracts";
import { compiledPreloadSource } from "./support/preload-source.js";
import { parseDesktopCodeHostLoginScope } from "../src/desktop-code-host-login.js";
import { parseGroups } from "../src/native-task-status-contract.js";
import { parseDesktopNativeTaskStatusSnapshot, parseDesktopNativeTaskStatusVisibleSessionIds } from "../src/native-task-status.js";

it("keeps the form subscription inside the captured secondary application document", async () => {
  const document = "session-form-document", nonce = "00000000-0000-4000-8000-000000000033";
  const loaded = loadPreload("", undefined, undefined, undefined, undefined, undefined, undefined, document);
  expect(loaded.exposed["localAgents"]).toBeUndefined();
  const forms = loaded.exposed["extensionForms"] as { watch(server: string, nonce: string, listen: (bytes: Uint8Array) => void): Promise<void> };
  const listen = vi.fn();
  const watch = forms.watch("local-server", nonce, listen);
  const deliver = loaded.listeners.get("joko:extension-forms:event")!;
  const bytes = new Uint8Array([5]);
  deliver({}, "a-different-document", nonce, bytes);
  deliver({}, document, "expired-subscription", bytes);
  deliver({}, document, nonce, bytes);
  expect(listen).toHaveBeenCalledExactlyOnceWith(bytes);
  expect(loaded.invoke).toHaveBeenCalledWith("joko:extension-forms:watch", document, "local-server", nonce);
  await watch;
  expect(loaded.listeners.has("joko:extension-forms:event")).toBe(false);
  expect(loadPreload("").exposed["extensionForms"]).toBeUndefined();
});

it("exposes only the selected Linkspan backends and retains the original document for IPC", async () => {
  const occurrence = "00000000-0000-4000-8000-000000000023";
  const loaded = loadPreload("main-document", undefined, undefined, undefined, undefined, undefined,
    { occurrence, backends: ["iroh", "unknown", "iroh"] });
  const api = loaded.exposed["linkspan"] as { backends: readonly string[]; request(kind: string, message: unknown): Promise<unknown> };
  expect(api.backends).toEqual(["iroh"]);
  const request = { method: "identity", streamId: "0".repeat(32) };
  await api.request("iroh", request);
  expect(loaded.invoke).toHaveBeenCalledWith("joko:linkspan:request", occurrence, "iroh", request);
});

describe("native task-status contract across the actual preload and Main parser", () => {
  const session = { sessionId: "task-one", title: "Task", detail: "", phase: "running", activityLines: [], updatedAt: 1 };
  const snapshot = (sessions: readonly unknown[]) => ({ ownerId: "owner", revision: "1", locale: "en", sessions });

  it("sends a bounded task and partner to the current document projection only", async () => {
    const main = loadPreload("main-document"), secondary = loadPreload("");
    type Status = { focusTask(session: string, partner?: string, token?: string): Promise<boolean> };
    const focus = (main.exposed["nativeTaskStatus"] as Status).focusTask;
    main.invoke.mockResolvedValue(true);
    await expect(focus("session", "partner", "token")).resolves.toBe(true);
    expect(main.invoke).toHaveBeenCalledExactlyOnceWith(DESKTOP_CHANNELS.nativeTaskStatusFocusTask, "main-document",
      NATIVE_TASK_PROJECTION_REVISION, "session", "partner", "token");
    await expect((secondary.exposed["nativeTaskStatus"] as Status).focusTask("session")).rejects.toThrow();
    expect(secondary.invoke).not.toHaveBeenCalled();
    await expect(focus("", "partner")).rejects.toThrow();
    await expect(focus("session", "x".repeat(257))).rejects.toThrow();
    await expect(focus("session", "partner", "x".repeat(2049))).rejects.toThrow();
    expect(main.invoke).toHaveBeenCalledTimes(1);
    main.invoke.mockResolvedValue(1);
    await expect(focus("session")).rejects.toThrow();
  });

  it("binds group focus to the current projection and sends a payload-free wake to the secondary document", async () => {
    const f = loadPreload("main-document");
    const api = f.exposed["nativeTaskStatus"] as { focusGroup(value: unknown): Promise<boolean> };
    const owner = { kind: "group", profileId: "me", serverId: "node", conversationId: "network:host:room" };
    const target = { ...owner, messageLink: "joko://partner-group/network%3Ahost%3Aroom?server=node&message=msg&sequence=3&thread=root" };
    f.invoke.mockResolvedValue(false);
    await expect(api.focusGroup(target)).resolves.toBe(false);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(DESKTOP_CHANNELS.nativeTaskStatusFocusGroup, "main-document",
      NATIVE_TASK_PROJECTION_REVISION, target);
    for (const invalid of [owner, { ...target, kind: "private" }, { ...target, extra: true }]) await expect(api.focusGroup(invalid)).rejects.toThrow();
    expect(f.invoke).toHaveBeenCalledTimes(1);
    f.invoke.mockResolvedValue("false");
    await expect(api.focusGroup(target)).rejects.toThrow();
    const child = loadPreload(""), listener = vi.fn();
    const windows = child.exposed["sessionWindows"] as { onPartnerMessage(wake: () => void): () => void };
    const stop = windows.onPartnerMessage(listener);
    child.listeners.get(DESKTOP_CHANNELS.partnerWindowMessage)!({}, target);
    expect(listener).toHaveBeenCalledExactlyOnceWith();
    stop();
    expect(child.listeners.has(DESKTOP_CHANNELS.partnerWindowMessage)).toBe(false);
  });

  it("binds group activity to this main document and rejects all task operations and foreign images", async () => {
    const f = loadPreload("main-document");
    const api = f.exposed["nativeTaskStatus"] as { publishGroups(value: unknown): Promise<boolean>; publish(value: unknown): Promise<void> };
    const group = { id: "chat-group:" + "1".repeat(64), token: "2".repeat(64), title: "Chat", detail: "Thread", updatedAt: 1,
      mentioned: true, reveal: false, members: [{ name: "Alice", artwork: "data:image/jpeg;base64,/9j/" }] };
    f.invoke.mockResolvedValue(true);
    await expect(api.publishGroups([group])).resolves.toBe(true);
    expect(f.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.nativeTaskStatusPublishGroups, "main-document",
      NATIVE_TASK_PROJECTION_REVISION, parseGroups([group]));
    for (const invalid of [[group, group], [{ ...group, id: "task" }], [{ ...group, permission: {} }],
      [{ ...group, members: Array(6).fill({ name: "six" }) }], [{ ...group, members: [{ name: "A", artwork: "https://example.com/a.jpg" }] }]]) {
      await expect(api.publishGroups(invalid)).rejects.toThrow();
      expect(() => parseGroups(invalid)).toThrow();
    }
    await expect(api.publish(snapshot([{ ...session, sessionId: group.id }]))).rejects.toThrow();
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("publishes remote tasks, private handoffs and the full 500-task mirror through both boundaries", async () => {
    const f = loadPreload("main-document");
    const api = f.exposed["nativeTaskStatus"] as { publish(value: unknown): Promise<void> };
    f.invoke.mockImplementation(async (channel: string, ...parameters: unknown[]) => {
      const [document, projection, value] = parameters;
      expect(channel).toBe(DESKTOP_CHANNELS.nativeTaskStatusPublish);
      expect([document, projection]).toEqual(["main-document", NATIVE_TASK_PROJECTION_REVISION]);
      expect(parseDesktopNativeTaskStatusSnapshot(value)).toEqual(value);
    });
    for (const sessions of [
      [{ ...session, remote: { sourceId: "node", runId: "run", silent: false, completionNotification: "none",
        observedCompletionOnly: true, companion: { name: "Companion", glyph: "J", tint: "#123abc", artwork: "data:image/png;base64,AA==" } } }],
      [{ ...session, phase: "interaction", inputHandoff: true }],
      Array.from({ length: 65 }, (_, index) => ({ ...session, sessionId: `task-${index}` })),
      Array.from({ length: 500 }, (_, index) => ({ ...session, sessionId: `task-${index}` }))
    ]) {
      const value = snapshot(sessions);
      await expect(api.publish(value)).resolves.toBeUndefined();
      expect(f.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.nativeTaskStatusPublish, "main-document",
        NATIVE_TASK_PROJECTION_REVISION, parseDesktopNativeTaskStatusSnapshot(value));
    }
  });

  it("rejects the same invalid snapshots before IPC and again at the Main boundary", async () => {
    const f = loadPreload("main-document");
    const api = f.exposed["nativeTaskStatus"] as { publish(value: unknown): Promise<void> };
    const remote = { sourceId: "node", runId: "run", silent: false, completionNotification: "none" };
    const permission = { interactionId: "interaction", generation: "1", allow: true, allowForSession: false, deny: true };
    for (const value of [
      snapshot(Array.from({ length: 501 }, (_, index) => ({ ...session, sessionId: `task-${index}` }))),
      snapshot([session, session]), snapshot([{ ...session, unexpected: true }]),
      snapshot([{ ...session, title: "invalid\u0000title" }]),
      snapshot([{ ...session, inputHandoff: true }]),
      snapshot([{ ...session, phase: "interaction", inputHandoff: true, permission }]),
      snapshot([{ ...session, phase: "interaction", inputHandoff: true, interactionKind: "input" }]),
      snapshot([{ ...session, phase: "interaction", remote, permission }]),
      snapshot([{ ...session, remote: { ...remote, completionNotification: "invalid" } }]),
      snapshot([{ ...session, remote: { ...remote, companion: { name: "x", glyph: "J", tint: "red" } } }])
    ]) {
      expect(() => parseDesktopNativeTaskStatusSnapshot(value)).toThrow();
      await expect(api.publish(value)).rejects.toThrow();
    }
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("forwards a complete pinned Task route through the actual preload within the Main visibility budget", async () => {
    const f = loadPreload("task-document");
    const api = f.exposed["nativeTaskStatus"] as { setVisibleSessions(value: unknown): Promise<void> };
    const profile = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003", "http://127.0.0.1:4318", `ed25519:${"a".repeat(64)}`, "https", ""];
    const key = JSON.stringify([profile[0], profile[1], "1", "1", "00000000-0000-4000-8000-000000000004", JSON.stringify(profile), 2]);
    expect(key.length).toBeGreaterThan(256);
    expect(key.length).toBeLessThanOrEqual(1024);
    f.invoke.mockImplementation(async (channel: string, document: unknown, projection: unknown, value: unknown) => {
      expect(channel).toBe(DESKTOP_CHANNELS.nativeTaskStatusSetVisibleSessions);
      expect([document, projection]).toEqual(["task-document", NATIVE_TASK_PROJECTION_REVISION + 1]);
      expect(parseDesktopNativeTaskStatusVisibleSessionIds(value)).toEqual(value);
    });
    f.listeners.get(DESKTOP_CHANNELS.nativeTaskStatusProjectionRequested)!({}, NATIVE_TASK_PROJECTION_REVISION + 1, true);
    for (const value of [[key], ["x".repeat(1024)], Array.from({ length: 8 }, (_, index) => `visible-task-${index}`), []]) {
      await expect(api.setVisibleSessions(value)).resolves.toBeUndefined();
      expect(f.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.nativeTaskStatusSetVisibleSessions, "task-document",
        NATIVE_TASK_PROJECTION_REVISION + 1, value);
    }
    f.invoke.mockClear();
    for (const value of [key, [key, key], ["x".repeat(1025)], ["invalid\u0000identity"], [` ${key}`], [undefined],
      Array.from({ length: 9 }, (_, index) => `visible-task-${index}`)]) {
      expect(() => parseDesktopNativeTaskStatusVisibleSessionIds(value)).toThrow();
      await expect(api.setVisibleSessions(value)).rejects.toThrow();
    }
    expect(f.invoke).not.toHaveBeenCalled();
  });
});

it("binds GitHub sign-in IPC to the captured main document and original task generation", async () => {
  const f = loadPreload("main-document");
  const api = f.exposed["codeHostLogin"] as {
    status(scope: unknown): Promise<unknown>; start(scope: unknown): Promise<unknown>; cancel(scope: unknown): Promise<void>;
  };
  const scope = { profileId: "profile", serverId: "server", scopeId: "occurrence", sessionId: "task", targetId: "target",
    generation: 9007199254740993n, referenceKey: "github.com/acme/widgets#42" };
  f.invoke.mockImplementation(async (_channel: string, document: unknown, value: unknown) => {
    expect(document).toBe("main-document");
    expect(parseDesktopCodeHostLoginScope(value)).toEqual(scope);
  });
  await api.status(scope);
  await api.start(scope);
  await api.cancel(scope);
  expect(f.invoke.mock.calls.map(([channel]) => channel)).toEqual([
    DESKTOP_CHANNELS.codeHostLoginStatus, DESKTOP_CHANNELS.codeHostLoginStart, DESKTOP_CHANNELS.codeHostLoginCancel
  ]);
  expect(loadPreload("").exposed["codeHostLogin"]).toBeUndefined();
});

it("sends the complete plugin window owner through the real preload and rejects unscoped or extra fields", async () => {
  const f = loadPreload("main-document");
  const api = f.exposed["extensionWindows"] as { open(owner: unknown): Promise<unknown> };
  const owner = { extensionId: `extension_${"a".repeat(32)}`, profileId: "connection-a", serverId: "node-a" };
  f.invoke.mockResolvedValue({ focusedExisting: false });
  await expect(api.open(owner)).resolves.toEqual({ focusedExisting: false });
  expect(f.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.extensionWindowOpen, owner);
  const count = f.invoke.mock.calls.length;
  for (const invalid of [owner.extensionId, { ...owner, serverId: "" }, { ...owner, profileId: "wrong\nprofile" }, { ...owner, secret: "extra" }]) {
    await expect(api.open(invalid)).rejects.toThrow("owner is invalid");
  }
  expect(f.invoke).toHaveBeenCalledTimes(count);
});

describe("private task invitation preload handoff", () => {
  it("delivers once to its captured Document, acknowledges acceptance and retires the listener", async () => {
    const f = loadPreload("main-document");
    const value = buildTaskShareInvitation({ hostOrigin: "https://host.example", hostServerId: "host",
      endpointPublicKey: `ed25519:${"a".repeat(64)}`, shareId: "share", shareGeneration: 1n, inviteSecret: "a".repeat(43) });
    const envelope = { documentOccurrence: "main-document", deliveryOccurrence: 1, invitation: value };
    f.invoke.mockResolvedValueOnce(envelope);
    const api = f.exposed["taskSharingInvitations"] as { subscribe(listener: (invitation: string) => void): () => void };
    const listener = vi.fn(), stop = api.subscribe(listener);
    await Promise.resolve(); await Promise.resolve();
    expect(listener).toHaveBeenCalledExactlyOnceWith(value);
    const deliver = f.listeners.get(DESKTOP_CHANNELS.taskSharingInvitationDeliver)!;
    deliver({}, envelope);
    deliver({}, { ...envelope, documentOccurrence: "retired-document", deliveryOccurrence: 2 });
    deliver({}, { ...envelope, extra: true, deliveryOccurrence: 3 });
    expect(listener).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.taskSharingInvitationAcknowledge,
      { documentOccurrence: "main-document", deliveryOccurrence: 1 });
    stop(); deliver({}, { ...envelope, deliveryOccurrence: 4 });
    expect(listener).toHaveBeenCalledOnce();
    expect(f.listeners.has(DESKTOP_CHANNELS.taskSharingInvitationDeliver)).toBe(false);
  });
});

interface DeepLinkApi {
  takePending(): Promise<unknown>;
  acknowledge(value: unknown): Promise<boolean>;
  onNavigate(listener: (delivery: unknown) => void): () => void;
}

interface KeepAwakeApi {
  onKeepAwakeChanged(listener: (settings: { readonly enabled: boolean }) => void): () => void;
}

interface NativeGamepadApi {
  getSnapshot(): Promise<unknown>;
  setClientState(value: unknown): Promise<unknown>;
  probe(): Promise<unknown>;
}

interface OpenWithApi {
  listOpenWithApps(request: { readonly listOccurrence: string; readonly name: string }): Promise<unknown>;
  retireOpenWithApps(listOccurrence: string): Promise<void>;
  openFileWithApp(request: {
    readonly requestId: string;
    readonly listOccurrence: string;
    readonly appId: string;
    readonly file: { readonly name: string; readonly mediaType: string; readonly bytes: Uint8Array };
  }): Promise<unknown>;
  cancelFileOpen(requestId: string): Promise<void>;
}

interface TaskWindowApi {
  open(owner: unknown): Promise<{ readonly opened: true }>;
  openPartner(owner: unknown): Promise<{ readonly opened: true }>;
  getOwner(): Promise<DesktopSessionWindowContext>;
  beginDragPreview(request: unknown): Promise<boolean>;
  openIfDroppedOutside(gestureId: string): Promise<{ readonly opened: boolean }>;
}

const MAIN_DOCUMENT_CLAIM = "00000000-0000-4000-8000-000000000001";

function delivery(documentOccurrence: string, deliveryOccurrence = 1): unknown {
  return Object.freeze({
    documentOccurrence,
    deliveryOccurrence,
    navigation: Object.freeze({ kind: "settings", section: "providers" })
  });
}

const NATIVE_TASK_PROJECTION_REVISION = 7;

it("relays a question as an unsent image only to its original application document", () => {
  const page = loadPreload("main-document"), listener = vi.fn();
  const release = (page.exposed["regionCapture"] as { onAttachment(fn: typeof listener): () => void }).onAttachment(listener);
  const channel = "joko:region-capture:attachment";
  const send = page.listeners.get(channel)!;
  const image = { id: "capture", action: "ask", bytes: new Uint8Array(33), owner: "owner", name: "shot.png", language: "" };
  const payload = { ...image, documentOccurrence: "main-document" };
  send({}, { ...payload, documentOccurrence: "other" });
  send({}, { ...payload, language: "pt-BR" });
  send({}, { ...payload, action: "send" });
  expect(listener).not.toHaveBeenCalled();
  send({}, payload);
  expect(listener).toHaveBeenCalledExactlyOnceWith(image);
  release();
  expect(page.listeners.has(channel)).toBe(false);
});

it("carries the original draft key through the primary document for Attach only", async () => {
  const page = loadPreload("main-document"), listener = vi.fn();
  const api = page.exposed["regionCapture"] as { startForDraft(owner: string, key: string): Promise<boolean>; onAttachment(fn: typeof listener): void };
  page.invoke.mockResolvedValueOnce(true);
  expect(await api.startForDraft("active", "target")).toBe(true);
  expect(page.invoke).toHaveBeenCalledWith("joko:region-capture:compose", "main-document", "active", "target");
  api.onAttachment(listener);
  const send = page.listeners.get("joko:region-capture:attachment")!;
  const image = { id: "capture", action: "attach", bytes: new Uint8Array(33), owner: "active", name: "shot.png", language: "", draftKey: "target" };
  const payload = { ...image, documentOccurrence: "main-document" };
  for (const draftKey of [null, 1, "", undefined, "a".repeat(257)]) send({}, { ...payload, draftKey });
  for (const action of ["ask", "explain", "extract"]) send({}, { ...payload, action });
  send({}, { ...payload, action: "translate", language: "en" });
  send({}, { ...payload, documentOccurrence: "other" });
  expect(listener).not.toHaveBeenCalled();
  send({}, payload);
  expect(listener).toHaveBeenCalledExactlyOnceWith(image);
});

it("exposes X11 capture only to the primary document with the native session capability", async () => {
  const linux = (owner: string, ...args: string[]) => loadPreload(owner, undefined, "en", "linux", undefined, undefined, undefined, null, args);
  expect(linux("primary").exposed["regionCapture"]).toBeUndefined();
  expect(linux("primary", "--joko-linux-away-guard").exposed["regionCapture"]).toBeUndefined();
  expect(linux("", "--joko-x11-region-capture").exposed["regionCapture"]).toBeUndefined();
  const attached = linux("primary", "--joko-x11-region-capture");
  expect(attached.exposed["regionCapture"]).not.toHaveProperty("startForDraft");
  await (attached.exposed["regionCapture"] as { start(): Promise<void> }).start();
  expect(attached.invoke).toHaveBeenCalledWith("joko:region-capture:start", "primary");
});

it("keeps the native project picker result literal on POSIX while rejecting padded Windows and control paths", async () => {
  const owner = { profileId: "current", serverId: "server", deviceId: "desktop", origin: "http://127.0.0.1" };
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const { exposed, invoke } = loadPreload("primary", undefined, undefined, platform);
    const projects = exposed["projects"] as { pickDirectory(input: typeof owner): Promise<unknown> };
    const selected = { cancelled: false, path: platform === "win32" ? "C:\\Repo " : "/projects/\\Repo " };
    invoke.mockResolvedValueOnce(selected);
    if (platform === "win32") await expect(projects.pickDirectory(owner)).rejects.toThrow("selection is invalid");
    else await expect(projects.pickDirectory(owner)).resolves.toEqual(selected);
    invoke.mockResolvedValueOnce({ cancelled: false, path: "/project\n" });
    await expect(projects.pickDirectory(owner)).rejects.toThrow("selection is invalid");
  }
});

function loadPreload(
  documentOccurrence: string,
  crypto: {
    readonly randomUUID?: () => string;
    readonly getRandomValues?: (bytes: Uint8Array) => Uint8Array;
  } = { randomUUID: () => MAIN_DOCUMENT_CLAIM },
  preferredSystemLocale: unknown = "zh-CN",
  platform: NodeJS.Platform = "win32",
  nativeGamepadOccurrence: unknown = "native-gamepad-document",
  openWithOccurrence: unknown = "00000000-0000-4000-8000-000000000010",
  linkspanCapture: unknown = false,
  formDocument: unknown = null,
  argv: readonly string[] = []
): {
  readonly exposed: Readonly<Record<string, unknown>>;
  readonly deepLinks: DeepLinkApi;
  readonly power: KeepAwakeApi;
  readonly nativeGamepad: NativeGamepadApi;
  readonly openWith: OpenWithApi;
  readonly invoke: ReturnType<typeof vi.fn>;
  readonly synchronousChannels: readonly string[];
  readonly listeners: Map<string, (...parameters: unknown[]) => void>;
  setPending(value: unknown): void;
} {
  const output = compiledPreloadSource();
  const listeners = new Map<string, (...parameters: unknown[]) => void>();
  let pending: unknown;
  const invoke = vi.fn(async (channel: string, ..._parameters: unknown[]): Promise<unknown> => {
    if (channel === "joko:deep-link:take-pending") return pending;
    if (channel === "joko:deep-link:acknowledge") return true;
    if (channel.startsWith("joko:native-gamepad:")) {
      return { version: 1, revision: 0, status: "idle", devices: [] };
    }
    if (channel === DESKTOP_CHANNELS.listOpenWithApps) {
      return { status: "listed", listOccurrence: "00000000-0000-4000-8000-000000000011", apps: [] };
    }
    if (channel === DESKTOP_CHANNELS.openFileWithApp) return { status: "opened" };
    return undefined;
  });
  let exposed: unknown;
  const synchronousChannels: string[] = [];
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_name: string, value: unknown): void => { exposed = value; }
    },
    ipcRenderer: {
      sendSync: (channel: string, ...parameters: unknown[]): unknown => {
        synchronousChannels.push(channel);
        if (channel === "joko:extension-forms:document") {
          expect(parameters).toEqual([MAIN_DOCUMENT_CLAIM]);
          return formDocument;
        }
        if (channel === "joko:linkspan:document") return linkspanCapture;
        if (channel === "joko:main-document:occurrence:get") {
          expect(parameters).toEqual([MAIN_DOCUMENT_CLAIM]);
        }
        if (channel === "joko:main-document:occurrence:get") return documentOccurrence;
        if (channel === "joko:native-gamepad:document:capture") {
          expect(parameters).toEqual([MAIN_DOCUMENT_CLAIM]);
          return nativeGamepadOccurrence;
        }
        if (channel === DESKTOP_CHANNELS.openWithCaptureDocument) {
          expect(parameters).toEqual([MAIN_DOCUMENT_CLAIM]);
          return openWithOccurrence;
        }
        if (channel === "joko:locale:preferred-system:get") return preferredSystemLocale;
        if (channel === DESKTOP_CHANNELS.nativeTaskStatusGetAvailability) return NATIVE_TASK_PROJECTION_REVISION;
        return false;
      },
      invoke,
      send: vi.fn(),
      on: (channel: string, listener: (...parameters: unknown[]) => void): void => { listeners.set(channel, listener); },
      removeListener: (channel: string, listener: (...parameters: unknown[]) => void): void => {
        if (listeners.get(channel) === listener) listeners.delete(channel);
      }
    }
  };
  const commonJsModule = { exports: {} };
  runInNewContext(output, {
    module: commonJsModule,
    exports: commonJsModule.exports,
    require: (specifier: string): unknown => {
      if (specifier !== "electron") throw new Error(`Unexpected preload dependency: ${specifier}`);
      return electron;
    },
    process: { platform, argv },
    crypto,
    console,
    Object,
    Promise,
    Set,
    Map,
    WeakMap,
    BigInt,
    Number,
    String,
    Boolean,
    TypeError,
    RangeError,
    RegExp,
    URL,
    URLSearchParams,
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    structuredClone
  });
  const desktop = exposed as Readonly<Record<string, unknown>> & {
    readonly deepLinks: DeepLinkApi;
    readonly power: KeepAwakeApi;
    readonly nativeGamepad: NativeGamepadApi;
  } & OpenWithApi;
  return {
    exposed: desktop,
    deepLinks: desktop.deepLinks,
    power: desktop.power,
    nativeGamepad: desktop.nativeGamepad,
    openWith: desktop,
    invoke,
    synchronousChannels,
    listeners,
    setPending: (value: unknown): void => { pending = value; }
  };
}

it("offers bounded right Inspector layout requests only to the current main document", async () => {
  const loaded = loadPreload("document-current");
  expect(loaded.exposed["capabilities"]).toContain("layout.inspectorWidth");
  const layout = loaded.exposed["layout"] as { setInspectorWidth(width: number, scope?: string): Promise<void> };
  await expect(layout.setInspectorWidth(2_049)).rejects.toThrow("Invalid right Inspector width.");
  await expect(layout.setInspectorWidth(350, "other")).rejects.toThrow("Invalid right Inspector scope.");
  await expect(layout.setInspectorWidth(NaN)).rejects.toThrow("Invalid right Inspector width.");
  expect(loaded.invoke).not.toHaveBeenCalled();
  await layout.setInspectorWidth(420);
  await layout.setInspectorWidth(370, "partner");
  await layout.setInspectorWidth(320, "group");
  await layout.setInspectorWidth(0);
  expect(loaded.invoke.mock.calls).toEqual([
    [DESKTOP_CHANNELS.layoutInspectorWidth, "document-current", 420],
    [DESKTOP_CHANNELS.layoutInspectorWidth, "document-current", 370, "partner"],
    [DESKTOP_CHANNELS.layoutInspectorWidth, "document-current", 320, "group"],
    [DESKTOP_CHANNELS.layoutInspectorWidth, "document-current", 0]
  ]);
  const auxiliary = loadPreload("");
  expect(auxiliary.exposed["capabilities"]).not.toContain("layout.inspectorWidth");
  expect(auxiliary.exposed["layout"]).not.toHaveProperty("setInspectorWidth");
});

it.each(["win32", "linux"] as const)("limits %s session history events to the captured main document", platform => {
  const loaded = loadPreload("document-current", undefined, undefined, platform);
  expect(loaded.exposed["capabilities"]).toContain("navigation.sessionHistory");
  const history = loaded.exposed["sessionHistory"] as { onNavigate(listener: (direction: -1 | 1) => void): () => void };
  const visit = vi.fn();
  const unsubscribe = history.onNavigate(visit);
  const receive = loaded.listeners.get(DESKTOP_CHANNELS.sessionHistoryNavigate)!;
  receive({}, "document-retired", -1);
  receive({}, "document-current", 0);
  receive({}, "document-current", "1");
  receive({}, "document-current", -1);
  receive({}, "document-current", 1);
  expect(visit.mock.calls).toEqual([[-1], [1]]);
  unsubscribe();
  expect(loaded.listeners.has(DESKTOP_CHANNELS.sessionHistoryNavigate)).toBe(false);
  expect(loaded.invoke).not.toHaveBeenCalled();
});

it("does not grant side-button session history to auxiliary windows or macOS", () => {
  for (const { exposed } of [loadPreload(""), loadPreload("document-current", undefined, undefined, "darwin")]) {
    expect(exposed["capabilities"]).not.toContain("navigation.sessionHistory");
    expect(exposed["sessionHistory"]).toBeUndefined();
  }
});

it("limits macOS session swipes to active main-document phases without starting extension capture", () => {
  const loaded = loadPreload("document-current", undefined, undefined, "darwin");
  expect(loaded.exposed["capabilities"]).toContain("navigation.sessionSwipe");
  const swipe = loaded.exposed["sessionSwipe"] as { onPhase(listener: (phase: string) => void): () => void };
  const phase = vi.fn();
  const off = swipe.onPhase(phase);
  const receive = loaded.listeners.get(DESKTOP_CHANNELS.sessionHistorySwipe)!;
  receive({}, "retired", "begin");
  receive({}, "document-current", { phase: "begin", touches: [] });
  receive({}, "document-current", "forward");
  expect(phase).not.toHaveBeenCalled();

  let observed!: (value: unknown) => void;
  let focused = true;
  const contents = Object.assign(new EventEmitter(), {
    debugger: new EventEmitter(), isDestroyed: () => false, isFocused: () => focused
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => focused,
    getNativeWindowHandle: () => Buffer.alloc(8)
  });
  const native = {
    start: vi.fn(() => null), stop: vi.fn(), position: vi.fn(() => null),
    watchSessionSwipe: vi.fn((_handle: Buffer, listener: typeof observed) => { observed = listener; return 42; }),
    unwatchSessionSwipe: vi.fn()
  };
  installNativeTrackpad(window as unknown as BrowserWindow, {
    platform: "darwin", directory: "", load: () => native, isCurrent: () => true,
    onSessionSwipe: value => receive({}, "document-current", value)
  });
  observed("end");
  observed("begin");
  observed("end");
  observed("begin");
  focused = false;
  observed("end");
  observed("begin");
  focused = true;
  observed("end");
  observed("begin");
  observed("cancel");
  contents.emit("destroyed");
  observed("begin");
  expect(phase.mock.calls).toEqual([["begin"], ["end"], ["begin"], ["cancel"], ["begin"], ["cancel"]]);
  expect(native.unwatchSessionSwipe).toHaveBeenCalledExactlyOnceWith(42);
  expect(native.start).not.toHaveBeenCalled();
  expect(native.stop).not.toHaveBeenCalled();
  expect(loaded.invoke).not.toHaveBeenCalled();
  off();
  expect(loaded.listeners.has(DESKTOP_CHANNELS.sessionHistorySwipe)).toBe(false);
  for (const other of [loadPreload("", undefined, undefined, "darwin"), loadPreload("document-current")]) {
    expect(other.exposed["sessionSwipe"]).toBeUndefined();
    expect(other.exposed["capabilities"]).not.toContain("navigation.sessionSwipe");
  }
});

describe("Task window preload context and opening receipts", () => {
  const owner = { profileId: "profile-one", sessionId: "session-one" };
  const gestureId = "gesture_1234567890";
  it("keeps the request owner separate from the exact frozen host context and accepts safe draft slots", async () => {
    const loaded = loadPreload(""), bridge = loaded.exposed["sessionWindows"] as TaskWindowApi;
    for (const draftSlot of [0, 1, Number.MAX_SAFE_INTEGER]) {
      loaded.invoke.mockResolvedValueOnce({ draftSlot, ...owner });
      const context = await bridge.getOwner();
      expect(context).toEqual({ ...owner, draftSlot }); expect(Object.isFrozen(context)).toBe(true);
      expect(isDesktopSessionWindowContext(context)).toBe(true);
      expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionWindowGetOwner);
    }
    loaded.invoke.mockResolvedValueOnce({ opened: true });
    const opened = await bridge.open(owner);
    expect(opened).toEqual({ opened: true }); expect(Object.isFrozen(opened)).toBe(true);
    expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionWindowOpen, owner);
    loaded.invoke.mockResolvedValueOnce({ opened: false });
    await expect(bridge.open(owner)).rejects.toThrow("Task window result is invalid");
    loaded.invoke.mockClear();
    await expect(bridge.open({ ...owner, draftSlot: 0 })).rejects.toThrow("Task window owner is invalid");
    expect(loaded.invoke).not.toHaveBeenCalled();
  });
  it.each([
    undefined, null, [], { profileId: "profile-one", sessionId: "session-one" },
    { profileId: "profile-one", sessionId: "session-one", draftSlot: -1 },
    { profileId: "profile-one", sessionId: "session-one", draftSlot: 0.5 },
    { profileId: "profile-one", sessionId: "session-one", draftSlot: Number.MAX_SAFE_INTEGER + 1 },
    { profileId: "profile-one", sessionId: "session-one", draftSlot: "0" },
    { profileId: " profile-one", sessionId: "session-one", draftSlot: 0 },
    { profileId: "profile-one", sessionId: "session-one", draftSlot: 0, extra: true }
  ])("rejects an incomplete or malformed current-v1 Task context %#", async value => {
    const loaded = loadPreload(""), bridge = loaded.exposed["sessionWindows"] as TaskWindowApi;
    loaded.invoke.mockResolvedValueOnce(value);
    await expect(bridge.getOwner()).rejects.toThrow("Task window context result is invalid");
    expect(isDesktopSessionWindowContext(value)).toBe(false);
  });
  it("opens only the exact Partner conversation without exposing a task draft slot", async () => {
    const loaded = loadPreload(""), bridge = loaded.exposed["sessionWindows"] as TaskWindowApi;
    const owner = { kind: "group", profileId: "profile", serverId: "node", conversationId: "room" };
    loaded.invoke.mockResolvedValueOnce({ opened: true });
    const result = await bridge.openPartner(owner);
    expect(result).toEqual({ opened: true });
    expect(Object.isFrozen(result)).toBe(true);
    expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.partnerWindowOpen, owner);
    loaded.invoke.mockResolvedValueOnce({ opened: true, draftSlot: 1 });
    await expect(bridge.openPartner({ ...owner, kind: "private" })).rejects.toThrow("window result is invalid");
    loaded.invoke.mockClear();
    for (const invalid of [{ ...owner, serverId: "" }, { ...owner, kind: "session" },
      { ...owner, conversationId: "x".repeat(257) }, { ...owner, draftSlot: 0 }]) {
      await expect(bridge.openPartner(invalid)).rejects.toThrow("Partner window owner is invalid");
    }
    expect(loaded.invoke).not.toHaveBeenCalled();
  });
  it("returns only frozen boolean drop receipts", async () => {
    const loaded = loadPreload(""), bridge = loaded.exposed["sessionWindows"] as TaskWindowApi;
    for (const opened of [true, false]) {
      loaded.invoke.mockResolvedValueOnce({ opened });
      const result = await bridge.openIfDroppedOutside(gestureId);
      expect(result).toEqual({ opened }); expect(Object.isFrozen(result)).toBe(true);
      expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionWindowOpenIfDroppedOutside, gestureId);
    }
  });
  it.each([undefined, null, { focusedExisting: true }, { opened: true, focusedExisting: false }, { opened: "yes" }])(
    "rejects malformed and retired open/drop receipt shapes %#", async value => {
      const loaded = loadPreload(""), bridge = loaded.exposed["sessionWindows"] as TaskWindowApi;
      loaded.invoke.mockResolvedValueOnce(value);
      await expect(bridge.open(owner)).rejects.toThrow("Task window result is invalid");
      loaded.invoke.mockResolvedValueOnce(value);
      await expect(bridge.openIfDroppedOutside(gestureId)).rejects.toThrow("Task window drop result is invalid");
    }
  );
  it("forwards bounded message anchors through open and beginDragPreview and rejects malformed anchors before IPC", async () => {
    const loaded = loadPreload(""), bridge = loaded.exposed["sessionWindows"] as TaskWindowApi;
    const palette = {
      surface: "#ffffff",
      border: "#d8d8d8",
      text: "#0d0d0d",
      muted: "#5f5f5f",
      accent: "#ff9800"
    };
    const baseDrag = {
      gestureId,
      ...owner,
      label: "Search result",
      hint: "Open in new window",
      palette
    };
    for (const anchors of [
      { messageEventId: "evt-9", messageId: "msg-9" },
      { messageEventId: "evt-9" },
      { messageId: "msg-9" },
      { messageEventId: "e".repeat(256), messageId: "m".repeat(256) }
    ]) {
      expect(isDesktopSessionWindowOpenRequest({ ...owner, ...anchors })).toBe(true);
      loaded.invoke.mockResolvedValueOnce({ opened: true });
      await expect(bridge.open({ ...owner, ...anchors })).resolves.toEqual({ opened: true });
      expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionWindowOpen, { ...owner, ...anchors });

      expect(isDesktopSessionDragPreviewRequest({ ...baseDrag, ...anchors })).toBe(true);
      loaded.invoke.mockResolvedValueOnce(true);
      await expect(bridge.beginDragPreview({ ...baseDrag, ...anchors })).resolves.toBe(true);
      expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionDragPreviewBegin, { ...baseDrag, ...anchors });
    }

    loaded.invoke.mockResolvedValueOnce({ opened: true });
    await expect(bridge.open({ ...owner, messageEventId: undefined, messageId: "msg-only" })).resolves.toEqual({ opened: true });
    expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionWindowOpen, { ...owner, messageId: "msg-only" });

    loaded.invoke.mockResolvedValueOnce(true);
    await expect(bridge.beginDragPreview({ ...baseDrag, messageEventId: "evt-only", messageId: undefined })).resolves.toBe(true);
    expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.sessionDragPreviewBegin, { ...baseDrag, messageEventId: "evt-only" });

    loaded.invoke.mockClear();
    for (const invalidAnchors of [
      { messageEventId: "" },
      { messageId: "" },
      { messageEventId: " evt-9" },
      { messageId: "msg-9 " },
      { messageEventId: "evt\n9" },
      { messageId: "msg\u00009" },
      { messageEventId: "evt\u007f9" },
      { messageEventId: "e".repeat(257) },
      { messageId: "m".repeat(257) },
      { messageEventId: null },
      { messageId: 42 },
      { messageEventId: "evt-9", extra: true }
    ]) {
      expect(isDesktopSessionWindowOpenRequest({ ...owner, ...invalidAnchors })).toBe(false);
      await expect(bridge.open({ ...owner, ...invalidAnchors })).rejects.toThrow("Task window owner is invalid");
      expect(isDesktopSessionDragPreviewRequest({ ...baseDrag, ...invalidAnchors })).toBe(false);
      await expect(bridge.beginDragPreview({ ...baseDrag, ...invalidAnchors })).rejects.toThrow("Task drag preview request is invalid");
    }
    const partnerDragWithAnchor = {
      gestureId,
      label: "Partner chat",
      hint: "Open in new window",
      palette,
      partnerWindow: { kind: "private", profileId: "profile-one", serverId: "server-one", conversationId: "conv-1" },
      messageEventId: "evt-9"
    };
    expect(isDesktopSessionDragPreviewRequest(partnerDragWithAnchor)).toBe(false);
    await expect(bridge.beginDragPreview(partnerDragWithAnchor)).rejects.toThrow("Task drag preview request is invalid");
    expect(loaded.invoke).not.toHaveBeenCalled();
  });
});

describe("main application preload deep-link occurrence fence", () => {
  it("offers appearance migration only to the current main document and rejects packets with extra fields or a retired occurrence", async () => {
    const loaded = loadPreload("current"), auxiliary = loadPreload("");
    const api = loaded.exposed["setupAppearance"] as import("@joko/contracts").DesktopAppearanceBridge;
    expect(auxiliary.exposed["setupAppearance"]).toBeUndefined();
    const id = "436bfae5-2bf2-4c79-8f66-f343317fa69b", receive = vi.fn(), stop = api.onRequest(receive);
    const deliver = loaded.listeners.get(DESKTOP_CHANNELS.setupAppearanceRequest)!;
    const request = { requestId: id, clientStoreId: id, expiresAt: Date.now() + 10_000, kind: "apply",
      operationKey: "a".repeat(64), bodyHash: "b".repeat(64), values: { uiSize: 18 } };
    deliver({}, { occurrence: "old", request });
    deliver({}, { occurrence: "current", request: { ...request, values: { uiSize: 18, wallpaperUrl: "file:///local" } } });
    deliver({}, { occurrence: "current", request: { ...request, other: true } });
    expect(receive).not.toHaveBeenCalled();
    deliver({}, { occurrence: "current", request });
    expect(receive).toHaveBeenCalledExactlyOnceWith(request);
    const combo = { code: "KeyJ", ctrl: true, alt: true, shift: true, meta: false };
    const entries = [{ action: "search-tasks", combo }, { action: "toggle-sidebar", combo: null }];
    const migrate = (appShortcuts: unknown) => deliver({}, { occurrence: "current", request: { ...request, kind: "applyPreferences", values: { appShortcuts } } });
    migrate({ platform: "linux", entries });
    migrate({ platform: "win32", entries: [...entries, entries[0]] });
    migrate({ platform: "win32", entries: [{ action: "search-tasks", combo: { ...combo, path: "file:///local" } }] });
    expect(receive).toHaveBeenCalledTimes(1);
    migrate({ platform: "win32", entries });
    expect(receive).toHaveBeenCalledTimes(2);
    expect(api.authorize(id)).toBe(false);
    expect(loaded.synchronousChannels).toContain(DESKTOP_CHANNELS.setupAppearanceAuthorize);
    await api.ready(id);
    expect(loaded.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.setupAppearanceReady, "current", id);
    await api.reply(id, { kind: "applied", appliedFields: 1, retainedFields: 0 });
    expect(loaded.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.setupAppearanceReply, "current", id, { kind: "applied", appliedFields: 1, retainedFields: 0 });
    stop();
    expect(loaded.listeners.has(DESKTOP_CHANNELS.setupAppearanceRequest)).toBe(false);
  });

  it("delivers an isolated project address without renderer parameters", async () => {
    const loaded = loadPreload("document-current");
    const link = "joko://project/p%2F%E4%B8%80?server=node-A";
    const navigation = { kind: "projectLink", link };
    const envelope = { documentOccurrence: "document-current", deliveryOccurrence: 1, navigation };
    loaded.setPending(envelope);
    await expect(loaded.deepLinks.takePending()).resolves.toEqual(envelope);
    for (const bad of [{ ...navigation, path: "/tmp" }, { ...navigation, link: link + "&profile=p" },
      { ...navigation, link: "joko://task/p?server=node-A" }, { ...navigation, link: "joko://project/p" }]) {
      loaded.setPending({ ...envelope, navigation: bad });
      await expect(loaded.deepLinks.takePending()).rejects.toThrow(/Invalid public project/u);
    }
  });

  it("preserves a bounded public node source through the actual preload delivery", async () => {
    const loaded = loadPreload("document-current");
    loaded.setPending({ documentOccurrence: "document-current", deliveryOccurrence: 1,
      navigation: { kind: "session", sessionId: "task", serverId: "node-A", messageId: "message", messageEventId: "event" } });
    await expect(loaded.deepLinks.takePending()).resolves.toMatchObject({ navigation: { serverId: "node-A", sessionId: "task" } });
    loaded.setPending({ documentOccurrence: "document-current", deliveryOccurrence: 2,
      navigation: { kind: "session", sessionId: "task", serverId: "" } });
    await expect(loaded.deepLinks.takePending()).rejects.toThrow(/invalid/u);
  });

  it("binds private sign-in activation to the original main document without a renderer-selected window", async () => {
    const main = loadPreload("document-current"), auxiliary = loadPreload("");
    expect(auxiliary.exposed["inputHandoff"]).toBeUndefined();
    const bridge = main.exposed["inputHandoff"] as { bringToFront(id: string, revision: number, digest: string): Promise<boolean> };
    main.invoke.mockResolvedValueOnce(true);
    await expect(bridge.bringToFront("request", 4, "a".repeat(64))).resolves.toBe(true);
    expect(main.invoke).toHaveBeenCalledWith("joko:input-handoff:bring-to-front", "document-current", "request", 4, "a".repeat(64));
  });

  it("exposes the remote desktop opening bridge only to a captured primary document", async () => {
    const primary = loadPreload("document-current"), auxiliary = loadPreload("");
    expect(primary.exposed["capabilities"]).toContain("remote.desktopViewer");
    expect(auxiliary.exposed["capabilities"]).not.toContain("remote.desktopViewer");
    expect(auxiliary.exposed["remoteDesktopViewer"]).toBeUndefined();
    const owner = { profileId: "profile", serverId: "node", deviceId: "device", origin: "https://node.example", connectionGeneration: 1 };
    const bridge = primary.exposed["remoteDesktopViewer"] as { bind(value: unknown): Promise<void> };
    await bridge.bind(owner);
    expect(primary.invoke).toHaveBeenCalledWith("joko:remote-desktop-viewer:bind", "document-current", owner);
  });

  it("shows a local application review only in the captured document and keeps the answer nonce private", async () => {
    const loaded = loadPreload("document-current");
    const approval = { decision: LocalAgentAccessDecision.ONCE, createVisibleSessions: true };
    const api = loaded.exposed["localAgents"] as { review(id: string, present: () => Promise<typeof approval>): Promise<void> };
    const present = vi.fn(async () => ({ ...approval, requestId: "forged", allowModelRoutes: true }));
    let finish!: () => void;
    loaded.invoke.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const review = api.review("original", present);
    const listener = loaded.listeners.get(DESKTOP_CHANNELS.localAgentsPrompt)!;
    listener({}, "previous", "nonce", { requestId: "original" }, "origin");
    listener({}, "document-current", "nonce", { requestId: "wrong" }, "origin");
    listener({}, "document-current", "private", { requestId: "original" }, "origin");
    listener({}, "document-current", "replay", { requestId: "original" }, "origin");
    await vi.waitFor(() => expect(loaded.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.localAgentsAnswer, "document-current", "private", approval));
    expect(present).toHaveBeenCalledExactlyOnceWith({ requestId: "original" }, "origin");
    expect(loaded.invoke).toHaveBeenCalledTimes(2);
    finish();
    await review;
    expect(loaded.listeners.has(DESKTOP_CHANNELS.localAgentsPrompt)).toBe(false);
  });

  it("classifies isolated documents before capturing the host-owned primary occurrence without exposing capture", () => {
    const loaded = loadPreload("document-current");

    expect(loaded.synchronousChannels).toEqual([
      "joko:mcp-app:document",
      "joko:linkspan:document",
      "joko:main-document:occurrence:get",
      "joko:extension-forms:document",
      "joko:files:open-with:document:capture",
      "joko:native-gamepad:document:capture",
      "joko:native-task-status:availability:get",
      "joko:locale:preferred-system:get"
    ]);
    expect(Reflect.has(loaded.exposed, "mainDocumentOccurrence")).toBe(false);
    expect(Reflect.has(loaded.exposed, "mainDocumentOccurrenceGet")).toBe(false);
  });

  it("creates the private v4 claim with random bytes when randomUUID is unavailable", () => {
    const loaded = loadPreload("document-current", {
      getRandomValues: (bytes) => {
        bytes.fill(0);
        bytes[15] = 1;
        return bytes;
      }
    });
    expect(loaded.synchronousChannels.slice(0, 3)).toEqual(["joko:mcp-app:document", "joko:linkspan:document", "joko:main-document:occurrence:get"]);
  });

  it("drops a live delivery from a retired Document before renderer side effects", () => {
    const loaded = loadPreload("document-current");
    const listener = vi.fn();
    loaded.deepLinks.onNavigate(listener);

    loaded.listeners.get("joko:deep-link:navigate")?.({}, delivery("document-retired"));
    expect(listener).not.toHaveBeenCalled();

    const current = delivery("document-current", 2);
    loaded.listeners.get("joko:deep-link:navigate")?.({}, current);
    expect(listener).toHaveBeenCalledExactlyOnceWith(current);
  });

  it("rejects stale pulls and acknowledgements while accepting the captured occurrence", async () => {
    const loaded = loadPreload("document-current");
    loaded.setPending(delivery("document-retired"));
    await expect(loaded.deepLinks.takePending()).rejects.toThrow(/Document occurrence/u);

    const current = delivery("document-current", 2);
    loaded.setPending(current);
    await expect(loaded.deepLinks.takePending()).resolves.toEqual(current);
    await expect(loaded.deepLinks.acknowledge({
      documentOccurrence: "document-retired",
      deliveryOccurrence: 2
    })).rejects.toThrow(/Document occurrence/u);
    expect(loaded.invoke).not.toHaveBeenCalledWith("joko:deep-link:acknowledge", expect.anything());
    await expect(loaded.deepLinks.acknowledge({
      documentOccurrence: "document-current",
      deliveryOccurrence: 2
    })).resolves.toBe(true);
  });
});

describe("application preload open-with Document occurrence fence", () => {
  const LIST = "00000000-0000-4000-8000-000000000011";
  const REQUEST = "00000000-0001-8000-8000-000000000012";
  const APP = "00000000-0000-4000-8000-000000000013";

  it("advertises only after Windows capture and privately binds list/open/retire/cancel", async () => {
    const loaded = loadPreload("document-current");
    expect(loaded.exposed["capabilities"]).toContain("files.openWith");
    expect(Reflect.has(loaded.exposed, "openWithDocumentOccurrence")).toBe(false);

    await loaded.openWith.listOpenWithApps({ listOccurrence: LIST, name: "report.txt" });
    await loaded.openWith.openFileWithApp({
      requestId: REQUEST,
      listOccurrence: LIST,
      appId: APP,
      file: { name: "report.txt", mediaType: "text/plain", bytes: new Uint8Array([1]) }
    });
    await loaded.openWith.retireOpenWithApps(LIST);
    await loaded.openWith.cancelFileOpen(REQUEST);

    expect(loaded.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.listOpenWithApps, {
      documentOccurrence: "00000000-0000-4000-8000-000000000010",
      listOccurrence: LIST,
      name: "report.txt"
    });
    expect(loaded.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.openFileWithApp, {
      appId: APP,
      documentOccurrence: "00000000-0000-4000-8000-000000000010",
      file: { name: "report.txt", mediaType: "text/plain", bytes: expect.any(Uint8Array) },
      listOccurrence: LIST,
      requestId: REQUEST
    });
    expect(loaded.invoke).toHaveBeenCalledWith(DESKTOP_CHANNELS.retireOpenWithApps, {
      documentOccurrence: "00000000-0000-4000-8000-000000000010",
      listOccurrence: LIST
    });
    expect(loaded.invoke).toHaveBeenCalledWith(
      DESKTOP_CHANNELS.cancelFileOpen,
      REQUEST,
      "00000000-0000-4000-8000-000000000010"
    );
    loaded.invoke.mockClear();
    await expect(loaded.openWith.openFileWithApp({
      requestId: "00000000-0000-4000-8000-000000000012",
      listOccurrence: LIST,
      appId: APP,
      file: { name: "report.txt", mediaType: "text/plain", bytes: new Uint8Array([1]) }
    })).rejects.toThrow(/invalid/u);
    expect(loaded.invoke).not.toHaveBeenCalled();
  });

  it("fails closed off Windows or when the capture is rejected", async () => {
    const linux = loadPreload("document-current", { randomUUID: () => MAIN_DOCUMENT_CLAIM }, "en", "linux");
    expect(linux.exposed["capabilities"]).not.toContain("files.openWith");
    await expect(linux.openWith.listOpenWithApps({ listOccurrence: LIST, name: "report.txt" }))
      .rejects.toThrow(/unavailable/u);

    const rejected = loadPreload(
      "document-current",
      { randomUUID: () => MAIN_DOCUMENT_CLAIM },
      "en",
      "win32",
      undefined,
      null
    );
    expect(rejected.exposed["capabilities"]).not.toContain("files.openWith");
    await expect(rejected.openWith.openFileWithApp({
      requestId: REQUEST,
      listOccurrence: LIST,
      appId: APP,
      file: { name: "report.txt", mediaType: "text/plain", bytes: new Uint8Array([1]) }
    })).rejects.toThrow(/unavailable/u);
  });
});

it("only forwards known dictation categories on start and retry without process metadata", () => {
  const loaded = loadPreload("main-document");
  const voice = loaded.exposed["globalVoice"] as { onCommand(listener: (command: unknown) => void): () => void };
  const received = vi.fn();
  const detach = voice.onCommand(received);
  const receive = loaded.listeners.get(DESKTOP_CHANNELS.globalVoiceCommand)!;
  const start = { type: "start", generation: "7", targetCategory: "terminal" };
  for (const invalid of [{ ...start, processName: "private" }, { ...start, targetCategory: "private" },
    { ...start, type: "submit" }, { ...start, type: "cancel" }, { ...start, generation: "0" }]) receive({}, invalid);
  expect(received).not.toHaveBeenCalled();
  receive({}, start);
  receive({}, { ...start, type: "retry", targetCategory: "browser" });
  receive({}, { type: "start", generation: "8" });
  const replay = { type: "replay", generation: "9", original: "8" };
  for (const invalid of [{ ...replay, original: "9" }, { ...replay, original: "10" },
    { ...replay, targetCategory: "terminal" }, { ...replay, original: 8 }]) receive({}, invalid);
  receive({}, replay);
  expect(received.mock.calls).toEqual([[start], [{ ...start, type: "retry", targetCategory: "browser" }],
    [{ type: "start", generation: "8" }], [replay]]);
  detach();
});

describe("application preload native gamepad Document occurrence fence", () => {
  const platforms = ["darwin", "win32", "linux"] as const;
  it.each(platforms)("advertises the capability only after capture and privately binds every request on %s", async platform => {
    const loaded = loadPreload(
      "document-current",
      { randomUUID: () => MAIN_DOCUMENT_CLAIM },
      "en",
      platform,
      "native-gamepad-current"
    );

    expect(loaded.synchronousChannels).toEqual([
      "joko:mcp-app:document",
      "joko:linkspan:document",
      "joko:main-document:occurrence:get",
      "joko:extension-forms:document",
      ...(platform === "win32" ? ["joko:files:open-with:document:capture"] : []),
      "joko:native-gamepad:document:capture",
      "joko:native-task-status:availability:get",
      "joko:locale:preferred-system:get"
    ]);
    expect(loaded.exposed["capabilities"]).toContain("hardware.nativeGamepad");
    expect(Reflect.has(loaded.exposed, "nativeGamepadDocumentOccurrence")).toBe(false);

    await expect(loaded.nativeGamepad.getSnapshot()).resolves.toEqual({
      version: 1, revision: 0, status: "idle", devices: []
    });
    await expect(loaded.nativeGamepad.setClientState({ version: 1, enabled: true, preview: false }))
      .resolves.toMatchObject({ status: "idle" });
    await expect(loaded.nativeGamepad.probe()).resolves.toMatchObject({ status: "idle" });
    expect(loaded.invoke).toHaveBeenCalledWith(
      DESKTOP_CHANNELS.nativeGamepadGetSnapshot,
      "native-gamepad-current"
    );
    expect(loaded.invoke).toHaveBeenCalledWith(
      DESKTOP_CHANNELS.nativeGamepadSetClientState,
      "native-gamepad-current",
      { version: 1, enabled: true, preview: false }
    );
    expect(loaded.invoke).toHaveBeenCalledWith(
      DESKTOP_CHANNELS.nativeGamepadProbe,
      "native-gamepad-current"
    );
  });

  it.each(platforms)("fails closed without advertising or invoking when capture is rejected on %s", async platform => {
    const loaded = loadPreload(
      "document-current",
      { randomUUID: () => MAIN_DOCUMENT_CLAIM },
      "en",
      platform,
      null
    );

    expect(loaded.exposed["capabilities"]).not.toContain("hardware.nativeGamepad");
    await expect(loaded.nativeGamepad.getSnapshot()).rejects.toThrow(/unavailable/u);
    await expect(loaded.nativeGamepad.setClientState({ version: 1, enabled: true, preview: false }))
      .rejects.toThrow(/unavailable/u);
    await expect(loaded.nativeGamepad.probe()).rejects.toThrow(/unavailable/u);
    expect(loaded.invoke.mock.calls.some(([channel]) => String(channel).startsWith("joko:native-gamepad:")))
      .toBe(false);
  });

  it("does not claim a native sampler on an unsupported platform", () => {
    const loaded = loadPreload("document-current", { randomUUID: () => MAIN_DOCUMENT_CLAIM }, "en", "freebsd");
    expect(loaded.synchronousChannels).not.toContain("joko:native-gamepad:document:capture");
    expect(loaded.exposed["capabilities"]).not.toContain("hardware.nativeGamepad");
  });
});

describe("main application preload preferred system locale", () => {
  it("exposes only the strict effective locale from the synchronous host projection", () => {
    const loaded = loadPreload("document-current");

    expect(DESKTOP_CHANNELS.preferredSystemLocaleGet).toBe("joko:locale:preferred-system:get");
    expect(loaded.exposed["preferredSystemLocale"]).toBe("zh-CN");
    expect(Object.isFrozen(loaded.exposed)).toBe(true);
    expect(Reflect.has(loaded.exposed, "setPreferredSystemLocale")).toBe(false);
  });

  it.each(["system", "en-XA", "ja", ["zh-CN"], null])(
    "fails closed instead of exposing malformed host locale %j",
    (locale) => {
      const loaded = loadPreload("document-current", { randomUUID: () => MAIN_DOCUMENT_CLAIM }, locale);
      expect(loaded.exposed["preferredSystemLocale"]).toBe("en");
    }
  );
});

describe("main application preload update settings observers", () => {
  it.each([
    ["onAutoRelaunchSettings", DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, { autoRelaunchOnIdle: true, isCustomized: true, defaultAutoRelaunchOnIdle: false }],
    ["onChannelSettings", DESKTOP_CHANNELS.updateChannelSettingsChanged, { enableBeta: true, isCustomized: true, defaultEnableBeta: false }]
  ] as const)("validates and retires %s messages", (method, channel, settings) => {
    const loaded = loadPreload("document-current");
    const updates = loaded.exposed["updates"] as Record<typeof method, (listener: (value: unknown) => void) => () => void>;
    const listener = vi.fn();
    const unsubscribe = updates[method](listener);
    const wrapped = loaded.listeners.get(channel);
    expect(wrapped).toBeTypeOf("function");
    wrapped?.({}, settings);
    expect(listener).toHaveBeenCalledExactlyOnceWith(settings);
    wrapped?.({}, { ...settings, isCustomized: "true" });
    wrapped?.({}, { ...settings, extra: true });
    wrapped?.({}, null);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(loaded.listeners.has(channel)).toBe(false);
  });
});

describe("main application preload keep-awake observer", () => {
  it("delivers only exact keep-awake settings and removes the wrapped listener", () => {
    const loaded = loadPreload("document-current");
    const listener = vi.fn();
    const unsubscribe = loaded.power.onKeepAwakeChanged(listener);

    expect(DESKTOP_CHANNELS.keepAwakeChanged).toBe("joko:power:keep-awake:changed");
    const wrapped = loaded.listeners.get(DESKTOP_CHANNELS.keepAwakeChanged);
    expect(wrapped).toBeTypeOf("function");

    wrapped?.({}, { enabled: true });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ enabled: true });

    wrapped?.({}, { enabled: "true" });
    wrapped?.({}, { enabled: false, unexpected: true });
    wrapped?.({}, null);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(loaded.listeners.has(DESKTOP_CHANNELS.keepAwakeChanged)).toBe(false);
    loaded.listeners.get(DESKTOP_CHANNELS.keepAwakeChanged)?.({}, { enabled: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-function keep-awake listener before registering IPC", () => {
    const loaded = loadPreload("document-current");
    const subscribe = loaded.power.onKeepAwakeChanged as unknown as (listener: unknown) => () => void;

    expect(() => subscribe(null)).toThrow(/listener must be a function/u);
    expect(loaded.listeners.has(DESKTOP_CHANNELS.keepAwakeChanged)).toBe(false);
  });
});

describe("main application preload Remote Desktop service authorization", () => {
  const snapshot = { enabled: true, active: false, controlling: false,
    permissions: { screenRecording: "notRequired", accessibility: "notRequired" }, windowsSupport: "missing" };

  it("round-trips bounded setup diagnostics and rejects path-bearing or unknown diagnostic fields", async () => {
    const loaded = loadPreload("document-current");
    const api = loaded.exposed["remoteDesktop"] as DesktopRemoteDesktopApi;
    const diagnostic = { step: "elevate-child", childStep: "stage-read", osError: 5 };
    loaded.invoke.mockResolvedValue({ ...snapshot, windowsSupportDiagnostic: diagnostic });
    await expect(api.getState()).resolves.toEqual({ ...snapshot, windowsSupportDiagnostic: diagnostic });
    for (const windowsSupportDiagnostic of [undefined, { ...diagnostic, path: "C:\\private" },
      { ...diagnostic, step: "C:\\private" }, { ...diagnostic, osError: -1 }]) {
      loaded.invoke.mockResolvedValue({ ...snapshot, windowsSupportDiagnostic });
      await expect(api.getState()).rejects.toThrow(/diagnostic/u);
    }
  });

  it("binds fresh support and explicit setup to the captured primary document", async () => {
    const loaded = loadPreload("document-current");
    const api = loaded.exposed["remoteDesktop"] as DesktopRemoteDesktopApi;
    loaded.invoke.mockResolvedValue(snapshot);
    await expect(api.getState(true)).resolves.toEqual(snapshot);
    expect(loaded.invoke).toHaveBeenCalledExactlyOnceWith(DESKTOP_CHANNELS.remoteDesktopGetState, "document-current", true);
    await expect(api.configureWindowsSupport(true)).resolves.toEqual(snapshot);
    expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.remoteDesktopConfigureWindowsSupport, "document-current", true);
    await expect(api.configureWindowsSupport(false)).resolves.toEqual(snapshot);
    expect(loaded.invoke).toHaveBeenLastCalledWith(DESKTOP_CHANNELS.remoteDesktopConfigureWindowsSupport, "document-current", false);
    const count = loaded.invoke.mock.calls.length;
    await expect(api.getState("true" as unknown as boolean)).rejects.toThrow(/must be boolean/u);
    await expect(api.configureWindowsSupport(1 as unknown as boolean)).rejects.toThrow(/must be boolean/u);
    expect(loaded.invoke).toHaveBeenCalledTimes(count);

    const auxiliary = loadPreload("");
    const unavailable = auxiliary.exposed["remoteDesktop"] as DesktopRemoteDesktopApi;
    await expect(unavailable.getState(true)).rejects.toThrow(/unavailable/u);
    await expect(unavailable.configureWindowsSupport(true)).rejects.toThrow(/unavailable/u);
    expect(auxiliary.invoke).not.toHaveBeenCalled();
  });

  it("accepts only strict known support states on replies and observer messages", async () => {
    const loaded = loadPreload("document-current");
    const api = loaded.exposed["remoteDesktop"] as DesktopRemoteDesktopApi;
    const listener = vi.fn();
    const unsubscribe = api.onStateChanged(listener);
    const wrapped = loaded.listeners.get(DESKTOP_CHANNELS.remoteDesktopStateChanged);
    for (const windowsSupport of ["ready", "missing", "installRequired", "unavailable"]) {
      loaded.invoke.mockResolvedValue({ ...snapshot, windowsSupport });
      await expect(api.getState()).resolves.toEqual({ ...snapshot, windowsSupport });
      wrapped?.({}, { ...snapshot, windowsSupport });
    }
    expect(listener).toHaveBeenCalledTimes(4);
    for (const malformed of [{ ...snapshot, windowsSupport: "autoStart" }, { ...snapshot, windowsSupport: undefined },
      { ...snapshot, privileged: true }, { ...snapshot, controlling: true }]) {
      loaded.invoke.mockResolvedValue(malformed);
      await expect(api.getState()).rejects.toThrow(/state is invalid/u);
      wrapped?.({}, malformed);
    }
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
    expect(loaded.listeners.has(DESKTOP_CHANNELS.remoteDesktopStateChanged)).toBe(false);
  });
});
