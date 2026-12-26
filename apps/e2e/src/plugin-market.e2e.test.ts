import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Code } from "@connectrpc/connect";
import { OperationState, PermissionDecisionKind, PermissionMode } from "@joko/contracts";
import { expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { RealPiSystemFixture, REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID } from "./real-pi-fixture.js";

it("requires the original controller and exact package release for plugin changes in an ordinary Pi task", { timeout: 150_000 }, async () => {
  let next: { kind: "tool"; name: string; arguments: Readonly<Record<string, unknown>> } | undefined;
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: () => {
    const call = next;
    next = undefined;
    return call ?? { kind: "text", text: "The local plugin tool returned." };
  } });
  try {
    const { store, extensionSources, piResources } = fixture.application;
    const owner = await fixture.pair("Plugin owner");
    const other = await fixture.pair("Other controller");
    const { clients, connectionId } = owner;
    const targetId = "workspace-real-pi";
    const target = store.getTarget(targetId);
    store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const root = join(fixture.rootDirectory, "private-market-location");
    const pkg = join(root, "review");
    await mkdir(join(root, ".agents", "plugins"), { recursive: true });
    await mkdir(join(pkg, "extensions"), { recursive: true });
    await writeFile(join(pkg, "review.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQYlWNQCu34jw8zjAwFAGmXf4FXBlnTAAAAAElFTkSuQmCC", "base64"));
    const writeDirectory = (path: string, name: string) => writeFile(join(path, ".agents", "plugins", "marketplace.json"), JSON.stringify({
      name, plugins: [{ name: "Review", source: "review" }]
    }));
    await writeDirectory(root, "Original directory");
    const write = async (version: string) => {
      await writeFile(join(pkg, "package.json"), JSON.stringify({
        name: "@sample/review", version, description: "Local package", scripts: { postinstall: "exit 1" },
        pi: { extensions: ["extensions/index.ts"] },
        joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{
          entry: "extensions/index.ts", marketCategory: "Developer tools", icon: "review.png",
          recommendations: [{ id: "changes", label: "Review changes", prompt: "Review local changes" }]
        }] } }
      }));
      await writeFile(join(pkg, "extensions", "index.ts"), "export default function activate() {} // " + version + "\n");
    };
    await write("1.0.0");
    let source = await extensionSources!.add({ kind: "local", path: root }, extensionSources!.snapshot().revision);
    const resourceId = source.entries[0]!.resourceId;
    const listing = async (installed: boolean) => {
      const { extensions } = await clients.extension.listExtensions({ query: "developer tools", installed, page: { pageSize: 100 } });
      expect(extensions).toHaveLength(1);
      expect(extensions[0]).toMatchObject({ marketCategory: "Developer tools", installed, recommendations: [{ id: "changes" }] });
      expect(extensions[0]?.iconPng?.length).toBeGreaterThan(57);
      expect(Buffer.from(extensions[0]!.iconPng!).toString("base64")).toBe(source.entries[0]!.iconPngBase64);
      return extensions[0]!.extensionId;
    };
    const listedId = await listing(false);
    const resource = () => piResources!.list().find(row => row.id === resourceId);
    const createTask = async () => {
      const created = await submit(clients.operation, connectionId, createSessionMutation({
        targetId, backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
        permissionMode: PermissionMode.BYPASS_PERMISSIONS, effortId: "off"
      }));
      expect(created.state).toBe(OperationState.SUCCEEDED);
      return sessionIdFrom(created);
    };
    const original = await createTask();
    const competing = await createTask();
    const invoke = async (name: string, args: Record<string, unknown>, review?: () => Promise<PermissionDecisionKind>, sessionId = original) => {
      const tool = "mcp__joko_plugin_market__" + name;
      next = { kind: "tool", name: tool, arguments: args };
      const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
      const accepted = await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, "Use " + name));
      const runId = queueRunIdFrom(accepted);
      const open = () => store.listInteractions({ sessionId, runId, status: "open" });
      const read = () => store.getRun(runId).descriptor;
      const settled = () => ["completed", "failed", "dispatch_unknown"].includes(read().state);
      if (review) {
        const [request] = await waitFor(async () => open(), rows => rows.length > 0 || settled(), "the original package approval", 20_000);
        if (!request) throw new Error("Missing package approval for " + name + " " + JSON.stringify(store.listEvents({ sessionId })
          .filter(row => row.runId === runId && row.payload.type === "tool_result").map(row => row.payload)));
        expect(request.payload).toMatchObject({ kind: "permission", toolName: name,
          summary: expect.stringContaining(String(args["releaseId"])) });
        expect(JSON.stringify(request.payload)).toContain("@sample/review");
        const answer = (device: typeof owner, decision: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
          resolvePermissionMutation({ connectionId: device.connectionId, interactionId: request.id, generation: BigInt(request.generation), decision }));
        await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
        expect(open()).toHaveLength(1);
        expect((await answer(owner, await review())).state).toBe(OperationState.SUCCEEDED);
      }
      await waitFor(async () => read(), () => settled(), "the original plugin tool run", 25_000);
      expect(read().state).toBe("completed");
      const result = store.listEvents({ sessionId }).find(row => row.runId === runId && row.payload.type === "tool_result" && row.payload.name === tool);
      if (result?.payload.type !== "tool_result") throw new Error("Missing " + name + " tool result");
      expect(result.payload.output).not.toContain("private-market-location");
      return JSON.parse(result.payload.output) as {
        ok: boolean; items: { pluginId: string; releaseId: string; sourceId: string; actions: string[] }[]; operationId: string;
      };
    };
    const search = async (action: string) => {
      const reply = await invoke("search_plugins", { query: "review" });
      expect(reply).toMatchObject({ ok: true, complete: true, hasMore: false, unavailableSources: [] });
      expect(reply.items).toHaveLength(1);
      const [item] = reply.items;
      expect(item!.actions).toContain(action);
      return { pluginId: item!.pluginId, releaseId: item!.releaseId };
    };
    const approve = async () => PermissionDecisionKind.ALLOW_ONCE;
    const first = await search("install");
    expect(first.pluginId).toBe(listedId);
    expect(await invoke("install_plugin", first, async () => {
      expect(await invoke("install_plugin", first, undefined, competing)).toMatchObject({ ok: false, errorCode: "CHANGE_IN_PROGRESS" });
      expect(store.listInteractions({ sessionId: competing })).toHaveLength(0);
      return PermissionDecisionKind.DENY_ONCE;
    })).toMatchObject({ ok: false, errorCode: "DENIED" });
    expect(resource()).toBeUndefined();
    expect(await invoke("install_plugin", first, async () => {
      await write("1.0.1");
      source = await extensionSources!.refresh(source.id, source.revision);
      return PermissionDecisionKind.ALLOW_ONCE;
    })).toMatchObject({ ok: false, errorCode: "INVALID_SELECTION" });
    expect(resource()).toBeUndefined();
    const selected = await search("install");
    expect(selected.releaseId).not.toBe(first.releaseId);
    const installed = await invoke("install_plugin", selected, approve);
    expect(installed, JSON.stringify(installed)).toMatchObject({ ok: true, status: "installed" });
    expect(await listing(true)).toBe(listedId);
    expect(store.findOperation(installed.operationId)).toMatchObject({ kind: "adoptExtensionPackage", connectionId, status: "completed" });
    expect(resource()).toMatchObject({ version: "1.0.1", enabled: false, approvedByConnectionId: connectionId,
      extensionSource: { sourceId: source.id }, disabledLifecycleScripts: ["postinstall"] });
    const exact = await search("uninstall");
    expect(await invoke("install_plugin", exact)).toMatchObject({ ok: true, status: "already-installed" });
    await write("2.0.0");
    source = await extensionSources!.refresh(source.id, source.revision);
    const update = await search("update");
    expect(await invoke("update_plugin", update, approve)).toMatchObject({ ok: true, status: "updated" });
    expect(resource()).toMatchObject({ version: "2.0.0", extensionSource: { sourceRevision: source.revision } });
    expect(await invoke("uninstall_plugin", exact)).toMatchObject({ ok: false, errorCode: "INVALID_SELECTION" });
    const current = await search("uninstall");
    const mirror = join(fixture.rootDirectory, "private-market-location-mirror");
    await cp(root, mirror, { recursive: true });
    const revision = extensionSources!.snapshot().revision;
    await expect(extensionSources!.add({ kind: "local", path: mirror }, revision)).rejects.toMatchObject({ code: "SOURCE_DUPLICATE" });
    expect(extensionSources!.snapshot().revision).toBe(revision);
    await writeDirectory(mirror, "Independent directory");
    const copy = await extensionSources!.add({ kind: "local", path: mirror }, extensionSources!.snapshot().revision);
    expect(copy.id).not.toBe(source.id);
    expect(copy.entries[0]!.packageContentRevision).toBe(source.entries[0]!.packageContentRevision);
    expect(copy.entries[0]!.resourceId).not.toBe(resourceId);
    const duplicates = await invoke("search_plugins", { query: "review" });
    expect(duplicates.items).toHaveLength(2);
    const originalItem = duplicates.items.find(item => item.sourceId === source.id);
    const otherItem = duplicates.items.find(item => item.sourceId === copy.id);
    expect(originalItem).toMatchObject({ ...current, installed: true, enabled: false, installedVersion: "2.0.0", actions: ["uninstall"] });
    expect(otherItem).toMatchObject({ installed: false, enabled: false, availableVersion: "2.0.0", actions: ["install"] });
    expect(otherItem!.pluginId).not.toBe(current.pluginId);
    expect(otherItem!.releaseId).not.toBe(current.releaseId);
    expect(await invoke("uninstall_plugin", { pluginId: current.pluginId, releaseId: otherItem!.releaseId }))
      .toMatchObject({ ok: false, errorCode: "INVALID_SELECTION" });
    expect(resource()).toMatchObject({ version: "2.0.0", extensionSource: { sourceId: source.id } });
    const removed = await invoke("uninstall_plugin", current, approve);
    expect(removed).toMatchObject({ ok: true, status: "uninstalled" });
    expect(store.findOperation(removed.operationId)).toMatchObject({ kind: "removeExtensionPackage", connectionId, status: "completed" });
    expect(piResources!.get(resourceId).state).toBe("removed");
    const remaining = await invoke("search_plugins", { query: "review" });
    expect(remaining.items.find(item => item.sourceId === copy.id)).toEqual(otherItem);
    expect(remaining.items.find(item => item.sourceId === source.id)).toMatchObject({ installed: false, actions: ["install"] });
  } finally { await fixture.close({ removeRoot: true }); }
});
