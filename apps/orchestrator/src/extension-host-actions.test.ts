import { EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_HOST_UI_PERMISSION,
  EXTENSION_HOST_UI_CONTEXT_PERMISSION } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { extensionMessagePermission, ExtensionMessageInputSchema } from "@joko/contracts";
import { acceptsMessageView, projectMessageDisplay } from "./extension-message-actions.js";
import { expect, it, vi } from "vitest";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import { ComposerTransfer } from "./extension-composer.js";
import { hostActionItems, resolveHostAction, type ExtensionHostAction } from "./extension-host-actions.js";
import { extensionControlSession, statusWatchControls } from "./extension-remote-status.js";
import { ExtensionStatusSubscriptions } from "./extension-status-subscriptions.js";

const request: ExtensionHostAction = { connectionId: "owner", extensionId: "extension", revision: 1n, sessionId: "task", generation: 1n,
  kind: "contribution", id: "choices", signal: new AbortController().signal, assertCurrent: vi.fn() };
const state = { visible: true, items: [{ id: "one", title: "First" }, { id: "two", title: "Second", disabled: true }, { id: "three", title: "Hidden", visible: false }] };
const snapshot = (input: ExtensionHostAction, raw: unknown = state, instance = "instance") =>
  hostActionItems(input, instance, raw, false, value => value.replace("secret", "redacted"));

it("rechecks the exact displayed dynamic item against the authenticated task, sandbox and current visibility", () => {
  const { items, selectionToken } = snapshot({ ...request, list: true });
  expect(items).toEqual([{ value: "one", title: "First", disabled: false }, { value: "two", title: "Second", disabled: true }]);
  const selected = { ...request, value: "one", selectionToken };
  expect(snapshot(selected).items).toEqual(items);
  for (const patch of [{ connectionId: "other" }, { sessionId: "other" }, { generation: 2n }, { id: "another" },
    { extensionId: "other" }, { revision: 2n }, { value: "two" }, { value: "three" }, { value: "unknown" }])
    expect(() => snapshot({ ...selected, ...patch })).toThrow();
  for (const patch of [{ visible: false }, { disabled: true }, { items: [] }, { items: state.items.map(item => ({ ...item, disabled: true })) },
    { items: [...state.items, state.items[0]] }, { items: [{ id: "secret", title: "Protected" }] }])
    expect(() => snapshot(selected, { ...state, ...patch })).toThrow();
  expect(() => snapshot(selected, state, "restarted")).toThrow();
  expect(snapshot({ ...request, list: true }, { items: state.items }).items).toEqual([]);
});

it("routes live status only to a current subscription and closes hidden or retired task actions", async () => {
  const statuses = new ExtensionStatusSubscriptions(text => text.replace("secret", "redacted"));
  const instance = new AbortController(), first = new AbortController(), second = new AbortController();
  const notify = vi.fn(), check = vi.fn();
  const remoteStatus = { controllerDeviceId: "owner", targetDeviceId: "device", targetDeviceRevision: "1", relationRevision: "2" };
  const stream = statuses.observe({ ...request, remoteStatus, signal: first.signal }, "one", ["choices"], instance.signal, check, notify);
  const opening = (await stream.next()).value;
  if (!opening) throw new Error("Missing status");
  const subscriptionId = opening.subscriptionId;
  expect(opening.controls).toMatchObject([{ contributionId: "choices", visible: true, disabled: false }]);
  const target = { subscriptionId, sessionId: "task", deviceId: "device" };
  const publish = (state: object, change: object = {}, instance = "one") =>
    statuses.publish(instance, { type: "host-status", updates: [{ id: "choices", target: { ...target, ...change }, state }] });
  const requireEnabled = (owner = "owner") => statuses.requireEnabled(subscriptionId, owner, "extension", "task", "choices", remoteStatus);
  expect(notify).toHaveBeenLastCalledWith([{ ...target, id: "choices" }]);
  expect(() => requireEnabled()).not.toThrow();
  expect(() => requireEnabled("other")).toThrow();
  for (const change of [{ deviceId: "other" }, { sessionId: "other" }, { deviceId: undefined }])
    expect(publish({ title: "Wrong" }, change)).toEqual({ ok: true, observed: [false] });
  expect(publish({ title: "Wrong" }, {}, "two")).toEqual({ ok: true, observed: [false] });
  expect(publish({ title: "secret" })).toEqual({ ok: true, observed: [false] });
  for (const input of [{ title: " " }, { title: "a".repeat(201) }, { title: "x", tool: "forged" }, { disabled: 1 }])
    expect(publish(input)).toEqual({ ok: false });
  const pending = stream.next();
  expect(publish({ title: "Updated", disabled: true })).toEqual({ ok: true, observed: [true] });
  expect((await pending).value).toMatchObject({ subscriptionId, controls: [{ title: "Updated", disabled: true }] });
  expect(() => requireEnabled()).toThrow();
  expect(publish({ visible: false })).toEqual({ ok: true, observed: [true] });
  expect(() => requireEnabled()).toThrow();
  const next = statuses.observe({ ...request, signal: second.signal }, "one", ["choices"], instance.signal, () => {}, notify);
  const local = (await next.next()).value;
  expect(local && local.subscriptionId).not.toBe(subscriptionId);
  expect(notify.mock.calls.at(-1)![0]).toHaveLength(2);
  check.mockImplementation(() => { throw new Error("Revoked"); });
  expect(publish({ visible: true })).toEqual({ ok: true, observed: [false] });
  check.mockReset();
  expect((await stream.next()).done).toBe(true);
  expect(notify.mock.calls.at(-1)![0]).toMatchObject([{ sessionId: "task", id: "choices" }]);
  const waiting = next.next(); second.abort();
  expect((await waiting).done).toBe(true);
  expect(notify).toHaveBeenLastCalledWith([]);
  expect(publish({ visible: true })).toEqual({ ok: true, observed: [false] });
});

it("rechecks a paired status control against the original controller, task, device grant and plugin", () => {
  const store = new OperationalStore(":memory:");
  try {
    const remoteWorkspace = { kind: "device_peer" as const, controllerDeviceId: "owner", targetDeviceId: "device", workspaceRoot: "/project" };
    store.upsertBackend({ id: "runtime", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "pi", instanceGeneration: 0,
      installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    for (const id of ["owner", "device"]) store.createDevice({ id, defaultName: id, kind: "desktop", platform: "linux", appVersion: "test" });
    const device = store.setDeviceRemoteControlEnabled("device", true);
    const grant = (inboundAllowed: boolean) => store.setDeviceControlRelation({ controllerDeviceId: "owner", targetDeviceId: "device",
      outboundEnabled: true, inboundAllowed });
    const relation = grant(true);
    store.upsertTarget({ id: "peer", backendId: "runtime", displayName: "Device", workspaceRoot: "/project", managed: false, trusted: true, remoteWorkspace });
    store.createSession({ id: "task", backendId: "runtime", targetId: "peer", title: "Task", binding: { opaqueRef: "native", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1, remoteWorkspace });
    const owner = { controllerDeviceId: "owner", targetDeviceId: "device", relationRevision: relation.revision.toString(), targetDeviceRevision: device.revision.toString() };
    const control = { id: "choices", title: "Open", position: "statusbar", kind: "button", remoteSessions: true,
      tool: "approved", arguments: { scope: "fixed" } } as const;
    const popup = { id: "details", title: "Details", position: "statusbar.trailing", kind: "button", remoteSessions: true,
      view: "details", presentation: "popover" } as const;
    const extension = { id: "extension", revision: 1n, installed: true, enabled: true, setup: { state: "ready" }, owner: { kind: "resource" },
      permissions: [{ id: EXTENSION_HOST_UI_PERMISSION, granted: true }, { id: "extension-host-ui-remote-status", granted: true }],
      runtime: { extensionEntry: "main", tools: [{ name: "approved" }] },
      hostUi: { extensionEntry: "main", capabilities: ["history"], contributions: [control, popup, { ...control, id: "local", remoteSessions: false }],
        commands: [control] } } as unknown as ExtensionCatalogDescriptor;
    const input = { ...request, remoteStatus: owner };
    const run = (change: Partial<ExtensionHostAction> = {}, plugin = extension) => resolveHostAction({ ...input, ...change }, plugin, store);
    expect(run()).toMatchObject({ tool: "approved", args: { scope: "fixed" } });
    expect(extensionControlSession(store, "task", extension, popup, owner)?.id).toBe("task");
    for (const remoteStatus of [undefined, { ...owner, targetDeviceId: "other" }, { ...owner, controllerDeviceId: "other" },
      { ...owner, targetDeviceRevision: "wrong" }, { ...owner, relationRevision: "wrong" }])
      expect(() => run({ remoteStatus })).toThrow();
    for (const change of [{ id: "local" }, { id: "details" }, { generation: 2n }, { kind: "command" as const },
      { value: "forged" }, { selectedText: "forged" }, { list: true as const }]) expect(() => run(change)).toThrow();
    expect(() => run({}, { ...extension, permissions: extension.permissions.slice(0, 1) })).toThrow();
    expect(() => run({}, { ...extension, hostUi: { ...extension.hostUi!, capabilities: ["draft"] } })).toThrow();
    grant(false);
    expect(() => run()).toThrow();
    const fresh = grant(true);
    expect(() => run()).toThrow();
    const next = { remoteStatus: { ...owner, relationRevision: fresh.revision.toString() } };
    expect(run(next)).toMatchObject({ tool: "approved" });
    store.setDeviceRemoteControlEnabled("device", false);
    expect(() => run(next)).toThrow();
  } finally { store.close(); }
});

it("resolves only the inspected tool and arguments under a current approved local task", () => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "runtime", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "pi", instanceGeneration: 0,
      installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: process.cwd(), managed: false, trusted: true });
    store.createSession({ id: "task", backendId: "runtime", targetId: "target", title: "Task", binding: { opaqueRef: "native", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    const action = { id: "choices", tool: "approved", arguments: { scope: "fixed" } };
    const extension = { id: "extension", revision: 1n, installed: true, enabled: true, setup: { state: "ready" }, owner: { kind: "resource" },
      permissions: [{ id: EXTENSION_HOST_UI_PERMISSION, granted: true }], runtime: { extensionEntry: "main", tools: [{ name: "approved" }] },
      hostUi: { extensionEntry: "main", commands: [action], contributions: [{ ...action, options: [{ value: "one", label: "One" }] },
        { ...action, id: "dynamic", dynamicItems: true }] } } as unknown as ExtensionCatalogDescriptor;
    expect(resolveHostAction({ ...request, kind: "command" }, extension, store)).toMatchObject({ tool: "approved", args: { scope: "fixed" } });
    const live: ExtensionCatalogDescriptor = { ...extension,
      permissions: [...extension.permissions, { ...extension.permissions[0]!, id: "extension-host-ui-live-status" }],
      hostUi: { ...extension.hostUi!, contributions: [{ id: "live", kind: "status", position: "statusbar", title: "Current", liveStatus: true }] } };
    expect(statusWatchControls(store, live, request)).toEqual(["live"]);
    for (const patch of [{ generation: 2n }, { revision: 2n }, { sessionId: "retired" }])
      expect(() => statusWatchControls(store, live, { ...request, ...patch })).toThrow();
    const currentTask = store.findSession("task")!;
    vi.spyOn(store, "findSession").mockReturnValueOnce({ ...currentTask, descriptor: { ...currentTask.descriptor,
      derivationOrigin: { ...currentTask.descriptor.derivationOrigin!, sideChat: true } } });
    expect(() => statusWatchControls(store, live, request)).toThrow();
    vi.spyOn(store, "findCollaborationWorkerBySession").mockReturnValueOnce({} as NonNullable<ReturnType<OperationalStore["findCollaborationWorkerBySession"]>>);
    expect(() => statusWatchControls(store, live, request)).toThrow();
    vi.spyOn(store, "findPendingSessionLifecycleCleanup").mockReturnValueOnce({} as NonNullable<ReturnType<OperationalStore["findPendingSessionLifecycleCleanup"]>>);
    expect(() => statusWatchControls(store, live, request)).toThrow();
    expect(statusWatchControls(store, live, request)).toEqual(["live"]);
    const selection = { ...action, id: "snippet", title: "Annotate", position: "message.selection" as const };
    const approved: ExtensionCatalogDescriptor = { ...extension,
      permissions: [...extension.permissions, { ...extension.permissions[0]!, id: EXTENSION_HOST_UI_CONTEXT_PERMISSION }],
      hostUi: { ...extension.hostUi!, contributions: [...extension.hostUi!.contributions, selection,
        { ...selection, id: "user", match: { roles: ["user"] } }, { ...selection, id: "hidden", visible: false }] } };
    const input = { ...request, id: "snippet", selectedText: "  原文\n  🌲  " };
    expect(resolveHostAction(input, approved, store).args).toEqual({ scope: "fixed", selection: input.selectedText });
    expect(resolveHostAction({ ...input, selectedText: "x".repeat(128_000) }, approved, store).args.selection).toHaveLength(128_000);
    for (const fields of [{ id: "user" }, { id: "hidden" }, { id: "choices", value: "one" }, { revision: 3n }, { generation: 3n },
      { kind: "command" as const, id: "choices" }, { selectedText: undefined }, { selectedText: " " }, { selectedText: "\uD800" },
      { selectedText: "x".repeat(128_001) }, { value: "one" }, { selectionToken: "another" }, { list: true as const }])
      expect(() => resolveHostAction({ ...input, ...fields }, approved, store)).toThrow();
    expect(() => resolveHostAction(input, { ...approved, permissions: extension.permissions }, store)).toThrow();
    const text = "Assistant 🌲 reply";
    const completion = store.appendEvent({ id: "event", sessionId: "task", backendId: "runtime", targetId: "target", generation: 1,
      traceId: "event", payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] } });
    const clientId = store.findVisibleSessionMessageOrigin({ sessionId: "task", eventId: completion.id })!.messageId;
    const target = { eventId: completion.id, clientId, sourceSha256: createHash("sha256").update(text).digest("hex") };
    const grantReply = (access: "read" | "append" | "transform"): ExtensionCatalogDescriptor => ({ ...extension,
      permissions: [...extension.permissions, { ...extension.permissions[0]!, id: extensionMessagePermission(access) }],
      hostUi: { ...extension.hostUi!, views: [{ id: "task", title: "Task", html: "task.html", scope: "task" },
        { id: "global", title: "Global", html: "global.html", scope: "global" }], contributions: [{
          ...action, id: "reply", title: "Reply", position: "message.actions", messageAccess: access
        }] } });
    const block = { id: "0.0", kind: "paragraph", text, spans: [{ kind: "link", start: 0, end: 9 }] };
    const message = create(ExtensionMessageInputSchema, { target, blocks: [block] });
    const clicked = { ...request, id: "reply", message };
    const edit = grantReply("transform");
    const projected = resolveHostAction(clicked, edit, store);
    expect(projected.args.message).toMatchObject({ clientId, role: "assistant", blocks: [block] });
    const version = projected.message!.version;
    expect(version).toMatch(/^[a-f0-9]{64}$/u);
    for (const patch of [{ list: true as const }, { kind: "command" as const }, { value: "extra" }, { selectedText: "snippet" },
      { message: undefined }, { generation: 2n }, { message: { ...message, refreshVersion: "stale" } }])
      expect(() => resolveHostAction({ ...clicked, ...patch }, edit, store)).toThrow();
    for (const patch of [{ eventId: "other" }, { clientId: "other" }, { sourceSha256: "0".repeat(64) }])
      expect(() => resolveHostAction({ ...clicked, message: create(ExtensionMessageInputSchema, { target: { ...target, ...patch }, blocks: [block] }) }, edit, store)).toThrow();
    for (const blocks of [[block, block], [{ ...block, id: "unknown" }], [{ ...block, spans: [{ kind: "link", end: 900 }] }],
      [{ ...block, kind: "tableCell" }], [{ ...block, text: "a".repeat(1_048_577) }]])
      expect(() => resolveHostAction({ ...clicked, message: create(ExtensionMessageInputSchema, { target, blocks }) }, edit, store)).toThrow();
    expect(() => resolveHostAction({ ...clicked, message: { ...message, refreshVersion: version } }, edit, store)).toThrow();
    expect(() => resolveHostAction(clicked, { ...edit, permissions: approved.permissions }, store)).toThrow();
    const present = (items: unknown[], extension = edit, current = version) => projectMessageDisplay(clicked, extension,
      projected.message!, { version: current, items }, value => value.replace("secret", "redacted"));
    const note = { block: block.id, position: "after", text: "secret" };
    const view = { block: block.id, position: "before", view: "task" };
    const replace = { ...note, position: "replace" };
    const result = present([note, { ...note, position: text.length }, replace, view]);
    const refresh = { ...clicked, message: { ...message, refreshVersion: result.version } };
    expect(resolveHostAction(refresh, edit, store).message).toEqual(projected.message);
    expect(() => resolveHostAction({ ...refresh, connectionId: "other" }, edit, store)).toThrow();
    expect(result.items[0]?.text).toBe("redacted");
    const token = result.items[3]!.view!;
    const binding = { ...token, target: token.target! };
    expect(acceptsMessageView(clicked, binding)).toBe(true);
    expect(acceptsMessageView({ ...clicked, connectionId: "other" }, binding)).toBe(false);
    expect(acceptsMessageView(clicked, { ...binding, viewId: "other" })).toBe(false);
    expect(() => present([note], grantReply("read"))).toThrow();
    expect(() => present([replace], grantReply("append"))).toThrow();
    expect(() => present([note], edit, "0".repeat(64))).toThrow();
    for (const items of [[{ ...note, position: 11 }], [{ ...note, position: 3 }], [{ ...note, block: "0.1" }],
      [{ ...note, position: 98 }], [{ ...note, text: "a".repeat(524_289) }], [{ ...view, position: 0 }],
      [{ ...view, view: "global" }], Array(5).fill(view)]) expect(() => present(items)).toThrow();
    expect(present([note], grantReply("append")).items[0]?.text).toBe("redacted");
    expect(resolveHostAction({ ...request, value: "one" }, extension, store)).toMatchObject({ tool: "approved", args: { scope: "fixed", value: "one" } });
    for (const patch of [{ generation: 2n }, { revision: 2n }, { value: "two" }, { kind: "command" as const, value: "forged" },
      { id: "dynamic", value: "one" }, { id: "missing" }, { signal: AbortSignal.abort() }])
      expect(() => resolveHostAction({ ...request, ...patch }, extension, store)).toThrow();
    const declared: ExtensionCatalogDescriptor = { ...extension, hostUi: { ...extension.hostUi!, contributions: [
      { id: "suggest", title: "Complete", tool: "approved", position: "composer.completion", trigger: "/" },
      { id: "convert", title: "Convert", tool: "approved", position: "composer.attachment", accept: { extensions: [".notes"] } }
    ] } };
    const grant = (id: string) => ({ ...declared, permissions: [...declared.permissions, {
      id, label: "Extra", description: "Use this input", granted: true, required: false
    }] });
    const suggestion: ExtensionHostAction = { ...request, id: "suggest", composer: { type: "completion", query: { trigger: "/", query: "type" } } };
    const transfer = new ComposerTransfer({ name: "input.notes", mimeType: "", size: 2, bytes: Buffer.of(1, 2) }, () => {});
    const file: ExtensionHostAction = { ...request, id: "convert", composer: { type: "attachment", transfer } };
    for (const [provider, permission, wrong] of [
      [suggestion, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_COMPOSER_ATTACHMENT_PERMISSION],
      [file, EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION]
    ] as const) {
      expect(() => resolveHostAction(provider, declared, store)).toThrow();
      expect(() => resolveHostAction(provider, grant(wrong), store)).toThrow();
      expect(() => resolveHostAction({ ...request, id: provider.id }, grant(permission), store)).toThrow();
      expect(resolveHostAction(provider, grant(permission), store).tool).toBe("approved");
      expect(() => resolveHostAction({ ...provider, generation: 2n }, grant(permission), store)).toThrow();
      expect(() => resolveHostAction(provider, { ...grant(permission), revision: 2n }, store)).toThrow();
    }
    transfer.close();
    expect(() => resolveHostAction(file, grant(EXTENSION_COMPOSER_ATTACHMENT_PERMISSION), store)).toThrow();
    const valid = { ...request, value: "one" };
    expect(() => resolveHostAction(valid, { ...extension, permissions: [] }, store)).toThrow();
    expect(() => resolveHostAction(valid, { ...extension, runtime: { ...extension.runtime!, mcpApps: {
      ui: { resources: [], tools: { approved: { visibility: ["model"] } } } } } }, store)).toThrow();
    expect(() => resolveHostAction(valid, { ...extension, enabled: false }, store)).toThrow();
    store.updateSession("task", { hidden: true });
    expect(() => resolveHostAction(valid, extension, store)).toThrow();
  } finally { store.close(); }
});
