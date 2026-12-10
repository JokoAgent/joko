import { create } from "@bufbuild/protobuf";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { ComposerDraftService, PairedComposerDraftSchema } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { composerDraftService } from "./composer-draft-service.js";

it("shares only the original task's draft between live paired editors and fences late saves after clear", async () => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "work", backendId: "pi", displayName: "Work", workspaceRoot: "/work", managed: false, trusted: true });
    store.createSession({ id: "task", backendId: "pi", targetId: "work", title: "Task", binding: { opaqueRef: "task-native", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      return connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
    };
    const a = pair("web"), b = pair("mobile");
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, sessionHost: { canSyncComposerDraft: () => true } }))));
    const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    const task = { sessionId: "task", generation: 1n };
    const draft = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: " unsent\n" } }],
      files: [{ name: "notes.txt", mediaType: "text/plain", data: Uint8Array.of(65) }] });
    const save = { ...task, expectedRevision: 0n, change: { case: "save" as const, value: draft } };
    expect((await client.writeComposerDraft(save, auth(a.authKey))).state).toMatchObject({ revision: 1n, writerDeviceId: a.connection.deviceId });
    expect((await client.getComposerDraft({ ...task, includeDraft: true }, auth(b.authKey))).state?.draft).toEqual(draft);
    await expect(client.getComposerDraft(task)).rejects.toThrow();
    await expect(client.getComposerDraft({ ...task, generation: 2n }, auth(b.authKey))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.writeComposerDraft({ ...save, expectedRevision: undefined }, auth(a.authKey))).rejects.toMatchObject({ code: Code.InvalidArgument });
    const foreign = create(PairedComposerDraftSchema, { spans: [{ value: { case: "reference", value: {
      sourceSessionId: "another-task", messageId: "m", eventId: "e", label: "Message"
    } } }] });
    await expect(client.writeComposerDraft({ ...task, expectedRevision: 1n, change: { case: "save", value: foreign } },
      auth(b.authKey))).rejects.toMatchObject({ code: Code.InvalidArgument });
    const reference = foreign.spans[0]!.value;
    if (reference.case !== "reference") throw new Error("Missing test reference.");
    reference.value.sourceSessionId = "task";
    await expect(client.writeComposerDraft({ ...task, expectedRevision: 1n, change: { case: "save", value: foreign } },
      auth(b.authKey))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await client.writeComposerDraft({ ...task, expectedRevision: 1n, change: { case: "clear", value: true } },
      auth(b.authKey))).state).toMatchObject({ revision: 2n, digest: "", writerDeviceId: b.connection.deviceId });
    await expect(client.writeComposerDraft({ ...save, expectedRevision: 1n }, auth(a.authKey))).rejects.toMatchObject({ code: Code.Aborted });
    expect((await client.getComposerDraft({ ...task, includeDraft: true }, auth(a.authKey))).state?.draft).toBeUndefined();
    connections.revokeDevice(b.connection.deviceId);
    await expect(client.getComposerDraft(task, auth(b.authKey))).rejects.toThrow();
  } finally { store.close(); }
});
