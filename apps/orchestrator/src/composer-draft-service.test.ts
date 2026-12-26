import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import {
  ComposerDraftPartnerReplyQuoteSchema,
  ComposerDraftPartnerTodoQuoteSchema,
  ComposerDraftRouteReferenceSchema,
  ComposerDraftService,
  ComposerDraftSpanSchema,
  PairedComposerDraftSchema,
  pairedDraftBytes
} from "@joko/contracts";
import { pairedDraftPatch } from "@joko/connection-transport";
import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { composerDraftService } from "./composer-draft-service.js";

const noRuntimeResources = { canSyncComposerDraftResource: () => false };

it.each(["/original/work", "C:\\original\\work"])("keeps literal file quotation paths within the original source dialect %s", async workspaceRoot => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.createDevice({ id: "paired-owner", defaultName: "Owner", kind: "web", platform: "web", appVersion: "test" });
    store.createDevice({ id: "source-node", defaultName: "Source", kind: "desktop",
      platform: workspaceRoot.startsWith("/") ? "linux" : "win32", appVersion: "test" });
    store.upsertTarget({ id: "source-project", backendId: "pi", displayName: "Original", workspaceRoot, managed: false, trusted: true,
      remoteWorkspace: { kind: "device_peer", controllerDeviceId: "paired-owner", targetDeviceId: "source-node", workspaceRoot } });
    store.upsertTarget({ id: "destination-project", backendId: "pi", displayName: "Destination", workspaceRoot: "/destination", managed: false, trusted: true });
    for (const [id, targetId] of [["source-task", "source-project"], ["destination-task", "destination-project"]] as const) {
      store.createSession({ id, targetId, backendId: "pi", title: id, binding: { opaqueRef: `${id}-native`, generation: 1 }, pinned: false,
        remoteWorkspace: store.getTarget(targetId).descriptor.remoteWorkspace,
        archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    }
    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
      return { headers: { authorization: `Bearer ${paired.authKey}` } };
    };
    const web = pair("web"), mobile = pair("mobile");
    let canReadSource = true;
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, serverId: "owner",
        sessionHost: { ...noRuntimeResources, canSyncComposerDraft: session => session.descriptor.id !== "source-task" || canReadSource } }))));
    const body = create(PairedComposerDraftSchema, { spans: ["notes\\draft.md", "notes/draft.md"].map((sourcePath, index) => ({
      value: { case: "fileQuote" as const, value: { sourceSessionId: "source-task", sourcePath, excerpt: `Distinct source ${index}`, startLine: 3 } }
    })) });
    const request = { sessionId: "destination-task", generation: 1n, supportsLiteralFileQuotePaths: true };
    const save = { ...request, expectedRevision: 0n, change: { case: "save" as const, value: body } };
    await expect(client.writeComposerDraft({ ...save, supportsLiteralFileQuotePaths: false }, web))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    if (!workspaceRoot.startsWith("/")) {
      await expect(client.writeComposerDraft(save, web)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect((await client.getComposerDraft({ ...request, includeDraft: true }, mobile)).state?.revision).toBe(0n);
      return;
    }
    expect((await client.writeComposerDraft(save, web)).state?.revision).toBe(1n);
    expect((await client.getComposerDraft({ ...request, includeDraft: true }, mobile)).state)
      .toMatchObject({ supportsLiteralFileQuotePaths: true, draft: body, revision: 1n });
    const legacy = { ...request, supportsLiteralFileQuotePaths: false };
    await expect(client.getComposerDraft({ ...legacy, includeDraft: true }, mobile)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.writeComposerDraft({ ...legacy, expectedRevision: 1n, change: { case: "clear", value: true } }, mobile))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    canReadSource = false;
    await expect(client.getComposerDraft({ ...request, includeDraft: true }, mobile)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await client.writeComposerDraft({ ...request, expectedRevision: 1n, change: { case: "clear", value: true } }, mobile)).state?.revision).toBe(2n);
  } finally { store.close(); }
});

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
    let allowed = true;
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, serverId: "task",
        sessionHost: { ...noRuntimeResources, canSyncComposerDraft: () => allowed } }))));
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
    await client.writeComposerDraft({ ...save, expectedRevision: 2n }, auth(a.authKey));
    const head = (await client.getComposerDraft({ ...task, includeFileDigests: true }, auth(b.authKey))).state!;
    expect(head.draft).toBeUndefined();
    const updated = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "Edited" } }],
      files: [{ name: "new.txt", mediaType: "text/plain", data: Uint8Array.of(66) }, ...draft.files] });
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const patch = pairedDraftPatch(updated, digest(pairedDraftBytes("task", updated)), head.fileDigests, digest)!;
    expect(patch.files.map(file => file.source.case)).toEqual(["upload", "previousIndex"]);
    const update = { ...task, expectedRevision: head.revision, change: { case: "patch" as const, value: patch } };
    await expect(client.writeComposerDraft({ ...update, change: { case: "patch", value: { ...patch, expectedDigest: "0".repeat(64) } } },
      auth(b.authKey))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.writeComposerDraft({ ...update, change: { case: "patch", value: { expectedDigest: patch.expectedDigest, spans: patch.spans, files: [
      { source: { case: "previousIndex", value: 1 } }] } } }, auth(b.authKey))).rejects.toMatchObject({ code: Code.InvalidArgument });
    await client.writeComposerDraft(update, auth(b.authKey));
    expect((await client.getComposerDraft({ ...task, includeDraft: true }, auth(a.authKey))).state?.draft).toEqual(updated);
    await expect(client.writeComposerDraft(update, auth(b.authKey))).rejects.toMatchObject({ code: Code.Aborted });

    // Deliberately use the same spelling for the node and a real task.
    const form = { newComposer: { serverId: "task" } };
    expect((await client.getComposerDraft(form, auth(b.authKey))).state?.revision).toBe(0n);
    await expect(client.getComposerDraft(form)).rejects.toThrow();
    await expect(client.getComposerDraft({ newComposer: { serverId: "other-node" } }, auth(a.authKey)))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(client.getComposerDraft({ ...task, ...form }, auth(a.authKey))).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(client.writeComposerDraft({ ...form, generation: 1n, expectedRevision: 0n, change: save.change }, auth(a.authKey)))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(client.writeComposerDraft({ ...form, expectedRevision: 0n, change: { case: "save", value: foreign } }, auth(a.authKey)))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await client.writeComposerDraft({ ...form, expectedRevision: 0n, change: save.change }, auth(a.authKey));
    expect((await client.getComposerDraft({ ...form, includeDraft: true }, auth(b.authKey))).state?.draft).toEqual(draft);
    await client.writeComposerDraft({ ...form, expectedRevision: 1n, change: update.change }, auth(b.authKey));
    expect((await client.getComposerDraft({ ...form, includeDraft: true }, auth(a.authKey))).state?.draft).toEqual(updated);
    await client.writeComposerDraft({ ...form, expectedRevision: 2n, change: { case: "clear", value: true } }, auth(a.authKey));
    await expect(client.writeComposerDraft({ ...form, expectedRevision: 2n, change: save.change }, auth(b.authKey)))
      .rejects.toMatchObject({ code: Code.Aborted });
    expect((await client.getComposerDraft({ ...task, includeDraft: true }, auth(a.authKey))).state?.draft).toEqual(updated);
    store.appendEvent({ id: "original", backendId: "pi", targetId: "work", sessionId: "task", generation: 1,
      traceId: "trace", emittedAt: 100, payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "A copied selection." }] } });
    const selection = { sourceSessionId: "task", messageId: "original", eventId: "original", label: "assistant", role: "assistant", excerpt: "copied" };
    const quote = (ref = selection) => create(PairedComposerDraftSchema, { spans: [{ value: { case: "reference", value: ref } }] });
    const saveQuote = (ref = selection) => client.writeComposerDraft({
      ...form, expectedRevision: 3n, change: { case: "save", value: quote(ref) }
    }, auth(a.authKey));
    await expect(saveQuote({ ...selection, sourceSessionId: "unknown" })).rejects.toMatchObject({ code: Code.PermissionDenied });
    for (const change of [{ role: "user", label: "user" }, { messageId: "unrelated" }, { eventId: "unrelated" }]) {
      await expect(saveQuote({ ...selection, ...change })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }
    expect((await saveQuote()).state?.revision).toBe(4n);
    const readQuote = () => client.getComposerDraft({ ...form, includeDraft: true }, auth(b.authKey));
    expect((await readQuote()).state?.draft).toEqual(quote());
    allowed = false;
    await expect(readQuote()).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(client.writeComposerDraft({ ...form, expectedRevision: 4n, change: { case: "save", value: quote() } },
      auth(b.authKey))).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await client.writeComposerDraft({ ...form, expectedRevision: 4n, change: { case: "clear", value: true } },
      auth(a.authKey))).state?.revision).toBe(5n);
    allowed = true;
    expect((await readQuote()).state?.draft).toBeUndefined();
    connections.revokeDevice(b.connection.deviceId);
    await expect(client.getComposerDraft(task, auth(b.authKey))).rejects.toThrow();
    await expect(client.getComposerDraft(form, auth(b.authKey))).rejects.toThrow();
  } finally { store.close(); }
});

it("keeps task mentions in saved and patched drafts and rechecks the original task on read and write", async () => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "work", backendId: "pi", displayName: "Work", workspaceRoot: "/work", managed: false, trusted: true });
    for (const id of ["source", "destination"]) {
      store.createSession({ id, backendId: "pi", targetId: "work", title: id, binding: { opaqueRef: `${id}-native`, generation: 1 },
        pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    }
    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
      return { headers: { authorization: `Bearer ${paired.authKey}` } };
    };
    const web = pair("web"), mobile = pair("mobile");
    let sourceShared = true;
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, serverId: "node-1",
        sessionHost: { ...noRuntimeResources, canSyncComposerDraft: session => session.descriptor.id !== "source" || sourceShared } }))));
    const scopes = [{ sessionId: "destination", generation: 1n }, { newComposer: { serverId: "node-1" } }];
    const body = create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "text", value: "@Earlier task" } }],
      sessionMentions: [{ sessionId: "source", label: "Earlier task", start: 0, end: 13 }],
      files: [{ name: "note.txt", mediaType: "text/plain", data: Uint8Array.of(42) }]
    });
    const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    for (const scope of scopes) {
      await client.writeComposerDraft({ ...scope, expectedRevision: 0n, change: { case: "save", value: body } }, web);
      const { state } = await client.getComposerDraft({ ...scope, includeDraft: true, includeFileDigests: true }, mobile);
      expect(state).toMatchObject({ draft: body, revision: 1n, supportsSessionMentions: true, supportsIndexedMentions: true });
      const edited = create(PairedComposerDraftSchema, { sessionMentions: body.sessionMentions.map(mention => ({ ...mention, textSpanIndex: 1 })), files: body.files,
        spans: [{ value: { case: "pastedText", value: "kept separately" } }, { value: { case: "text", value: "@Earlier task, continue" } }] });
      const patch = pairedDraftPatch(edited, hash(pairedDraftBytes(scope.sessionId, edited)), state!.fileDigests, hash);
      expect(patch?.files[0]?.source).toEqual({ case: "previousIndex", value: 0 });
      expect(patch?.sessionMentions).toEqual(edited.sessionMentions);
      const capable = { ...scope, supportsIndexedMentions: true };
      sourceShared = false;
      await expect(client.getComposerDraft({ ...scope, includeDraft: true }, mobile)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(client.writeComposerDraft({ ...capable, expectedRevision: 1n, change: { case: "patch", value: patch! } }, mobile))
        .rejects.toMatchObject({ code: Code.PermissionDenied });
      sourceShared = true;
      await expect(client.writeComposerDraft({ ...scope, expectedRevision: 1n, change: { case: "patch", value: patch! } }, mobile))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
      await client.writeComposerDraft({ ...capable, expectedRevision: 1n, change: { case: "patch", value: patch! } }, mobile);
      await expect(client.getComposerDraft({ ...scope, includeDraft: true }, web)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(client.writeComposerDraft({ ...scope, expectedRevision: 2n, change: { case: "clear", value: true } }, web))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await client.getComposerDraft({ ...capable, includeDraft: true }, web)).state).toMatchObject({ draft: edited, revision: 2n });
    }
  } finally { store.close(); }
});

it.each(["task", "new composer"] as const)("keeps only visible, original artifact mentions in a paired %s draft", async editor => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "work", backendId: "pi", displayName: "Work", workspaceRoot: "/work", managed: false, trusted: true });
    for (const id of ["original", "other", "destination"]) {
      store.createSession({ id, backendId: "pi", targetId: "work", title: id, binding: { opaqueRef: `${id}-native`, generation: 1 },
        pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    }
    store.putArtifact({ id: "artifact", sessionId: "original", storageKey: "fixture-output", sha256: "a".repeat(64),
      byteLength: 42, mimeType: "text/plain", fileName: "Findings.txt" });
    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
      return { headers: { authorization: `Bearer ${paired.authKey}` } };
    };
    const web = pair("web"), mobile = pair("mobile");
    let originalVisible = true;
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, serverId: "node-1",
        sessionHost: { ...noRuntimeResources, canSyncComposerDraft: session => session.descriptor.id !== "original" || originalVisible } }))));
    const scope = editor === "task" ? { sessionId: "destination", generation: 1n } : { newComposer: { serverId: "node-1" } };
    const supported = { ...scope, supportsArtifactMentions: true };
    const body = create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "text", value: "@Findings" } }],
      artifactMentions: [{ sourceSessionId: "original", artifactId: "artifact", label: "Findings", start: 0, end: 9 }],
      files: [{ name: "note.txt", mediaType: "text/plain", data: Uint8Array.of(42) }]
    });
    const mismatched = create(PairedComposerDraftSchema, { ...body, artifactMentions: [{ ...body.artifactMentions[0]!, sourceSessionId: "other" }] });
    await expect(client.writeComposerDraft({ ...supported, expectedRevision: 0n, change: { case: "save", value: mismatched } }, web))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await client.writeComposerDraft({ ...supported, expectedRevision: 0n, change: { case: "save", value: body } }, web);
    await expect(client.getComposerDraft({ ...scope, includeDraft: true }, mobile)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.writeComposerDraft({ ...scope, expectedRevision: 1n, change: { case: "clear", value: true } }, mobile))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const { state } = await client.getComposerDraft({ ...supported, includeDraft: true, includeFileDigests: true }, mobile);
    expect(state).toMatchObject({ draft: body, revision: 1n, supportsArtifactMentions: true });
    const edited = create(PairedComposerDraftSchema, { artifactMentions: body.artifactMentions, files: body.files,
      spans: [{ value: { case: "text", value: "@Findings, continue" } }] });
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const patch = pairedDraftPatch(edited, digest(pairedDraftBytes(scope.sessionId, edited)), state!.fileDigests, digest)!;
    expect(patch.artifactMentions).toEqual(body.artifactMentions);
    expect(patch.files[0]?.source).toEqual({ case: "previousIndex", value: 0 });
    originalVisible = false;
    await expect(client.getComposerDraft({ ...supported, includeDraft: true }, mobile)).rejects.toMatchObject({ code: Code.PermissionDenied });
    originalVisible = true;
    const request = { ...supported, expectedRevision: 1n, change: { case: "patch" as const, value: patch } };
    await client.writeComposerDraft(request, mobile);
    expect((await client.getComposerDraft({ ...supported, includeDraft: true }, web)).state?.draft).toEqual(edited);
    store.deleteArtifact("artifact");
    await expect(client.getComposerDraft({ ...supported, includeDraft: true }, web)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(client.writeComposerDraft({ ...request, expectedRevision: 2n }, mobile)).rejects.toMatchObject({ code: Code.PermissionDenied });
  } finally { store.close(); }
});

it.each(["task", "new composer"] as const)("keeps workspace references within the authorized %s scope", async editor => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    const project = { id: "project", backendId: "pi", displayName: "Original project", workspaceRoot: "/work", managed: false, trusted: true };
    store.upsertTarget(project, { workspaceId: "workspace-original" });
    store.upsertTarget({ ...project, id: "other", workspaceRoot: "/other" }, { workspaceId: "workspace-other" });
    store.upsertTarget({ ...project, id: "private", workspaceRoot: "/private" }, { workspaceId: "workspace-private", kind: "partner_home" });
    store.createSession({ id: "task", backendId: "pi", targetId: project.id, title: "Task", binding: { opaqueRef: "task-native", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    const connections = new ConnectionManager(store);
    const device = { kind: "web" as const, defaultName: "Web" }, issue = connections.issuePairing("Web", device);
    const editorKey = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: "Web" }).authKey;
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, serverId: "node-1",
        sessionHost: { ...noRuntimeResources, canSyncComposerDraft: () => true } }))));
    const auth = { headers: { authorization: `Bearer ${editorKey}` } };
    const scope = editor === "task" ? { sessionId: "task", generation: 1n } : { newComposer: { serverId: "node-1" } };
    const supported = { ...scope, supportsArtifactMentions: true, supportsWorkspaceMentions: true };
    const make = (workspaceId: string, directory = false) => create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "text", value: "@guide.md:3–5" } }],
      workspaceMentions: [{ workspaceId, relativePath: "docs/guide.md", label: "guide.md", directory,
        lineRange: { startLine: 3, endLine: 5 }, start: 0, end: 13 }]
    });
    const save = (workspaceId: string, directory?: boolean) => client.writeComposerDraft({ ...supported,
      expectedRevision: 0n, change: { case: "save", value: make(workspaceId, directory) } }, auth);
    await expect(save(editor === "task" ? "workspace-other" : "workspace-private")).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(save("workspace-original", true)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await save("workspace-original");
    await expect(client.writeComposerDraft({ ...scope, supportsArtifactMentions: true, expectedRevision: 1n,
      change: { case: "clear", value: true } }, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const { state } = await client.getComposerDraft({ ...supported, includeDraft: true }, auth);
    expect(state).toMatchObject({ revision: 1n, supportsWorkspaceMentions: true, draft: make("workspace-original") });
    const literal = make("workspace-original");
    literal.workspaceMentions[0]!.relativePath = "docs\\guide.md";
    const newer = { ...supported, supportsLiteralWorkspaceMentionPaths: true };
    const saveLiteral = client.writeComposerDraft({ ...newer, expectedRevision: 1n,
      change: { case: "save", value: literal } }, auth);
    if (process.platform === "win32") {
      await expect(saveLiteral).rejects.toMatchObject({ code: Code.InvalidArgument });
    } else {
      await saveLiteral;
      await expect(client.getComposerDraft({ ...supported, includeDraft: true }, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(client.writeComposerDraft({ ...supported, expectedRevision: 2n,
        change: { case: "clear", value: true } }, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await client.getComposerDraft({ ...newer, includeDraft: true }, auth)).state).toMatchObject({
        revision: 2n, supportsLiteralWorkspaceMentionPaths: true, draft: literal
      });
    }
    store.upsertTarget({ ...project, trusted: false }, { workspaceId: "workspace-original" });
    await expect(client.getComposerDraft({ ...newer, includeDraft: true }, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
  } finally { store.close(); }
});

it("keeps resource references on their original live task and fences retirement", async () => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "work", backendId: "pi", displayName: "Work", workspaceRoot: "/work", managed: false, trusted: true });
    for (const id of ["task", "other"]) {
      store.createSession({ id, backendId: "pi", targetId: "work", title: id, binding: { opaqueRef: `${id}-native`, generation: 1 },
        pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    }
    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
      return { headers: { authorization: `Bearer ${paired.authKey}` } };
    };
    const web = pair("web"), mobile = pair("mobile");
    let active = true;
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({ store, connections, serverId: "node-1", sessionHost: {
        canSyncComposerDraft: () => true,
        canSyncComposerDraftResource: (session, mention) => active && session.descriptor.id === "task" && mention.reference === "release"
          && mention.discoveredRevision === "sha256:original" && mention.resourceVersion === "9007199254740993" && mention.runtimeGeneration === 1
      } }))));
    const scope = { generation: 1n, supportsArtifactMentions: true, supportsWorkspaceMentions: true, supportsResourceMentions: true };
    const body = create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "@Release" } }],
      resourceMentions: [{ resourceId: "release", discoveredRevision: "sha256:original", resourceVersion: 9007199254740993n,
        runtimeGeneration: 1n, label: "Release", start: 0, end: 8 }] });
    const change = { case: "save" as const, value: body };
    await expect(client.writeComposerDraft({ ...scope, sessionId: "other", expectedRevision: 0n, change }, web)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(client.writeComposerDraft({ newComposer: { serverId: "node-1" }, supportsResourceMentions: true, expectedRevision: 0n, change }, web))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await client.writeComposerDraft({ ...scope, sessionId: "task", expectedRevision: 0n, change }, web);
    await expect(client.getComposerDraft({ ...scope, supportsResourceMentions: false, sessionId: "task", includeDraft: true }, mobile))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const read = { ...scope, sessionId: "task", includeDraft: true };
    expect((await client.getComposerDraft(read, mobile)).state).toMatchObject({ supportsResourceMentions: true, revision: 1n, draft: body });
    active = false;
    await expect(client.getComposerDraft(read, mobile)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(client.writeComposerDraft({ ...scope, sessionId: "task", expectedRevision: 1n, change }, web)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await client.getComposerDraft({ ...read, includeDraft: false }, mobile)).state?.revision).toBe(1n);
  } finally { store.close(); }
});

it("validates cross-session selections, file quotes, annotated images, and streams authorized draft presence", async () => {
  let now = 1_000_000;
  const store = new OperationalStore(":memory:", { now: () => now });
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "work", backendId: "pi", displayName: "Work", workspaceRoot: "/work", managed: false, trusted: true });
    for (const id of ["task-a", "task-b", "task-private"]) {
      store.createSession({ id, backendId: "pi", targetId: "work", title: id, binding: { opaqueRef: `${id}-native`, generation: 1 },
        pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: now, updatedAt: now });
    }
    store.appendEvent({ id: "ev-a", backendId: "pi", targetId: "work", sessionId: "task-a", generation: 1,
      traceId: "trace-a", emittedAt: now, payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Hello from A" }] } });
    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      return connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
    };
    const web = pair("web"), mobile = pair("mobile");
    const allowedIds = new Set(["task-a", "task-b"]);
    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({
        store, connections, serverId: "node-1",
        sessionHost: { ...noRuntimeResources, canSyncComposerDraft: session => allowedIds.has(session.descriptor.id) }
      }))));
    const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

    // Cross-session copied selection + file snippet quote + annotated image attachment in task-b referencing task-a.
    const richDraft = create(PairedComposerDraftSchema, {
      spans: [
        { value: { case: "reference", value: { sourceSessionId: "task-a", messageId: "ev-a", eventId: "ev-a", label: "assistant", role: "assistant", excerpt: "Hello from A" } } },
        { value: { case: "fileQuote", value: { sourceSessionId: "task-a", sourcePath: "src/app.ts", excerpt: "const x = 1;", startLine: 10, endLine: 12 } } }
      ],
      files: [{
        name: "photo.png",
        mediaType: "image/png",
        data: Uint8Array.of(137, 80, 78, 71),
        annotation: {
          sourceName: "photo.jpg",
          sourceMediaType: "image/jpeg",
          sourceData: Uint8Array.of(255, 216, 255),
          strokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.9 }] }]
        }
      }]
    });
    const saveB = await client.writeComposerDraft({
      sessionId: "task-b", generation: 1n, expectedRevision: 0n,
      change: { case: "save", value: richDraft }
    }, auth(web.authKey));
    expect(saveB.state?.revision).toBe(1n);
    expect((await client.getComposerDraft({ sessionId: "task-b", generation: 1n, includeDraft: true }, auth(mobile.authKey))).state?.draft).toEqual(richDraft);

    // Whole-message chip from another task remains strictly rejected.
    const crossWhole = create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "reference", value: { sourceSessionId: "task-a", messageId: "ev-a", eventId: "ev-a", label: "Message" } } }]
    });
    await expect(client.writeComposerDraft({
      sessionId: "task-b", generation: 1n, expectedRevision: 1n, change: { case: "save", value: crossWhole }
    }, auth(web.authKey))).rejects.toMatchObject({ code: Code.InvalidArgument });

    // Invalid file quote path traversal and unauthorized source sessions are rejected.
    const badPath = create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "fileQuote", value: { sourceSessionId: "task-a", sourcePath: "../secret.env", excerpt: "KEY=1" } } }]
    });
    await expect(client.writeComposerDraft({
      sessionId: "task-b", generation: 1n, expectedRevision: 1n, change: { case: "save", value: badPath }
    }, auth(web.authKey))).rejects.toMatchObject({ code: Code.InvalidArgument });
    const unauthorizedFileQuote = create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "fileQuote", value: { sourceSessionId: "task-private", sourcePath: "src/app.ts", excerpt: "secret" } } }]
    });
    await expect(client.writeComposerDraft({
      sessionId: "task-b", generation: 1n, expectedRevision: 1n, change: { case: "save", value: unauthorizedFileQuote }
    }, auth(web.authKey))).rejects.toMatchObject({ code: Code.PermissionDenied });

    // Revoking authorization on task-a blocks reading task-b's draft containing task-a's quote/selection.
    allowedIds.delete("task-a");
    await expect(client.getComposerDraft({ sessionId: "task-b", generation: 1n, includeDraft: true }, auth(mobile.authKey)))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    allowedIds.add("task-a");

    // ListComposerDrafts lists only authorized active drafts and excludes unauthorized/archived/expired drafts.
    store.writeComposerDraft("task-private", 0n, web.connection.deviceId, pairedDraftBytes("task-private", create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "text", value: "private" } }]
    })));
    const listed = await client.listComposerDrafts({ includeNewComposer: true }, auth(mobile.authKey));
    expect(listed.drafts.map(d => ({ sessionId: d.sessionId, hasDraft: d.hasDraft, revision: d.revision }))).toEqual([
      { sessionId: "task-b", hasDraft: true, revision: 1n }
    ]);
    expect(listed.newComposer?.hasDraft).toBe(false);

    // SubscribeComposerDrafts streams snapshot, live save, clear, and terminates immediately on device revocation.
    const abort = new AbortController();
    const events: Array<{ case: string | undefined; sessionId?: string; hasDraft?: boolean }> = [];
    const stream = client.subscribeComposerDrafts({ includeNewComposer: true }, { ...auth(mobile.authKey), signal: abort.signal });
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    if (!first.done) {
      expect(first.value.event.case).toBe("snapshot");
      if (first.value.event.case === "snapshot") {
        expect(first.value.event.value.drafts.map(d => d.sessionId)).toEqual(["task-b"]);
      }
    }

    const nextSave = iterator.next();
    await client.writeComposerDraft({
      sessionId: "task-a", generation: 1n, expectedRevision: 0n,
      change: { case: "save", value: create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "from web" } }] }) }
    }, auth(web.authKey));
    const saveEvent = await nextSave;
    expect(saveEvent.value?.event).toMatchObject({ case: "updated", value: { sessionId: "task-a", hasDraft: true, revision: 1n } });

    const nextClear = iterator.next();
    await client.writeComposerDraft({
      sessionId: "task-a", generation: 1n, expectedRevision: 1n, change: { case: "clear", value: true }
    }, auth(web.authKey));
    const clearEvent = await nextClear;
    expect(clearEvent.value?.event).toMatchObject({ case: "updated", value: { sessionId: "task-a", hasDraft: false, revision: 2n } });

    const nextNew = iterator.next();
    await client.writeComposerDraft({
      newComposer: { serverId: "node-1" }, expectedRevision: 0n,
      change: { case: "save", value: create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: "new form" } }] }) }
    }, auth(web.authKey));
    const newEvent = await nextNew;
    expect(newEvent.value?.event).toMatchObject({ case: "newComposerUpdated", value: { hasDraft: true, revision: 1n } });

    // Revoking mobile terminates the subscription immediately with PermissionDenied.
    const afterRevoke = iterator.next();
    connections.revokeDevice(mobile.connection.deviceId);
    await expect(afterRevoke).rejects.toMatchObject({ code: Code.PermissionDenied });
    abort.abort();

    const imageScope = { sessionId: "task-a", generation: 1n, supportsImageMarks: true };
    const corners = [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.9 }];
    const marked = create(PairedComposerDraftSchema, { files: [{ name: "crop.png", mediaType: "image/png", data: Uint8Array.of(1, 2),
      annotation: { sourceName: "original.png", sourceMediaType: "image/png", sourceData: Uint8Array.of(3, 4), strokes: [
        { kind: "rect", filled: true, ink: "yellow", points: corners }, { kind: "crop", fitted: true, points: corners }
      ] } }] });
    const legacy = { ...imageScope, supportsImageMarks: false };
    await expect(client.writeComposerDraft({ ...legacy, expectedRevision: 2n, change: { case: "save", value: marked } }, auth(web.authKey)))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const invalid = create(PairedComposerDraftSchema, { files: [{ name: marked.files[0]!.name, mediaType: "image/png", data: marked.files[0]!.data, annotation: {
      sourceName: marked.files[0]!.annotation!.sourceName, sourceMediaType: marked.files[0]!.annotation!.sourceMediaType,
      sourceData: marked.files[0]!.annotation!.sourceData, strokes: [{ kind: "crop", points: corners }, { kind: "crop", points: corners }] } }] });
    await expect(client.writeComposerDraft({ ...imageScope, expectedRevision: 2n, change: { case: "save", value: invalid } }, auth(web.authKey)))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await client.writeComposerDraft({ ...imageScope, expectedRevision: 2n, change: { case: "save", value: marked } }, auth(web.authKey));
    await expect(client.getComposerDraft({ ...legacy, includeDraft: true }, auth(web.authKey))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    for (const change of [{ case: "clear", value: true }, { case: "save", value: richDraft }] as const) {
      await expect(client.writeComposerDraft({ ...legacy, expectedRevision: 3n, change }, auth(web.authKey)))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
    }
    const currentDraft = (await client.getComposerDraft({ ...imageScope, includeDraft: true }, auth(web.authKey))).state;
    expect(currentDraft).toMatchObject({ revision: 3n, supportsImageMarks: true, draft: marked });

    // 30-day TTL expiration clears stale drafts on list.
    now += 31 * 24 * 60 * 60 * 1000;
    const afterExpiry = await client.listComposerDrafts({ includeNewComposer: true }, auth(web.authKey));
    expect(afterExpiry.drafts).toEqual([]);
    expect(afterExpiry.newComposer?.hasDraft).toBe(false);
    expect(events).toEqual([]);
  } finally { store.close(); }
});

it("verifies Partner reply/todo quotes, route references, attachment patches, isolation, and legacy protection", async () => {
  const store = new OperationalStore(":memory:");
  try {
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture",
      instanceGeneration: 0, installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "proj-ordinary", backendId: "pi", displayName: "Ordinary", workspaceRoot: "/work/ordinary", managed: false, trusted: true });
    store.upsertTarget({ id: "proj-partner-home", backendId: "pi", displayName: "Partner Home", workspaceRoot: "/work/partner", managed: true, trusted: true },
      { kind: "partner_home" });
    store.upsertTarget({ id: "proj-untrusted", backendId: "pi", displayName: "Untrusted", workspaceRoot: "/work/untrusted", managed: false, trusted: false });

    store.createSession({ id: "task-ord", targetId: "proj-ordinary", backendId: "pi", title: "Ordinary", binding: { opaqueRef: "ord", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    store.createSession({ id: "task-other", targetId: "proj-ordinary", backendId: "pi", title: "Other", binding: { opaqueRef: "other", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    store.createSession({ id: "partner-canonical", targetId: "proj-partner-home", backendId: "pi", title: "Partner", binding: { opaqueRef: "p-main", generation: 2 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });

    const replyEvt = store.appendEvent({
      id: "evt-partner-1",
      backendId: "pi",
      targetId: "proj-partner-home",
      sessionId: "partner-canonical",
      generation: 2,
      traceId: "trace-partner-1",
      emittedAt: 10,
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Partner reply body" }] }
    });
    const privateEvt = store.appendEvent({
      id: "evt-partner-priv",
      backendId: "pi",
      targetId: "proj-partner-home",
      sessionId: "partner-canonical",
      generation: 2,
      traceId: "trace-partner-priv",
      emittedAt: 11,
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Private whisper" }],
        partnerPrivateOrigin: { threadId: "t1", messageId: "m1", senderPartnerId: "p2", recipientPartnerId: "partner-1", senderDisplayName: "Peer" } }
    });

    const connections = new ConnectionManager(store);
    const pair = (kind: "mobile" | "web") => {
      const device = { kind, defaultName: kind }, issue = connections.issuePairing(kind, device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: kind });
      return { headers: { authorization: `Bearer ${paired.authKey}` } };
    };
    const web = pair("web"), mobile = pair("mobile");
    const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

    let partnerLifecycle: "active" | "paused" = "active";
    let todoRevision = 3;
    let todoDeleted = false;
    const partnerStore = {
      getSessionLink: (sessionId: string) => sessionId === "partner-canonical"
        ? { partnerId: "partner-1", sessionId, role: "canonical" as const, profileVersion: 1, createdAt: 1 }
        : undefined,
      getPartner: (partnerId: string) => {
        if (partnerId !== "partner-1") throw new Error("missing");
        return {
          id: "partner-1",
          lifecycle: partnerLifecycle,
          initializationState: "ready" as const,
          pauseCleanupPending: false,
          homeTargetId: "proj-partner-home",
          canonicalSessionId: "partner-canonical",
          profileVersion: 1
        };
      }
    };
    const partnerTodos = {
      state: (partnerId: string) => ({
        version: 1 as const,
        items: partnerId === "partner-1" ? [{
          id: "todo-1",
          revision: todoRevision,
          title: "Prepare release",
          ...(todoDeleted ? { decision: { kind: "deleted" as const } } : {})
        }] : []
      })
    };

    const client = createClient(ComposerDraftService, createRouterTransport(router =>
      router.service(ComposerDraftService, composerDraftService({
        store,
        connections,
        serverId: "node-1",
        partnerStore: partnerStore as never,
        partnerTodos: partnerTodos as never,
        sessionHost: {
          ...noRuntimeResources,
          canSyncOrdinaryComposerDraft: s => s.descriptor.id === "task-ord" || s.descriptor.id === "task-other",
          canSyncPartnerComposerDraft: s => s.descriptor.id === "partner-canonical" && partnerLifecycle === "active",
          canSyncComposerDraft: s => s.descriptor.id === "task-ord" || s.descriptor.id === "task-other"
            || (s.descriptor.id === "partner-canonical" && partnerLifecycle === "active")
        }
      }))));

    // 1. Route references (session, project, workspace directory) on an ordinary task + legacy client protection.
    const routeDraft = create(PairedComposerDraftSchema, {
      spans: [
        { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
          kind: "session", targetId: "task-other", href: "#/tasks/task-other", display: "Other", serialized: "[Other](#/tasks/task-other)"
        }) } },
        { value: { case: "text", value: " " } },
        { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
          kind: "project", targetId: "proj-ordinary", href: "#/projects/proj-ordinary", display: "Ordinary", serialized: "#/projects/proj-ordinary"
        }) } },
        { value: { case: "text", value: " " } },
        { value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
          kind: "path", targetId: "proj-ordinary", relativePath: "src/app", directory: true
        }) } }
      ]
    });
    const ordScope = { sessionId: "task-ord", generation: 1n, supportsRouteReferences: true };
    await expect(client.writeComposerDraft({ ...ordScope, supportsRouteReferences: false, expectedRevision: 0n,
      change: { case: "save", value: routeDraft } }, web)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await client.writeComposerDraft({ ...ordScope, expectedRevision: 0n,
      change: { case: "save", value: routeDraft } }, web)).state?.revision).toBe(1n);
    expect((await client.getComposerDraft({ ...ordScope, includeDraft: true }, mobile)).state)
      .toMatchObject({ revision: 1n, supportsRouteReferences: true, supportsPartnerQuotes: true, draft: routeDraft });
    // Legacy client without supportsRouteReferences cannot read or overwrite/clear the saved route reference draft.
    await expect(client.getComposerDraft({ ...ordScope, supportsRouteReferences: false, includeDraft: true }, mobile))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.writeComposerDraft({ ...ordScope, supportsRouteReferences: false, expectedRevision: 1n,
      change: { case: "clear", value: true } }, mobile)).rejects.toMatchObject({ code: Code.FailedPrecondition });

    // Ordinary tasks cannot reference Partner private conversations, Partner home targets, untrusted projects, or foreign workspaces.
    for (const [label, badRef] of [
      ["partner session", create(ComposerDraftRouteReferenceSchema, { kind: "session", targetId: "partner-canonical", href: "#/tasks/partner-canonical", display: "Partner", serialized: "#/tasks/partner-canonical" })],
      ["partner home target", create(ComposerDraftRouteReferenceSchema, { kind: "project", targetId: "proj-partner-home", href: "#/projects/proj-partner-home", display: "Home", serialized: "#/projects/proj-partner-home" })],
      ["untrusted target", create(ComposerDraftRouteReferenceSchema, { kind: "project", targetId: "proj-untrusted", href: "#/projects/proj-untrusted", display: "Untrusted", serialized: "#/projects/proj-untrusted" })],
      ["foreign workspace", create(ComposerDraftRouteReferenceSchema, { kind: "path", targetId: "proj-partner-home", relativePath: "src", directory: true })]
    ] as const) {
      const bad = create(PairedComposerDraftSchema, { spans: [{ value: { case: "routeReference", value: badRef } }] });
      await expect(client.writeComposerDraft({ ...ordScope, expectedRevision: 1n, change: { case: "save", value: bad } }, web), label)
        .rejects.toMatchObject({ code: Code.PermissionDenied });
    }
    // NewComposerScope rejects workspace directory route references and Partner quotes.
    await expect(client.writeComposerDraft({
      newComposer: { serverId: "node-1" }, expectedRevision: 0n, supportsRouteReferences: true,
      change: { case: "save", value: create(PairedComposerDraftSchema, {
        spans: [{ value: { case: "routeReference", value: create(ComposerDraftRouteReferenceSchema, {
          kind: "path", targetId: "proj-ordinary", relativePath: "src", directory: true
        }) } }]
      }) }
    }, web)).rejects.toMatchObject({ code: Code.InvalidArgument });

    // 2. Partner private conversation paired draft with replyQuote + todoQuote + attachment patch.
    const partnerDraft = create(PairedComposerDraftSchema, {
      spans: [{ value: { case: "text", value: "Follow up on this" } }],
      files: [{ name: "brief.txt", mediaType: "text/plain", data: Uint8Array.of(65, 66) }],
      replyQuote: create(ComposerDraftPartnerReplyQuoteSchema, {
        generation: 2n, eventId: replyEvt.id, messageId: replyEvt.id, role: "assistant", excerpt: "Partner reply body"
      }),
      todoQuote: create(ComposerDraftPartnerTodoQuoteSchema, {
        partnerId: "partner-1", todoId: "todo-1", revision: 3n, title: "Prepare release"
      })
    });
    const partnerScope = { sessionId: "partner-canonical", generation: 2n, supportsPartnerQuotes: true };
    // Ordinary task cannot write Partner quotes.
    await expect(client.writeComposerDraft({ sessionId: "task-ord", generation: 1n, expectedRevision: 1n, supportsPartnerQuotes: true, supportsRouteReferences: true,
      change: { case: "save", value: partnerDraft } }, web)).rejects.toMatchObject({ code: Code.PermissionDenied });
    // Legacy client cannot write Partner quotes.
    await expect(client.writeComposerDraft({ ...partnerScope, supportsPartnerQuotes: false, expectedRevision: 0n,
      change: { case: "save", value: partnerDraft } }, web)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    // Whisper/private origin messages cannot be quoted in public Partner replies.
    const privateQuoteDraft = create(PairedComposerDraftSchema, {
      replyQuote: create(ComposerDraftPartnerReplyQuoteSchema, {
        generation: 2n, eventId: privateEvt.id, messageId: privateEvt.id, role: "assistant", excerpt: "Private whisper"
      })
    });
    await expect(client.writeComposerDraft({ ...partnerScope, expectedRevision: 0n,
      change: { case: "save", value: privateQuoteDraft } }, web)).rejects.toMatchObject({ code: Code.FailedPrecondition });

    // Save + read + patch preserving attachment via previousIndex and both Partner quotes.
    expect((await client.writeComposerDraft({ ...partnerScope, expectedRevision: 0n,
      change: { case: "save", value: partnerDraft } }, web)).state?.revision).toBe(1n);
    const head = (await client.getComposerDraft({ ...partnerScope, includeDraft: false, includeFileDigests: true }, mobile)).state!;
    expect(head.fileDigests).toHaveLength(1);
    const updatedPartnerDraft = create(PairedComposerDraftSchema, {
      ...partnerDraft,
      spans: [create(ComposerDraftSpanSchema, { value: { case: "text", value: "Updated follow up" } })]
    });
    const expectedDigest = sha256(pairedDraftBytes("partner-canonical", updatedPartnerDraft));
    const patch = pairedDraftPatch(updatedPartnerDraft, expectedDigest, head.fileDigests, sha256);
    expect(patch).toBeDefined();
    expect((await client.writeComposerDraft({ ...partnerScope, expectedRevision: 1n,
      change: { case: "patch", value: patch! } }, mobile)).state?.revision).toBe(2n);
    expect((await client.getComposerDraft({ ...partnerScope, includeDraft: true }, web)).state?.draft).toEqual(updatedPartnerDraft);

    // Legacy client without supportsPartnerQuotes cannot read or clear the Partner draft.
    await expect(client.getComposerDraft({ ...partnerScope, supportsPartnerQuotes: false, includeDraft: true }, web))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.writeComposerDraft({ ...partnerScope, supportsPartnerQuotes: false, expectedRevision: 2n,
      change: { case: "clear", value: true } }, web)).rejects.toMatchObject({ code: Code.FailedPrecondition });

    // Stale Todo revision or deleted Todo fails precondition on read; pausing Partner denies access; clear still succeeds when active.
    todoRevision = 4;
    await expect(client.getComposerDraft({ ...partnerScope, includeDraft: true }, web))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    todoRevision = 3;
    todoDeleted = true;
    await expect(client.getComposerDraft({ ...partnerScope, includeDraft: true }, web))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    todoDeleted = false;
    partnerLifecycle = "paused";
    await expect(client.getComposerDraft({ ...partnerScope, includeDraft: true }, web))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    partnerLifecycle = "active";
    expect((await client.writeComposerDraft({ ...partnerScope, expectedRevision: 2n,
      change: { case: "clear", value: true } }, web)).state?.revision).toBe(3n);
  } finally { store.close(); }
});
