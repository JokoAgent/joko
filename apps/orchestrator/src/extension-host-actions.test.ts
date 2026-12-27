import { EXTENSION_HOST_UI_PERMISSION } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import { hostActionItems, resolveHostAction, type ExtensionHostAction } from "./extension-host-actions.js";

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
    expect(resolveHostAction({ ...request, value: "one" }, extension, store)).toMatchObject({ tool: "approved", args: { scope: "fixed", value: "one" } });
    for (const patch of [{ generation: 2n }, { revision: 2n }, { value: "two" }, { kind: "command" as const, value: "forged" },
      { id: "dynamic", value: "one" }, { id: "missing" }, { signal: AbortSignal.abort() }])
      expect(() => resolveHostAction({ ...request, ...patch }, extension, store)).toThrow();
    const valid = { ...request, value: "one" };
    expect(() => resolveHostAction(valid, { ...extension, permissions: [] }, store)).toThrow();
    expect(() => resolveHostAction(valid, { ...extension, runtime: { ...extension.runtime!, mcpApps: {
      ui: { resources: [], tools: { approved: { visibility: ["model"] } } } } } }, store)).toThrow();
    expect(() => resolveHostAction(valid, { ...extension, enabled: false }, store)).toThrow();
    store.updateSession("task", { hidden: true });
    expect(() => resolveHostAction(valid, extension, store)).toThrow();
  } finally { store.close(); }
});
