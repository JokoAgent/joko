import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { create, fromBinary, ScalarType, toBinary } from "@bufbuild/protobuf";

import * as contract from "../dist/index.js";

test("checks browser route ownership across the app entry and fragment without guessing", () => {
  const source = (entry, fragment) => contract.parseAppRouteSource(new URLSearchParams(entry), new URLSearchParams(fragment));
  assert.deepEqual(source("view=list", "event=e&message=m"), {});
  assert.deepEqual(source("server=node%201", "profile=mine"), { profileId: "mine", serverId: "node 1" });
  for (const [entry, route] of [["profile=mine", "profile=mine"], ["profile=other", "profile=mine"],
    ["server=node", "server=peer"], ["", "server=bad%FF"], ["", "profile="], ["profile=%00", ""],
    ["", "profile=one&profile=two"], ["server=" + "a".repeat(257), ""]]) {
    assert.equal(source(entry, route), undefined);
  }
});

test("project addresses bind the exact node and never add another conversation authority", () => {
  const identity = { projectId: "p/一 (ops)'", serverId: "node A" };
  const href = contract.buildPublicProjectLink(identity);
  assert.equal(href, "joko://project/p%2F%E4%B8%80%20%28ops%29%27?server=node%20A");
  assert.deepEqual(contract.parsePublicProjectLink(href), identity);
  assert.equal(contract.parseConversationLink(href), undefined);
  const target = "joko://project/p?server=node";
  assert.ok(contract.isValidPairedDraftRouteReferenceHref("project", "p", target));
  assert.equal(contract.isValidPairedDraftRouteReferenceHref("session", "p", target), false);
  assert.equal(contract.isValidPairedDraftRouteReferenceHref("project", "q", target), false);
  for (const bad of [target + "&profile=user", target + "&server=node", target + "&auth=secret", target + "#",
    target + "&message=m", target + "%FF", "joko://project/p", "joko://project/p?server=", "joko://project/..?server=node",
    "joko://project/%2e?server=node", "joko://project/%zz?server=node", "joko://u@project/p?server=node",
    "joko://project/p/q?server=node", target + "%0A", target + "a".repeat(256)]) {
    assert.equal(contract.parsePublicProjectLink(bad), undefined);
    assert.equal(contract.isValidPairedDraftRouteReferenceHref("project", "p", bad), false);
  }
  for (const projectId of ["", ".", "..", "p ", "p".repeat(257)]) assert.throws(() => contract.buildPublicProjectLink({ ...identity, projectId }));
});

test("copies the public task on its node across installations with distinct saved profiles", () => {
  const input = { sessionId: "report / 一", serverId: "node A", messageId: "m/1", messageEventId: "e:2" };
  const address = contract.buildPublicTaskLink(input);
  assert.equal(address, "joko://task/report%20%2F%20%E4%B8%80?message=m%2F1&event=e%3A2&server=node%20A");
  const link = contract.parseConversationLink(address);
  assert.deepEqual(link, { kind: "session", ...input });
  for (const profileId of ["desktop", "phone"]) {
    assert.equal(contract.taskLinkSourceProfileId([{ profileId, serverId: input.serverId }], undefined, link.profileId, link.serverId), profileId);
  }
  assert.equal(contract.taskLinkSourceProfileId([{ profileId: "phone", serverId: "elsewhere" }], "phone", undefined, link.serverId), undefined);
  for (const invalid of [{ ...input, messageId: undefined }, { ...input, serverId: "" },
    { ...input, sessionId: ".." }, { ...input, messageId: "x\n" }]) assert.throws(() => contract.buildPublicTaskLink(invalid));
});

test("only an addressed owner task may hydrate whole messages and only plain tasks pair as route chips", () => {
  const owner = { profileId: "profile", serverId: "node", sessionId: "task" };
  const task = "joko://task/task";
  const message = task + "?message=m&event=e";
  for (const suffix of ["&server=node", "&profile=profile", "&profile=profile&server=node"]) {
    assert.deepEqual(contract.ownedTaskMessageReference(message + suffix, owner),
      { sourceSessionId: "task", messageId: "m", eventId: "e" });
  }
  for (const other of [message, message + "&server=other", message + "&server=node&profile=other",
    message.replace("task/task", "task/sibling") + "&server=node", task + "?server=node&message=m"]) {
    assert.equal(contract.ownedTaskMessageReference(other, owner), undefined);
    assert.equal(contract.isValidPairedDraftRouteReferenceHref("session", "task", other), false);
  }
  assert.equal(contract.isValidPairedDraftRouteReferenceHref("session", "task", task + "?server=node"), true);
  assert.equal(contract.isValidPairedDraftRouteReferenceHref("session", "sibling", task), false);
  assert.equal(contract.isValidPairedDraftRouteReferenceHref("session", "task", task + "?token=hidden"), false);
  assert.equal(contract.isValidPairedDraftRouteReferenceHref("project", "task", task), false);
});

test("paired Worker opens preserve the explicit directory review without downgrading an older command", () => {
  const project = { serverId: "execution", targetId: "project", targetRevision: { value: 3n }, backendId: "pi",
    backendGeneration: 7n, providerId: "provider", modelId: "model" };
  const directory = "/project/review", fingerprint = "sha256:" + "a".repeat(64);
  const query = create(contract.ListCollaborationExecutionTargetsRequestSchema, { device: { targetDeviceId: "computer" },
    directory: { project, workingDirectory: directory } });
  const read = fromBinary(contract.ListCollaborationExecutionTargetsRequestSchema,
    toBinary(contract.ListCollaborationExecutionTargetsRequestSchema, query));
  assert.deepEqual(read.directory, query.directory);
  const command = (path, identity) => {
    const request = create(contract.ManagePairedWorkerRequestSchema, {
      command: contract.pairedWorkerOpenCommand({ project, label: "Reviewer" }, path, identity)
    });
    return fromBinary(contract.ManagePairedWorkerRequestSchema, toBinary(contract.ManagePairedWorkerRequestSchema, request)).command;
  };
  assert.equal(command().case, "open");
  const previous = command(directory);
  assert.equal(previous.case, "openInDirectory");
  assert.equal(previous.value.workingDirectory, directory);
  assert.equal(previous.value.reviewedDirectory, undefined);
  const reviewed = command(directory, fingerprint);
  assert.equal(reviewed.case, "openInDirectory");
  assert.equal(reviewed.value.workingDirectory, "");
  assert.equal(reviewed.value.reviewedDirectory.workingDirectory, directory);
  assert.equal(reviewed.value.reviewedDirectory.fingerprint, fingerprint);
  assert.throws(() => command(undefined, fingerprint));
  assert.throws(() => command(directory, "unconfirmed"));
});

test("sampling interruption status carries only a bounded exact received item identity", () => {
  const prefix = "codex_sampling_interrupted:";
  for (const id of ["native-item-A", "opaque:/item % identity", "x".repeat(512)]) {
    const status = create(contract.StatusStreamEventSchema, { statusId: `${prefix}${id}`, terminal: true });
    assert.equal(contract.codexSamplingInterruptedMessageId(status), id);
    assert.equal(contract.codexSamplingInterruptedMessageId({ ...status, terminal: false }), undefined);
  }
  for (const statusId of ["ordinary-status", prefix, `${prefix}${"x".repeat(513)}`, `${prefix}A\nB`, `${prefix}A\u0000B`]) {
    assert.equal(contract.codexSamplingInterruptedMessageId({ statusId, terminal: true }), undefined);
  }
});

test("Viewer owners retain a selected WebRTC transport and require its trusted endpoint pin", () => {
  const owner = { profileId: "rtc", serverId: "node", deviceId: "device", origin: "https://node.example",
    connectionGeneration: 1, transportKind: "webrtc", endpointPublicKey: `ed25519:${"a".repeat(64)}` };
  assert.deepEqual(contract.parseDesktopRemoteDesktopViewerOwner(owner), owner);
  assert.equal(contract.sameDesktopRemoteDesktopViewerOwner(owner, { ...owner, transportKind: "https" }), false);
  assert.throws(() => contract.parseDesktopRemoteDesktopViewerOwner({ ...owner, endpointPublicKey: undefined }));
  assert.throws(() => contract.parseDesktopRemoteDesktopViewerOwner({ ...owner, endpointTransport: { kind: "webrtc" } }));
});

test("Runtime command input modes preserve explicit text and selected Resource semantics without private metadata", () => {
  assert.equal(contract.RuntimeCommandInputMode.UNSPECIFIED, 0);
  assert.equal(create(contract.RuntimeCommandSchema).inputMode, contract.RuntimeCommandInputMode.UNSPECIFIED);
  assert.equal(contract.RuntimeCommandSchema.fields.find(field => field.name === "input_mode").number, 8);
  assert.equal(contract.RuntimeCommandSchema.fields.find(field => field.name === "skill_creator_revision").number, 10);
  assert.equal(create(contract.RuntimeCommandSchema).skillCreatorRevision, undefined);
  for (const inputMode of [contract.RuntimeCommandInputMode.TEXT, contract.RuntimeCommandInputMode.RESOURCE_MENTION]) {
    const command = create(contract.RuntimeCommandSchema, { name: "report", resourceId: "opaque-resource", loaded: true, inputMode });
    assert.deepEqual(fromBinary(contract.RuntimeCommandSchema, toBinary(contract.RuntimeCommandSchema, command)), command);
  }
  assert.deepEqual([...fieldNames(contract.RuntimeCommandSchema)], ["command_id", "name", "description", "source", "resource_id", "loaded", "session_id", "input_mode", "builtin_skill", "skill_creator_revision", "extension_resource"]);
  const owner = field(contract.RuntimeCommandSchema, "extension_resource");
  assert.equal(owner.number, 11);
  assert.equal(owner.message, contract.RuntimeCommandExtensionResourceSchema);
  assert.deepEqual(fields(owner.message).map(({ name, number, scalar }) => [name, number, scalar]), [
    ["discovered_revision", 1, ScalarType.STRING],
    ["resource_version", 2, ScalarType.UINT64],
    ["session_generation", 3, ScalarType.UINT64],
  ]);
  assert.equal(roundTrip(contract.RuntimeCommandSchema, {}).extensionResource, undefined);
  const command = create(contract.RuntimeCommandSchema, {
    name: "report", source: contract.RuntimeCommandSource.EXTENSION, loaded: true,
    resourceId: "opaque-resource", inputMode: contract.RuntimeCommandInputMode.TEXT,
    extensionResource: { discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: 9007199254740993n, sessionGeneration: 7n },
  });
  assert.deepEqual(roundTrip(contract.RuntimeCommandSchema, command), command);
});

test("the optional shortcut title is display-only and travels separately from the combined label", () => {
  const shortcut = contract.ExtensionCardTaskShortcutSchema;
  assert.equal(field(shortcut, "title").number, 8);
  assert.equal(field(shortcut, "title").scalar, ScalarType.STRING);
  assert.equal(roundTrip(shortcut, {}).title, undefined);
  const item = create(shortcut, { label: "Play · Night · Map", title: "Night · Map" });
  assert.deepEqual(roundTrip(shortcut, item), item);
  assert.deepEqual([...fieldNames(contract.ExtensionCardServiceDispatchTaskShortcutRequestSchema)],
    ["session_id", "card_id", "action_id", "revision", "supports_preview"]);
});

test("extension catalogs preserve the requested session generation, display dates and first recent position", () => {
  const generation = field(contract.ListExtensionsRequestSchema, "expected_session_generation");
  assert.equal(generation.number, 8);
  assert.equal(generation.scalar, ScalarType.UINT64);
  assert.equal(roundTrip(contract.ListExtensionsRequestSchema, {}).expectedSessionGeneration, undefined);
  const request = { sessionId: "task", expectedSessionGeneration: 9007199254740993n };
  assert.deepEqual(roundTrip(contract.ListExtensionsRequestSchema, request), create(contract.ListExtensionsRequestSchema, request));
  const catalog = contract.ExtensionCatalogEntrySchema;
  for (const [name, number] of [["added_at", 30], ["package_updated_at", 32]]) {
    assert.equal(field(catalog, name).number, number);
    assert.equal(field(catalog, name).message.typeName, "google.protobuf.Timestamp");
  }
  assert.equal(field(catalog, "recent_index").number, 31);
  assert.equal(field(catalog, "recent_index").scalar, ScalarType.UINT32);
  assert.equal(roundTrip(catalog, {}).recentIndex, undefined);
  assert.equal(field(catalog, "pending_recommendation").number, 33);
  assert.equal(field(catalog, "pending_recommendation").scalar, ScalarType.BOOL);
  assert.equal(roundTrip(catalog, {}).pendingRecommendation, false);
  const entry = create(catalog, { recentIndex: 0, addedAt: { seconds: 100n }, packageUpdatedAt: { seconds: 200n },
    pendingRecommendation: true });
  assert.deepEqual(roundTrip(catalog, entry), entry);

  const use = field(contract.OperationMutationSchema, "record_extension_suggestion_use");
  assert.equal(use.number, 252);
  assert.equal(use.message, contract.RecordExtensionSuggestionUseMutationSchema);
  assert.deepEqual(fields(use.message).map(({ name, number }) => [name, number]), [["extension_id", 1], ["expected_revision", 2]]);
  assert.equal(field(use.message, "extension_id").scalar, ScalarType.STRING);
  assert.equal(field(use.message, "expected_revision").message, contract.RevisionSchema);
  const mutation = create(contract.OperationMutationSchema, {
    payload: { case: "recordExtensionSuggestionUse", value: { extensionId: "report", expectedRevision: { value: 17n } } },
  });
  assert.deepEqual(roundTrip(contract.OperationMutationSchema, mutation), mutation);
});

test("Model working context and declared metadata preserve strict optional presence and exact route CAS", () => {
  for (const name of ["getModelWorkingContext", "setModelWorkingContext", "resetModelWorkingContext"]) assert.ok(methodNames(contract.BackendService).has(name));
  const target = { backendId: "one", providerId: "provider", modelId: "model-one" };
  const value = create(contract.SetModelWorkingContextRequestSchema, { target, relatedTargets: [{ ...target, backendId: "two", modelId: "model-two" }],
    operationId: "edit", expectedRevision: { value: 17n }, expectedSourceRevision: "source-exact", contextWindowTokens: 256000n });
  assert.deepEqual(fromBinary(contract.SetModelWorkingContextRequestSchema, toBinary(contract.SetModelWorkingContextRequestSchema, value)), value);
  assert.equal(roundTrip(contract.SetModelWorkingContextRequestSchema, { target }).contextWindowTokens, undefined);
  const metadata = roundTrip(contract.ModelDescriptorSchema, { defaultEffort: "high", description: "Native", declaredSupportsImages: false,
    declaredSupportsFastMode: false, declaredModalities: { input: { values: [] } }, contextWindowSource: "estimated" });
  assert.equal(metadata.declaredSupportsImages, false); assert.equal(metadata.declaredSupportsFastMode, false);
  assert.deepEqual(metadata.declaredModalities.input.values, []); assert.equal(metadata.declaredModalities.output, undefined);
  assert.equal(roundTrip(contract.ModelDescriptorSchema, {}).declaredModalities, undefined);
});

test("Managed repository runtime contracts preserve exact sources, transfers, capabilities and one context transaction", () => {
  assert.deepEqual([...methodNames(contract.ManagedModelRuntimeService)], [
    "ensureManagedModelRuntimeProvider", "stopManagedModelRuntime", "restartManagedModelRuntime", "listManagedModelRepositoryFiles",
    "downloadManagedRepositoryModel", "controlManagedRepositoryDownload", "getManagedModelContext", "setManagedModelContext", "resetManagedModelContext",
    "listManagedModelRuntimes", "getManagedModelRuntime", "startManagedModelRuntime", "installManagedModelRuntime", "cancelManagedModelRuntimeInstall",
    "pullManagedModel", "pauseManagedModelPull", "resumeManagedModelPull", "cancelManagedModelPull", "deleteManagedModel", "getManagedModelPreflight"
  ]);
  const source = { repository: "Owner/Model-GGUF", file: "nested/Model-Q4.gguf" };
  const primary = { backendId: "backend-a", providerId: "managed-provider", modelId: "model-exact", repositoryModel: source };
  const value = create(contract.SetManagedModelContextRequestSchema, { runtimeId: "llama-cpp", target: primary,
    relatedTargets: [{ ...primary, backendId: "backend-b" }], contextWindowTokens: 262144n });
  assert.deepEqual(fromBinary(contract.SetManagedModelContextRequestSchema, toBinary(contract.SetManagedModelContextRequestSchema, value)), value);
  const transfer = create(contract.ControlManagedRepositoryDownloadRequestSchema, { runtimeId: "llama-cpp", repositoryModel: source,
    transferId: "transfer-exact", action: contract.ManagedRepositoryDownloadAction.PAUSE });
  assert.deepEqual(fromBinary(contract.ControlManagedRepositoryDownloadRequestSchema, toBinary(contract.ControlManagedRepositoryDownloadRequestSchema, transfer)), transfer);
  assert.deepEqual([...fieldNames(contract.ManagedModelRepositoryFileSchema)], ["file", "size_bytes"]);
});

test("Device name contracts preserve manual presence and typed self sources", () => {
  const roundTrip = (schema, value) => fromBinary(schema, toBinary(schema, create(schema, value)));
  const plain = roundTrip(contract.DeviceSchema, { deviceId: "phone", displayName: "Native phone", defaultDisplayName: "Native phone" });
  assert.equal(plain.manualDisplayName, undefined);
  const manual = roundTrip(contract.DeviceSchema, { ...plain, manualDisplayName: "Native phone" });
  assert.equal(manual.manualDisplayName, "Native phone");
  const source = { defaultDisplayName: "Current native phone" };
  for (const schema of [contract.BeginPairingRequestSchema, contract.CompletePairingRequestSchema, contract.DevicePeerAgentHelloSchema]) {
    assert.equal(roundTrip(schema, { deviceNameSource: source }).deviceNameSource.defaultDisplayName, source.defaultDisplayName);
  }
  assert.equal(roundTrip(contract.GetSnapshotRequestSchema, { currentDeviceNameSource: source }).currentDeviceNameSource.defaultDisplayName,
    source.defaultDisplayName);
  assert.equal(roundTrip(contract.OperationMutationSchema, { payload: { case: "resetDeviceName", value: { deviceId: "phone" } } })
    .payload.value.deviceId, "phone");
});

test("binary text previews preserve BOM content and exact UTF-8 byte windows", () => {
  for (const text of ["\uFEFFfirst\r\nfocus line — 文本\r\n", "\uFEFF\uFEFF😀\n", "plain\n"]) {
    const byteSize = BigInt(new TextEncoder().encode(text).byteLength);
    const preview = create(contract.TextFilePreviewSchema, { utf8Text: text, endByte: byteSize });
    const decoded = fromBinary(contract.TextFilePreviewSchema, toBinary(contract.TextFilePreviewSchema, preview));
    assert.equal(decoded.utf8Text, text);
    assert.equal(BigInt(new TextEncoder().encode(decoded.utf8Text).byteLength), decoded.endByte);
  }
  assert.throws(() => fromBinary(contract.TextFilePreviewSchema, Uint8Array.of(0x0a, 2, 0xc3, 0x28)));
});

function fields(schema) {
  return [...schema.fields];
}

function field(schema, name) {
  const result = fields(schema).find((candidate) => candidate.name === name);
  assert.ok(result, `${schema.typeName}.${name} is missing`);
  return result;
}

function fieldNames(schema) {
  return new Set(fields(schema).map((candidate) => candidate.name));
}

function methodNames(service) {
  return new Set([...service.methods].map((method) => method.localName));
}

function assertNoFields(schemas, names) {
  for (const schema of schemas) {
    const actual = fieldNames(schema);
    for (const name of names) {
      assert.equal(actual.has(name), false, `${schema.typeName} must not expose ${name}`);
    }
  }
}

function oneofMembers(schema, name) {
  assert.ok(schema.oneofs?.some((oneof) => oneof.name === name), `${schema.typeName}.${name} is missing`);
  return fields(schema)
    .filter((candidate) => candidate.oneof?.name === name)
    .map((candidate) => candidate.name);
}

function roundTrip(schema, value) {
  return fromBinary(schema, toBinary(schema, create(schema, value)));
}

test("the browser-safe root and Node-only bootstrap remain separate entry points", async () => {
  const rootEntry = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(rootEntry, /desktop-bootstrap/u);
  assert.doesNotMatch(rootEntry, /node:/u);
  assert.equal("DesktopBootstrapGrant" in contract, false);

  const bootstrap = await import("../dist/desktop-bootstrap.js");
  assert.equal(typeof bootstrap.DesktopBootstrapGrant, "function");
  assert.equal(typeof bootstrap.createDesktopBootstrapRequest, "function");
});

test("machine-facing capability identifiers remain exact and globally unique", () => {
  const expected = {
    sessionDiscovery: "session.discovery",
    sessionCatalog: "session.catalog",
    sessionMessageDelete: "session.message_delete",
    sessionReset: "session.reset",
    reviewIsolated: "review.isolated",
    voiceInput: "input.voice",
    inputImageMetadata: "input.image_metadata",
    backgroundTasks: "background.tasks",
    backgroundTasksCancel: "background.tasks.cancel",
    subagentsList: "subagents.list",
    subagentsDetail: "subagents.detail",
    subagentsTranscript: "subagents.transcript",
    subagentsStop: "subagents.stop",
    subagentsSteer: "subagents.steer",
    subagentsFollowUp: "subagents.follow_up",
    subagentsResume: "subagents.resume",
    remoteHostCatalog: "remote_host.catalog",
    remoteHostManagement: "remote_host.management",
    remoteHostConnectionControl: "remote_host.connection_control",
    remoteHostConnectionTest: "remote_host.connection_test",
    remoteHostTrustReset: "remote_host.trust_reset",
    remoteHostBackendRuntimeSetup: "remote_host.backend_runtime_setup",
    workspaceFilesWatch: "workspace.files.watch",
    workspaceFilesWrite: "workspace.files.write",
    workspaceGeneratedFiles: "workspace.generated_files",
    workspaceDiffSources: "workspace.diff.sources",
    workspaceDiffImagePreview: "workspace.diff.image_preview",
    workspaceDiffCommit: "workspace.diff.commit",
    workspaceDiffPush: "workspace.diff.push",
    toolAndroid: "tool.android"
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(contract.capabilityNames[name], value, name);
  }
  const values = Object.values(contract.capabilityNames);
  assert.equal(new Set(values).size, values.length, "capability identifiers must be unique");
});

test("Backend and native-session discovery surfaces stay capability-neutral", () => {
  assertNoFields([contract.BackendDescriptorSchema], [
    "adapter_kind", "backend_kind", "executable", "process_id", "transport_kind"
  ]);
  assert.equal(methodNames(contract.SessionService).has("discoverNativeSessions"), true);
  assert.equal(methodNames(contract.SessionService).has("scanNativeSessionCatalog"), true);
  assert.equal(methodNames(contract.PiService).has("listNativeSessions"), false);
  assertNoFields([contract.NativeSessionCandidateSchema, contract.NativeSessionCatalogEntrySchema], [
    "backend_id", "adapter_kind", "runtime_kind"
  ]);
});

test("Objective service exposes one fenced Session workload surface", () => {
  assert.deepEqual(
    [...contract.ObjectiveService.methods].map((method) => [
      method.localName, method.methodKind, method.output.typeName
    ]),
    [
      ["getObjective", "unary", "joko.v1.GetObjectiveResponse"],
      ["watchObjective", "server_streaming", "joko.v1.WatchObjectiveResponse"],
      ["setObjective", "unary", "joko.v1.SetObjectiveResponse"],
      ["updateObjective", "unary", "joko.v1.UpdateObjectiveResponse"],
      ["pauseObjective", "unary", "joko.v1.PauseObjectiveResponse"],
      ["resumeObjective", "unary", "joko.v1.ResumeObjectiveResponse"],
      ["clearObjective", "unary", "joko.v1.ClearObjectiveResponse"]
    ]
  );
  assert.equal("ObjectiveMutationResponseSchema" in contract, false);

  const usageResetAt = field(contract.ObjectiveSchema, "usage_reset_at");
  assert.equal(usageResetAt.number, 17);
  assert.equal(usageResetAt.proto.proto3Optional, true);
  assert.equal(usageResetAt.message.typeName, "google.protobuf.Timestamp");
  assert.equal(roundTrip(contract.ObjectiveSchema, {
    sessionId: "session-1",
    usageResetAt: { seconds: 9_007_199_254n, nanos: 123_000_000 }
  }).usageResetAt.seconds, 9_007_199_254n);

  assert.deepEqual(oneofMembers(contract.UpdateObjectiveRequestSchema, "token_budget_update"), [
    "token_budget", "clear_token_budget"
  ]);
  assert.deepEqual(oneofMembers(contract.UpdateObjectiveRequestSchema, "maximum_turns_update"), [
    "maximum_turns", "clear_maximum_turns"
  ]);
  assert.deepEqual(oneofMembers(contract.UpdateObjectiveRequestSchema, "no_progress_turn_limit_update"), [
    "no_progress_turn_limit", "clear_no_progress_turn_limit"
  ]);
  assertNoFields([contract.ObjectiveSchema], [
    "pending_operation_id", "pending_attempt_id", "pending_owner_generation", "dispatch_rejections"
  ]);
});

test("remote-host requests derive owner identity from authentication", () => {
  const requests = [
    contract.GetRemoteHostCapabilitiesRequestSchema,
    contract.ListRemoteHostsRequestSchema,
    contract.GetRemoteHostRequestSchema,
    contract.WatchRemoteHostsRequestSchema,
    contract.RefreshRemoteHostCatalogRequestSchema,
    contract.CreateRemoteHostRequestSchema,
    contract.UpdateRemoteHostRequestSchema,
    contract.DeleteRemoteHostRequestSchema,
    contract.ConnectRemoteHostRequestSchema,
    contract.DisconnectRemoteHostRequestSchema,
    contract.TestRemoteHostConnectionRequestSchema,
    contract.ClearRemoteHostTrustRequestSchema,
    contract.ProbeRemoteBackendRuntimeRequestSchema,
    contract.InstallRemoteBackendRuntimeRequestSchema,
    contract.UninstallRemoteBackendRuntimeRequestSchema
  ];
  for (const schema of requests) {
    assert.equal(fieldNames(schema).has("target_id"), true, `${schema.typeName} must be target-scoped`);
  }
  assertNoFields(requests, ["owner_id", "backend_id"]);
});

test("portable import keeps its password outside durable drafts and results", () => {
  assert.equal(field(contract.ExportPortableSessionRequestSchema, "password").proto.proto3Optional, true);
  assertNoFields([
    contract.PortableSessionImportDraftSchema,
    contract.PortableSessionImportPreviewSchema,
    contract.PortableSessionImportResultSchema,
    contract.CommitPortableSessionImportRequestSchema,
    contract.CommitPortableSessionImportResponseSchema
  ], ["password", "password_hash", "password_digest"]);
});

test("Review evidence projections expose digests rather than private content", () => {
  assertNoFields([
    contract.ReviewEvidenceSummarySchema,
    contract.ReviewSourceRevisionSchema
  ], [
    "absolute_path", "relative_path", "body", "content", "blob", "credential",
    "credential_reference_id", "raw_payload"
  ]);
});

test("remote-host public projections exclude raw authority and private diagnostics", () => {
  assertNoFields([
    contract.RemoteHostSchema,
    contract.RemoteHostTrustPinSchema,
    contract.RemoteHostStatusSnapshotSchema,
    contract.RemoteHostFailureSchema,
    contract.RemoteHostCatalogSnapshotSchema,
    contract.RemoteHostChangeSchema,
    contract.RemoteHostConnectionTestResultSchema,
    contract.RemoteBackendRuntimeSchema,
    contract.RemoteBackendRuntimeFailureSchema,
    contract.InstallRemoteBackendRuntimeResponseSchema
  ], [
    "owner_id", "backend_id", "credential_value", "password", "private_key", "private_path",
    "raw_error", "error_message", "raw_command", "command", "presented_key", "key_bytes",
    "details", "message"
  ]);
});

test("paired task selection is typed, keeps earlier delivery tags and never forwards controller credentials", () => {
  const request = contract.TaskControlPeerRequestSchema;
  const receipt = contract.TaskControlPeerReceiptSchema;
  assert.equal(field(request, "send_message").number, 14);
  assert.equal(field(request, "list_models").number, 15);
  assert.equal(field(contract.TaskControlPeerModelQuerySchema, "include_directory").number, 4);
  assert.equal(field(contract.TaskControlPeerModelChoiceSchema, "member_indices").number, 12);
  assert.deepEqual(fieldNames(contract.TaskControlPeerModelMemberSchema), new Set(["route", "engine", "source"]));
  const route = { backendId: "pi", providerId: "local", modelId: "example" };
  const directory = create(receipt, { result: { case: "models", value: { total: 1, appDefault: route,
    members: [{ route, engine: "pi", source: "Local" }],
    choices: [{ selection: { case: "groupId", value: "group" }, memberIndices: [0], membersIncomplete: true }]
  } } });
  assert.deepEqual(fromBinary(receipt, toBinary(receipt, directory)), directory);
  assert.equal(field(request, "create_task").number, 16);
  assert.equal(field(request, "list_projects").number, 17);
  assert.equal(field(receipt, "projects").number, 15);
  assert.deepEqual(fieldNames(contract.TaskControlPeerProjectSchema), new Set([
    "path", "directory_name", "alias", "hidden", "exists", "last_used_at_ms", "trusted"
  ]));
  const projects = create(receipt, { result: { case: "projects", value: { total: 1, rootInferred: true, projectsRoot: "/projects",
    projects: [{ path: "/projects/empty", directoryName: "empty", hidden: true, exists: true, lastUsedAtMs: 42n }] } } });
  assert.deepEqual(fromBinary(receipt, toBinary(receipt, projects)), projects);
  assert.equal(field(receipt, "message_reply_token").number, 12);
  assert.equal(field(receipt, "models").number, 13);
  assert.equal(field(receipt, "created").number, 14);
  assert.deepEqual(fieldNames(contract.TaskControlPeerCreateSchema), new Set(["task", "delivery"]));
  assert.deepEqual(fieldNames(contract.TaskControlPeerNewTaskSchema), new Set([
    "nonce", "working_directory", "title", "use_worktree", "direct", "group_id", "effort", "fast_mode", "ultrafast",
    "base_ref", "preferred_base"
  ]));
  assert.equal(field(contract.TaskControlPeerNewTaskSchema, "base_ref").number, 10);
  assert.equal(field(contract.TaskControlPeerCreatedSchema, "worktree_base_ref").number, 8);
  assert.equal(field(contract.TaskControlPeerCreatedSchema, "worktree_base_fetched").number, 9);
  assert.equal(contract.TaskControlPeerFailure.WORKTREE_UNAVAILABLE, 16);
  const message = create(request, { requestId: "request", sessionId: "new", change: { case: "createTask", value: {
    task: { nonce: "owner", workingDirectory: "/project", useWorktree: true,
      worktreeSource: { case: "baseRef", value: "origin/release" }, selection: { case: "direct", value: {
      backendId: "backend", providerId: "provider", modelId: "model"
    } }, speed: { case: "fastMode", value: false } },
    delivery: { ownerScope: "scope", senderSessionId: "sender", messageDigest: "digest", action: { case: "prepare", value: true } }
  } } });
  assert.deepEqual(fromBinary(request, toBinary(request, message)), message);
  const task = create(contract.TaskControlPeerCreatedSchema, {
    worktreePath: "/checkout", worktreeBaseRef: "refs/remotes/origin/release", worktreeBaseFetched: false
  });
  assert.deepEqual(fromBinary(contract.TaskControlPeerCreatedSchema, toBinary(contract.TaskControlPeerCreatedSchema, task)), task);
});

test("device-peer contracts fence exact authority and keep workspace locations disjoint", () => {
  const methods = [...contract.DevicePeerService.methods];
  assert.deepEqual(methods.map((method) => [method.localName, method.methodKind]), [
    ["listDevicePeers", "unary"],
    ["listDevicePeerRecentDirectories", "unary"],
    ["listDevicePeerDirectories", "unary"],
    ["inspectDevicePeerDirectory", "unary"],
    ["listDevicePeerWakeTargets", "unary"],
    ["wakeDevicePeer", "unary"],
    ["readDevicePeerWake", "unary"],
    ["readLocalMachineTaskCount", "unary"],
    ["openDevicePeerAgentRoute", "bidi_streaming"],
    ["openDevicePeerAgentCommandRoute", "server_streaming"],
    ["publishDevicePeerAgentRoute", "client_streaming"],
    ["forwardTaskReply", "unary"]
  ]);
  assert.deepEqual([...fieldNames(contract.ForwardTaskReplyRequestSchema)], [
    "request_id", "route_generation", "reply_token", "sender_session_id", "sender_queue_item_id",
    "target_session_id", "message_digest", "deliver"
  ]);
  assert.deepEqual([...fieldNames(contract.ForwardTaskReplyResponseSchema)], [
    "request_id", "message_token", "queued_message", "failure"
  ]);
  assert.deepEqual(oneofMembers(contract.ForwardTaskReplyRequestSchema, "action"), ["message_digest", "deliver"]);
  assert.deepEqual(oneofMembers(contract.ForwardTaskReplyResponseSchema, "result"), ["message_token", "queued_message", "failure"]);
  for (const request of [contract.WakeDevicePeerRequestSchema, contract.ReadDevicePeerWakeRequestSchema]) {
    assert.deepEqual([...fieldNames(request)], ["target_device_id", "request_id"]);
  }
  assert.deepEqual([...fieldNames(contract.ReadDevicePeerWakeResponseSchema)], ["receipt"]);
  assert.equal(contract.ReadDevicePeerWakeResponseSchema.fields[0].message, contract.WakeDevicePeerResponseSchema);
  assert.equal(fields(contract.ReadLocalMachineTaskCountRequestSchema).length, 0);
  assert.deepEqual([...fieldNames(contract.ReadLocalMachineTaskCountResponseSchema)], ["running_tasks", "next_scheduled_run_at"]);
  assert.equal(contract.ReadLocalMachineTaskCountResponseSchema.fields[1].message.typeName, "google.protobuf.Timestamp");

  assert.deepEqual(oneofMembers(contract.WorkspaceLocationSchema, "kind"), [
    "service_node", "ssh_host", "device_peer"
  ]);
  assert.equal(fields(contract.ServiceNodeWorkspaceLocationSchema).length, 0);
  assert.deepEqual([...fieldNames(contract.SshHostWorkspaceLocationSchema)], [
    "host_target_id", "host_id", "workspace_root_display"
  ]);
  assert.deepEqual([...fieldNames(contract.DevicePeerWorkspaceLocationSchema)], [
    "controller_device_id", "target_device_id", "workspace_root_display"
  ]);
  assert.equal("RemoteWorkspaceBindingSchema" in contract, false);
  for (const schema of [contract.TargetSchema, contract.SessionSchema, contract.WorkspaceDescriptorSchema]) {
    assert.equal(fieldNames(schema).has("location"), true, `${schema.typeName} must expose location`);
    assert.equal(fieldNames(schema).has("remote_workspace"), false, `${schema.typeName} keeps a retired shape`);
  }

  assert.deepEqual([...fieldNames(contract.DevicePeerRouteIdentitySchema)], [
    "target_device_id", "relation_id", "target_device_revision", "relation_revision", "route_generation"
  ]);
  for (const schema of [
    contract.ListDevicePeerRecentDirectoriesRequestSchema,
    contract.ListDevicePeerDirectoriesRequestSchema,
    contract.InspectDevicePeerDirectoryRequestSchema,
    contract.ListDevicePeerRecentDirectoriesResponseSchema,
    contract.ListDevicePeerDirectoriesResponseSchema,
    contract.InspectDevicePeerDirectoryResponseSchema
  ]) assert.equal(fieldNames(schema).has("peer"), true, `${schema.typeName} must echo exact peer authority`);
  assertNoFields([
    contract.ListDevicePeersRequestSchema,
    contract.DevicePeerDescriptorSchema,
    contract.DevicePeerRecentDirectorySchema,
    contract.DevicePeerDirectoryEntrySchema
  ], ["controller_device_id", "credential", "password", "private_key", "route_token", "raw_error"]);
  assertNoFields([contract.DevicePeerWorkspaceLocationSchema], [
    "connection_id", "relation_id", "target_device_revision", "relation_revision", "route_generation",
    "credential", "password", "private_key", "route_token", "raw_error"
  ]);

  assert.deepEqual(oneofMembers(contract.DevicePeerCommandSchema, "action"), [
    "list_recent_directories", "list_directories", "inspect_directory", "create_directory",
    "realpath", "stat_file", "list_files", "read_file", "write_file", "rename_file", "remove_file",
    "start_process", "write_process", "signal_process",
    "open_terminal", "write_terminal", "resize_terminal", "kill_terminal", "pause_terminal", "resume_terminal",
    "open_loopback_forward", "write_loopback_forward", "close_loopback_forward", "listen_loopback_forward",
    "write_reverse_forward", "close_reverse_forward_connection", "close_loopback_listener",
    "get_remote_desktop_capabilities", "get_remote_desktop_permissions",
    "show_remote_desktop_permission_guide", "start_remote_desktop", "heartbeat_remote_desktop",
    "stop_remote_desktop", "set_remote_desktop_control", "send_remote_desktop_input",
    "create_remote_desktop_offer", "exchange_remote_desktop_ice", "get_remote_desktop_frame",
    "transfer_remote_desktop_clipboard_text", "transfer_remote_desktop_clipboard_content",
    "set_remote_desktop_presentation", "probe_remote_desktop_presentation",
    "list_remote_desktop_display_modes", "set_remote_desktop_display_mode", "set_remote_desktop_host_mute",
    "set_remote_desktop_clipboard_sync", "get_remote_desktop_clipboard_version", "set_remote_desktop_privacy_screen",
    "get_remote_desktop_lock_state", "request_remote_desktop_credentials", "close_remote_desktop_credentials",
    "set_remote_desktop_viewer_display", "restore_remote_desktop_viewer_display",
    "perform_remote_desktop_system_action", "invoke_hosted_agent", "read_desktop_setup_settings", "apply_desktop_setup_setting",
    "wake_peer_network", "request_remote_desktop_consent", "read_machine_status"
  ]);
  assert.deepEqual(oneofMembers(contract.DevicePeerAgentResultSchema, "payload"), [
    "acknowledgement", "recent_directories", "directories", "directory_inspection", "directory_created",
    "realpath", "file_stat", "file_list", "file_read", "file_mutation",
    "process_started", "process_output", "process_exited",
    "terminal_opened", "terminal_output", "terminal_exited",
    "loopback_forward_opened", "loopback_forward_data", "loopback_forward_closed",
    "loopback_listener_opened", "reverse_forward_connection_opened", "reverse_forward_data",
    "reverse_forward_connection_closed", "loopback_listener_closed",
    "remote_desktop_capabilities", "remote_desktop_permissions", "remote_desktop_lease",
    "remote_desktop_control_state", "remote_desktop_offer", "remote_desktop_ice",
    "remote_desktop_frame", "remote_desktop_clipboard_text",
    "remote_desktop_clipboard_content", "remote_desktop_presentation_proof",
    "remote_desktop_display_modes", "remote_desktop_host_mute", "remote_desktop_clipboard_sync",
    "remote_desktop_clipboard_version", "remote_desktop_privacy_screen", "remote_desktop_lock_state",
    "remote_desktop_credentials", "remote_desktop_display_mode", "remote_desktop_viewer_display",
    "remote_desktop_system_action", "hosted_agent", "desktop_setup_settings", "desktop_setup_setting",
    "wake_peer_network", "remote_desktop_consent", "machine_status", "failure"
  ]);
  assert.deepEqual([...fieldNames(contract.OpenDevicePeerAgentRouteRequestSchema)], [
    "target_device_id", "route_generation", "request_id", "hello", "result", "heartbeat"
  ]);
  assert.deepEqual(oneofMembers(contract.OpenDevicePeerAgentRouteRequestSchema, "payload"), [
    "hello", "result", "heartbeat"
  ]);
  assert.deepEqual([...fieldNames(contract.OpenDevicePeerAgentCommandRouteRequestSchema)], [
    "target_device_id", "route_generation", "request_id", "hello"
  ]);
  assert.deepEqual(oneofMembers(contract.OpenDevicePeerAgentCommandRouteRequestSchema, "payload"), ["hello"]);
  assert.deepEqual([...fieldNames(contract.PublishDevicePeerAgentRouteRequestSchema)], [
    "target_device_id", "route_generation", "request_id", "result", "heartbeat", "attachment"
  ]);
  assert.deepEqual(oneofMembers(contract.PublishDevicePeerAgentRouteRequestSchema, "payload"), [
    "result", "heartbeat", "attachment"
  ]);
  assert.equal(fields(contract.PublishDevicePeerAgentRouteResponseSchema).length, 0);
  assert.deepEqual([...fieldNames(contract.DevicePeerAgentHeartbeatSchema)], ["wake_network", "provider_shutdown"]);
  assert.deepEqual([...fieldNames(contract.DevicePeerAgentRouteAcceptedSchema)], ["capabilities", "supports_provider_shutdown"]);
  assert.equal(roundTrip(contract.DevicePeerAgentHeartbeatSchema, {}).providerShutdown, false);
  assert.equal(roundTrip(contract.DevicePeerAgentRouteAcceptedSchema, {}).supportsProviderShutdown, false);
  assert.equal(roundTrip(contract.DevicePeerAgentHeartbeatSchema, { providerShutdown: true }).providerShutdown, true);
  assert.equal(field(contract.DevicePeerAgentHeartbeatSchema, "wake_network").message, contract.DevicePeerWakeNetworkSchema);
  assert.deepEqual([...fieldNames(contract.OpenDevicePeerAgentRouteResponseSchema)], [
    "target_device_id", "route_generation", "request_id", "accepted", "command", "abort", "retire"
  ]);
  assert.equal(fieldNames(contract.DevicePeerAgentResultSchema).has("sequence"), true);
  assert.deepEqual([
    contract.DevicePeerCapabilityKind.FILES,
    contract.DevicePeerCapabilityKind.PROCESS,
    contract.DevicePeerCapabilityKind.TERMINAL,
    contract.DevicePeerCapabilityKind.FORWARDING,
    contract.DevicePeerCapabilityKind.REMOTE_DESKTOP
  ], [1, 2, 3, 4, 5]);

  assert.equal(field(contract.OperationMutationSchema, "create_device_peer_target").number, 216);
  const mutation = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "createDevicePeerTarget", value: {
      backendId: "backend-a",
      displayName: "Peer project",
      peer: {
        targetDeviceId: "device-target",
        relationId: "relation-a",
        targetDeviceRevision: { value: 11n, etag: "device:11" },
        relationRevision: { value: 12n, etag: "relation:12" },
        routeGeneration: 13n
      },
      workspacePath: "D:/work/project",
      createIfMissing: true
    } }
  });
  assert.equal(mutation.payload.case, "createDevicePeerTarget");
  assert.equal(mutation.payload.value.peer.targetDeviceRevision.value, 11n);
  assert.equal(mutation.payload.value.peer.relationRevision.value, 12n);
  assert.equal(mutation.payload.value.peer.routeGeneration, 13n);
});

test("Remote Desktop keeps public controller identity implicit and target commands typed", () => {
  assert.deepEqual(
    [...contract.RemoteDesktopService.methods].map((method) => [method.localName, method.methodKind]),
    [
      ["listRemoteDesktopHosts", "unary"],
      ["getRemoteDesktopCapabilities", "unary"],
      ["getRemoteDesktopLockState", "unary"],
      ["requestRemoteDesktopCredentials", "unary"],
      ["getRemoteDesktopPermissions", "unary"],
      ["showRemoteDesktopPermissionGuide", "unary"],
      ["startRemoteDesktop", "unary"],
      ["heartbeatRemoteDesktop", "unary"],
      ["stopRemoteDesktop", "unary"],
      ["setRemoteDesktopControl", "unary"],
      ["setRemoteDesktopHostMute", "unary"],
      ["performRemoteDesktopSystemAction", "unary"],
      ["setRemoteDesktopPrivacyScreen", "unary"],
      ["setRemoteDesktopClipboardSync", "unary"],
      ["getRemoteDesktopClipboardVersion", "unary"],
      ["setRemoteDesktopPresentation", "unary"],
      ["sendRemoteDesktopInput", "unary"],
      ["getRemoteDesktopIceConfiguration", "unary"],
      ["createRemoteDesktopOffer", "unary"],
      ["exchangeRemoteDesktopIce", "unary"],
      ["getRemoteDesktopFrame", "unary"],
      ["listRemoteDesktopDisplayModes", "unary"],
      ["setRemoteDesktopDisplayMode", "unary"],
      ["setRemoteDesktopViewerDisplay", "unary"],
      ["restoreRemoteDesktopViewerDisplay", "unary"],
      ["transferRemoteDesktopClipboardText", "unary"],
      ["transferRemoteDesktopClipboardContent", "unary"]
    ]
  );

  const targetRequests = [
    contract.GetRemoteDesktopCapabilitiesRequestSchema,
    contract.GetRemoteDesktopLockStateRequestSchema,
    contract.RequestRemoteDesktopCredentialsRequestSchema,
    contract.GetRemoteDesktopPermissionsRequestSchema,
    contract.ShowRemoteDesktopPermissionGuideRequestSchema,
    contract.StartRemoteDesktopRequestSchema,
    contract.HeartbeatRemoteDesktopRequestSchema,
    contract.StopRemoteDesktopRequestSchema,
    contract.SetRemoteDesktopControlRequestSchema,
    contract.SetRemoteDesktopHostMuteRequestSchema,
    contract.PerformRemoteDesktopSystemActionRequestSchema,
    contract.SetRemoteDesktopPrivacyScreenRequestSchema,
    contract.SetRemoteDesktopClipboardSyncRequestSchema,
    contract.GetRemoteDesktopClipboardVersionRequestSchema,
    contract.SetRemoteDesktopPresentationRequestSchema,
    contract.SendRemoteDesktopInputRequestSchema,
    contract.GetRemoteDesktopIceConfigurationRequestSchema,
    contract.CreateRemoteDesktopOfferRequestSchema,
    contract.ExchangeRemoteDesktopIceRequestSchema,
    contract.GetRemoteDesktopFrameRequestSchema,
    contract.ListRemoteDesktopDisplayModesRequestSchema,
    contract.SetRemoteDesktopDisplayModeRequestSchema,
    contract.SetRemoteDesktopViewerDisplayRequestSchema,
    contract.RestoreRemoteDesktopViewerDisplayRequestSchema,
    contract.TransferRemoteDesktopClipboardTextRequestSchema,
    contract.TransferRemoteDesktopClipboardContentRequestSchema
  ];
  const publicRequests = [contract.ListRemoteDesktopHostsRequestSchema, ...targetRequests];
  assertNoFields(publicRequests, [
    "controller_device_id", "controller_connection_id", "credential", "route_token", "auth_key"
  ]);
  for (const schema of targetRequests) {
    assert.equal(fieldNames(schema).has("peer"), true, `${schema.typeName} must fence an exact peer`);
  }

  assert.equal(field(contract.DevicePeerCommandSchema, "controller_device_id").number, 3);
  assert.equal(field(contract.DevicePeerFailureSchema, "remote_desktop").message.typeName,
    "joko.v1.RemoteDesktopFailure");
  assert.deepEqual(oneofMembers(contract.RemoteDesktopInputEventSchema, "event"), [
    "move", "button", "scroll", "key", "text", "release"
  ]);
  assert.equal(field(contract.RemoteDesktopIceCandidateSchema, "sdp_mid").proto.proto3Optional, true);
  assert.equal(field(contract.RemoteDesktopIceCandidateSchema, "sdp_m_line_index").proto.proto3Optional, true);
  assert.equal(field(contract.RemoteDesktopIceCandidateSchema, "username_fragment").proto.proto3Optional, true);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopClipboardContentSchema)], [
    "text", "html", "rtf", "url", "png"
  ]);
  assert.deepEqual(oneofMembers(contract.RemoteDesktopClipboardTextRequestSchema, "action"), ["copy", "paste"]);
  assert.deepEqual(oneofMembers(contract.RemoteDesktopClipboardContentRequestSchema, "action"), [
    "copy", "begin", "read", "write", "commit", "cancel", "paste"
  ]);
  assert.equal(field(contract.RemoteDesktopLeaseSchema, "control_generation").number, 4);
  assert.equal(field(contract.RemoteDesktopControlStateSchema, "control_generation").number, 2);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopVideoSettingsSchema)], ["fps", "quality", "audio"]);
  assert.equal(field(contract.RemoteDesktopVideoSettingsSchema, "quality").enum.typeName,
    "joko.v1.RemoteDesktopVideoQuality");
  assert.deepEqual([
    contract.RemoteDesktopVideoQuality.AUTO,
    contract.RemoteDesktopVideoQuality.SAVER,
    contract.RemoteDesktopVideoQuality.HD
  ], [1, 2, 3]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopPresentationProofSchema)], ["lease_id", "proof_sequence"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopDisplayModeSchema)], [
    "mode_id", "width", "height", "current", "native"
  ]);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "resolution_restore").number, 25);
  assert.equal(field(contract.SetRemoteDesktopDisplayModeRequestSchema, "temporary").number, 5);
  assert.equal(field(contract.DevicePeerSetRemoteDesktopDisplayModeActionSchema, "temporary").number, 4);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_display_mode").number, 57);
  assert.equal(field(contract.SetRemoteDesktopDisplayModeResponseSchema, "result").message.typeName,
    "joko.v1.RemoteDesktopDisplayModeResult");
  assert.deepEqual([...fieldNames(contract.RemoteDesktopDisplayModeResultSchema)], ["lease"]);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "viewer_display").number, 26);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "viewer_display_restore").number, 27);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "workspace_navigation").number, 28);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "system_menu").number, 29);
  const systemAction = { leaseId: "lease-1", controlGeneration: 7n, action: contract.RemoteDesktopSystemActionKind.WORKSPACE_RIGHT };
  assert.deepEqual(roundTrip(contract.RemoteDesktopSystemActionRequestSchema, systemAction),
    create(contract.RemoteDesktopSystemActionRequestSchema, systemAction));
  assert.deepEqual([...fieldNames(contract.RemoteDesktopSystemActionRequestSchema)], ["lease_id", "control_generation", "action", "settings_link"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopSystemActionResultSchema)], ["action", "settings_link"]);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "settings_node_id").number, 37);
  assert.equal(contract.RemoteDesktopSystemActionKind.OPEN_SETTINGS, 4);
  assert.equal(field(contract.RemoteDesktopSystemActionRequestSchema, "settings_link").number, 4);
  assert.equal(field(contract.RemoteDesktopSystemActionResultSchema, "settings_link").number, 2);
  const openSettings = { action: contract.RemoteDesktopSystemActionKind.OPEN_SETTINGS, settingsLink: "joko://settings-link/providers?device=node-1" };
  assert.deepEqual(roundTrip(contract.RemoteDesktopSystemActionRequestSchema, { ...systemAction, ...openSettings }),
    create(contract.RemoteDesktopSystemActionRequestSchema, { ...systemAction, ...openSettings }));
  assert.deepEqual(roundTrip(contract.RemoteDesktopSystemActionResultSchema, openSettings),
    create(contract.RemoteDesktopSystemActionResultSchema, openSettings));
  assert.equal(field(contract.DevicePeerCommandSchema, "perform_remote_desktop_system_action").number, 76);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_system_action").number, 59);
  assert.deepEqual([...fieldNames(contract.PerformRemoteDesktopSystemActionRequestSchema)], ["peer", "request"]);
  assert.equal(contract.RemoteDesktopFailureReason.SYSTEM_ACTION_UNAVAILABLE, 46);
  assert.equal(contract.RemoteDesktopFailureReason.SYSTEM_ACTION_EXPIRED, 47);
  assert.deepEqual([...fieldNames(contract.SetRemoteDesktopViewerDisplayRequestSchema)], [
    "peer", "lease_id", "control_generation", "width", "height", "control"
  ]);
  assert.deepEqual([...fieldNames(contract.RestoreRemoteDesktopViewerDisplayRequestSchema)], ["peer", "lease_id", "control_generation", "control"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopViewerDisplayResultSchema)], ["lease"]);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_viewer_display").number, 58);
  assert.equal(contract.RemoteDesktopFailureReason.DISPLAY_RESTORE_UNAVAILABLE, 44);
  assert.equal(contract.RemoteDesktopFailureReason.CAPTURE_PENDING, 45);
  assert.equal(roundTrip(contract.RemoteDesktopFailureSchema, {
    reason: contract.RemoteDesktopFailureReason.CAPTURE_PENDING, retryable: true
  }).reason, contract.RemoteDesktopFailureReason.CAPTURE_PENDING);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopCursorSchema)], [
    "visible", "x", "y", "width", "height", "hot_x", "hot_y", "png"
  ]);
  assert.equal(field(contract.RemoteDesktopFrameSchema, "cursor").message.typeName,
    "joko.v1.RemoteDesktopCursor");
  assert.equal(field(contract.CreateRemoteDesktopOfferRequestSchema, "settings").message.typeName,
    "joko.v1.RemoteDesktopVideoSettings");
  assert.equal(field(contract.DevicePeerCreateRemoteDesktopOfferActionSchema, "settings").message.typeName,
    "joko.v1.RemoteDesktopVideoSettings");
  assert.equal(field(contract.DevicePeerCreateRemoteDesktopOfferActionSchema, "ice_servers").message.typeName,
    "joko.v1.RemoteDesktopIceServer");
  assert.equal(fieldNames(contract.CreateRemoteDesktopOfferRequestSchema).has("ice_servers"), false);
  assert.equal(contract.RemoteDesktopFailureReason.AUDIO_UNAVAILABLE, 23);
  assert.equal(contract.RemoteDesktopFailureReason.DISPLAY_MODES_UNAVAILABLE, 24);
  assert.equal(contract.RemoteDesktopFailureReason.DISPLAY_MODE_MISSING, 25);
  assert.equal(contract.RemoteDesktopFailureReason.DISPLAY_BUSY, 26);
  assert.equal(contract.RemoteDesktopFailureReason.HOST_MUTE_UNAVAILABLE, 27);
  assert.equal(contract.RemoteDesktopFailureReason.HOST_MUTE_EXPIRED, 28);
  assert.equal(contract.RemoteDesktopFailureReason.LOCK_UNAVAILABLE, 29);
  assert.equal(contract.RemoteDesktopFailureReason.LOCK_FAILED, 30);
  assert.equal(contract.RemoteDesktopFailureReason.LOCK_EXPIRED, 31);
  assert.equal(contract.RemoteDesktopFailureReason.CLIPBOARD_CHANGED, 32);
  assert.equal(contract.RemoteDesktopFailureReason.PRIVACY_UNAVAILABLE, 33);
  assert.equal(contract.RemoteDesktopFailureReason.PRIVACY_FAILED, 34);
  assert.equal(contract.RemoteDesktopFailureReason.PRIVACY_EXPIRED, 35);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "native_credentials").number, 24);
  assert.deepEqual(oneofMembers(contract.RemoteDesktopCredentialRequestSchema, "request"), ["prepare", "open", "exchange"]);
  assert.deepEqual(oneofMembers(contract.RemoteDesktopCredentialResultSchema, "result"), ["prepared", "opened", "exchanged", "closed"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopCredentialOpenSchema)], ["offer", "descriptor"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopCredentialExchangeSchema)], ["handle", "ciphertext"]);
  assertNoFields([
    ...publicRequests, contract.RemoteDesktopCredentialRequestSchema, contract.RemoteDesktopCredentialResultSchema,
    contract.RemoteDesktopCredentialOpenSchema, contract.RemoteDesktopCredentialExchangeSchema,
    contract.RemoteDesktopCredentialPreparedSchema, contract.RemoteDesktopCredentialOpenedSchema,
    contract.RemoteDesktopCredentialExchangedSchema, contract.RemoteDesktopCredentialClosedSchema
  ], ["password", "private_key", "authentication_session", "record_id", "binding_digest"]);
  assert.deepEqual([contract.RemoteDesktopLockState.UNLOCKED, contract.RemoteDesktopLockState.LOCKED,
    contract.RemoteDesktopLockState.UNAVAILABLE], [1, 2, 3]);
  assert.deepEqual([
    contract.RemoteDesktopFailureReason.AUTHENTICATION_REQUIRED,
    contract.RemoteDesktopFailureReason.CREDENTIAL_UNAVAILABLE,
    contract.RemoteDesktopFailureReason.CREDENTIAL_INVALID_MESSAGE,
    contract.RemoteDesktopFailureReason.CREDENTIAL_INVALID_IDENTITY,
    contract.RemoteDesktopFailureReason.CREDENTIAL_EXPIRED,
    contract.RemoteDesktopFailureReason.CREDENTIAL_CANCELLED,
    contract.RemoteDesktopFailureReason.CREDENTIAL_UNLOCK_UNAVAILABLE,
    contract.RemoteDesktopFailureReason.CREDENTIAL_OUTCOME_UNKNOWN
  ], [36, 37, 38, 39, 40, 41, 42, 43]);
  assert.equal(field(contract.RemoteDesktopCapabilitiesSchema, "privacy_screen").number, 23);
  assert.equal(field(contract.DevicePeerCommandSchema, "set_remote_desktop_privacy_screen").number, 70);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_privacy_screen").number, 54);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopPrivacyScreenRequestSchema)], ["lease_id", "control_generation", "enabled", "lock_on_exit"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopPrivacyScreenResultSchema)], ["enabled"]);
  assert.equal(field(contract.DevicePeerCommandSchema, "set_remote_desktop_clipboard_sync").number, 68);
  assert.equal(field(contract.DevicePeerCommandSchema, "get_remote_desktop_clipboard_version").number, 69);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_clipboard_sync").number, 52);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_clipboard_version").number, 53);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopClipboardSyncRequestSchema)], ["lease_id", "control_generation", "enabled"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopClipboardSyncResultSchema)], ["enabled", "sync_generation"]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopClipboardVersionRequestSchema)], ["lease_id", "control_generation", "sync_generation"]);
  assert.deepEqual(["sync", "version", "inline", "sync_generation"].map((name) => field(contract.RemoteDesktopClipboardContentRequestSchema, name).number), [3, 4, 5, 6]);
  assert.equal(field(contract.RemoteDesktopClipboardContentRequestSchema, "paste").number, 16);
  assert.equal(field(contract.RemoteDesktopClipboardContentResultSchema, "version").number, 4);
  const syncPaste = roundTrip(contract.RemoteDesktopClipboardContentRequestSchema, {
    leaseId: "lease-1", controlGeneration: 9n, sync: true, version: "12", syncGeneration: 15n,
    action: { case: "paste", value: { data: '{"text":"portable"}' } }
  });
  assert.equal(syncPaste.syncGeneration, 15n);
  assert.equal(syncPaste.version, "12");
  assert.equal(syncPaste.action.case, "paste");
  assert.equal(field(contract.StopRemoteDesktopRequestSchema, "lock_screen").number, 3);
  assert.equal(field(contract.StopRemoteDesktopRequestSchema, "control_generation").number, 4);
  assert.equal(field(contract.DevicePeerStopRemoteDesktopActionSchema, "lock_screen").number, 2);
  assert.equal(field(contract.DevicePeerStopRemoteDesktopActionSchema, "control_generation").number, 3);
  const exit = roundTrip(contract.DevicePeerStopRemoteDesktopActionSchema, {
    leaseId: "lease-1", lockScreen: true, controlGeneration: 10n
  });
  assert.equal(exit.lockScreen, true);
  assert.equal(exit.controlGeneration, 10n);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopHostMuteRequestSchema)], [
    "lease_id", "control_generation", "enabled"
  ]);
  assert.deepEqual([...fieldNames(contract.RemoteDesktopHostMuteResultSchema)], ["enabled"]);
  assert.equal(field(contract.DevicePeerCommandSchema, "set_remote_desktop_host_mute").number, 67);
  assert.equal(field(contract.DevicePeerAgentResultSchema, "remote_desktop_host_mute").number, 51);
  const hostMute = roundTrip(contract.RemoteDesktopHostMuteRequestSchema, {
    leaseId: "lease-1", controlGeneration: 9n, enabled: true
  });
  assert.equal(hostMute.leaseId, "lease-1");
  assert.equal(hostMute.controlGeneration, 9n);
  assert.equal(hostMute.enabled, true);
  assert.deepEqual(
    ["video_settings", "system_audio", "background_viewing", "display_modes", "cursor_overlay", "host_mute", "lock_on_exit", "clipboard_sync", "clipboard_inline"].map((name) => field(
      contract.RemoteDesktopCapabilitiesSchema,
      name
    ).number),
    [14, 15, 16, 17, 18, 19, 20, 21, 22]
  );
  assertNoFields([
    contract.StartRemoteDesktopRequestSchema,
    contract.StopRemoteDesktopRequestSchema
  ], [
    "presentation", "clipboard", "display_modes", "system_audio", "background_viewing",
    "auto_unlock"
  ]);

  const input = roundTrip(contract.SendRemoteDesktopInputRequestSchema, {
    peer: {
      targetDeviceId: "desktop-1",
      relationId: "relation-1",
      targetDeviceRevision: { value: 7n, etag: "device:7" },
      relationRevision: { value: 8n, etag: "relation:8" },
      routeGeneration: 9n
    },
    leaseId: "lease-1",
    controlGeneration: 11n,
    sequence: 10n,
    events: [
      { event: { case: "move", value: { x: 0.25, y: 0.75 } } },
      { event: { case: "release", value: {} } }
    ]
  });
  assert.equal(input.sequence, 10n);
  assert.equal(input.controlGeneration, 11n);
  assert.deepEqual(input.events.map((event) => event.event.case), ["move", "release"]);
});

test("voice input remains an ephemeral capability surface", () => {
  assertNoFields([contract.VoiceInputSessionSchema, contract.VoiceInputFailureSchema], [
    "audio", "credential", "provider_id", "backend_id", "message"
  ]);
  assert.equal(fieldNames(contract.EventPayloadSchema).has("voice_input"), false);
  assert.equal(fieldNames(contract.SnapshotSchema).has("voice_input"), false);
});

test("WeCom messaging exposes one strict non-secret bot configuration and revision-fenced update", () => {
  assert.equal(field(contract.WeComMessagingConfigurationSchema, "bot_id").number, 1);
  assert.equal(field(contract.MessagingConnectionSchema, "wecom_configuration").number, 20);
  assert.equal(field(contract.CreateMessagingConnectionRequestSchema, "wecom_configuration").number, 7);
  assert.equal(field(contract.UpdateWeComMessagingConfigurationRequestSchema, "connection_id").number, 1);
  assert.equal(field(contract.UpdateWeComMessagingConfigurationRequestSchema, "expected_revision").number, 2);
  assert.equal(field(contract.UpdateWeComMessagingConfigurationRequestSchema, "expected_generation").number, 3);
  assert.equal(field(contract.UpdateWeComMessagingConfigurationRequestSchema, "configuration").number, 4);
  assert.equal(methodNames(contract.MessagingService).has("updateWeComMessagingConfiguration"), true);
  assertNoFields([
    contract.WeComMessagingConfigurationSchema,
    contract.MessagingConnectionSchema,
    contract.CreateMessagingConnectionRequestSchema,
    contract.UpdateWeComMessagingConfigurationRequestSchema
  ], ["secret", "token", "credential", "credential_reference_id", "authorization"]);

  const value = roundTrip(contract.WeComMessagingConfigurationSchema, { botId: "wecom-bot" });
  assert.equal(value.botId, "wecom-bot");
});

test("WeChat messaging exposes only an empty configuration and a fenced QR authorization flow", () => {
  assert.deepEqual([...fieldNames(contract.WeChatMessagingConfigurationSchema)], []);
  assert.equal(field(contract.MessagingConnectionSchema, "wechat_configuration").number, 21);
  assert.equal(field(contract.CreateMessagingConnectionRequestSchema, "wechat_configuration").number, 8);
  for (const name of [
    "beginWeChatAuthorization", "getWeChatAuthorization", "beginWeChatVerificationInput",
    "submitWeChatVerificationCode", "cancelWeChatAuthorization"
  ]) assert.equal(methodNames(contract.MessagingService).has(name), true, name);
  for (const schema of [
    contract.BeginWeChatAuthorizationRequestSchema,
    contract.GetWeChatAuthorizationRequestSchema,
    contract.BeginWeChatVerificationInputRequestSchema,
    contract.SubmitWeChatVerificationCodeRequestSchema,
    contract.CancelWeChatAuthorizationRequestSchema
  ]) {
    assert.equal(fieldNames(schema).has("expected_generation"), true, schema.typeName);
  }
  assert.equal(fieldNames(contract.WeChatAuthorizationAttemptSchema).has("qr_code_url"), true);
  assert.equal(fieldNames(contract.WeChatAuthorizationAttemptSchema).has("verification_retry"), true);
  assertNoFields([
    contract.WeChatMessagingConfigurationSchema,
    contract.WeChatAuthorizationAttemptSchema,
    contract.BeginWeChatAuthorizationRequestSchema,
    contract.GetWeChatAuthorizationResponseSchema,
    contract.SubmitWeChatVerificationCodeRequestSchema
  ], [
    "token", "bot_token", "context_token", "qrcode", "poll_token", "verification_code",
    "base_url", "aes_key", "credential_value"
  ]);
  const input = roundTrip(contract.WeChatAuthorizationAttemptSchema, {
    attemptId: "attempt-id",
    connectionId: "connection-id",
    generation: 1n,
    revision: 2n,
    status: contract.WeChatAuthorizationStatus.VERIFICATION_REQUIRED,
    qrCodeUrl: "https://ilinkai.weixin.qq.com/qr/example",
    verificationRetry: true
  });
  assert.equal(input.status, contract.WeChatAuthorizationStatus.VERIFICATION_REQUIRED);
  assert.equal(input.qrCodeUrl, "https://ilinkai.weixin.qq.com/qr/example");
});

test("chat policy preserves inheritance and fences the original connection and route without accepting arbitrary addresses", () => {
  assert.equal(methodNames(contract.MessagingService).has("putMessagingChatSettings"), true);
  assert.equal(field(contract.GetMessagingSettingsResponseSchema, "chats").number, 5);
  assert.deepEqual([...fieldNames(contract.PutMessagingChatSettingsRequestSchema)], [
    "connection_id", "conversation_id", "expected_generation", "expected_revision", "overrides",
    "resume_members", "expected_route_revision", "confirmed_permission_mode", "confirmed_unlimited_members"
  ]);
  const inherited = roundTrip(contract.MessagingChatOverridesSchema, {});
  assert.equal(inherited.members, undefined);
  assert.equal(inherited.memberLimit, undefined);
  assert.equal(inherited.planMode, undefined);
  const draft = roundTrip(contract.PutMessagingChatSettingsRequestSchema, {
    connectionId: "connection-one", conversationId: "topic-one", expectedGeneration: 3n,
    expectedRevision: { value: 7n }, expectedRouteRevision: { value: 11n },
    overrides: { members: false, memberLimit: 0, planMode: false }
  });
  assert.equal(draft.expectedGeneration, 3n);
  assert.equal(draft.expectedRevision.value, 7n);
  assert.equal(draft.expectedRouteRevision.value, 11n);
  assert.equal(draft.overrides.members, false);
  assert.equal(draft.overrides.memberLimit, 0);
  assert.equal(draft.overrides.planMode, false);
  assert.equal(draft.confirmedPermissionMode, undefined);
  assert.equal(draft.confirmedUnlimitedMembers, false);
});

test("Slack messaging exposes one non-secret channel configuration and fenced update", () => {
  assert.deepEqual([...fieldNames(contract.SlackMessagingConfigurationSchema)], [
    "lifecycle_announcements", "emoji_reactions", "group_activation_rules"
  ]);
  assert.equal(field(contract.SlackMessagingConfigurationSchema, "group_activation_rules").number, 3);
  assert.equal(field(contract.SlackGroupActivationRuleSchema, "channel_id").number, 1);
  assert.equal(field(contract.SlackGroupActivationRuleSchema, "activation").number, 2);
  assert.equal(field(contract.MessagingConnectionSchema, "slack_configuration").number, 22);
  assert.equal(field(contract.CreateMessagingConnectionRequestSchema, "slack_configuration").number, 9);
  for (const [name, number] of [
    ["connection_id", 1], ["expected_revision", 2], ["expected_generation", 3],
    ["owner_provider_user_id", 4], ["configuration", 5]
  ]) {
    assert.equal(field(contract.UpdateSlackMessagingConfigurationRequestSchema, name).number, number);
  }
  assert.equal(methodNames(contract.MessagingService).has("updateSlackMessagingConfiguration"), true);
  assertNoFields([
    contract.SlackMessagingConfigurationSchema,
    contract.SlackGroupActivationRuleSchema,
    contract.UpdateSlackMessagingConfigurationRequestSchema
  ], ["secret", "token", "credential", "authorization"]);
  const value = roundTrip(contract.SlackMessagingConfigurationSchema, {
    lifecycleAnnouncements: true,
    emojiReactions: contract.SlackEmojiReactions.MINIMAL,
    groupActivationRules: [{
      channelId: "C0123456789",
      activation: contract.SlackGroupActivation.MENTION
    }]
  });
  assert.equal(value.groupActivationRules[0].channelId, "C0123456789");
});

test("Contacts exposes revision-fenced local and explicit device-sync authority without secret transport fields", () => {
  assert.deepEqual([...methodNames(contract.ContactService)], [
    "getContactDirectory",
    "setContactDirectoryEnabled",
    "listContacts",
    "getContact",
    "findSimilarContacts",
    "createContact",
    "updateContact",
    "confirmContact",
    "deleteContact",
    "addContactIdentity",
    "removeContactIdentity",
    "appendContactEvent",
    "removeContactEvent",
    "listContactGroups",
    "createContactGroup",
    "updateContactGroup",
    "deleteContactGroup",
    "setContactGroupMembership",
    "addContactRelation",
    "updateContactRelation",
    "removeContactRelation",
    "scanContactDuplicates",
    "mergeContacts",
    "previewContactVCardImport",
    "commitContactVCardImport",
    "previewSystemContactImport",
    "commitSystemContactImport",
    "exportContactsVCard",
    "getContactSyncStatus",
    "setContactSyncEnabled",
    "grantContactSyncPeer",
    "revokeContactSyncPeer",
    "syncContactsNow"
  ]);
  assertNoFields([
    contract.ContactDirectorySchema,
    contract.ContactSummarySchema,
    contract.ContactProfileSchema,
    contract.ContactIdentitySchema,
    contract.ContactVCardImportPreviewEntrySchema,
    contract.PreviewSystemContactImportRequestSchema,
    contract.PreviewSystemContactImportResponseSchema,
    contract.CommitSystemContactImportRequestSchema,
    contract.CommitSystemContactImportResponseSchema,
    contract.ExportContactsVCardResponseSchema,
    contract.ContactSyncStatusSchema,
    contract.ContactSyncPeerSchema,
    contract.ContactSyncCandidateSchema,
    contract.GrantContactSyncPeerRequestSchema,
    contract.RevokeContactSyncPeerRequestSchema,
    contract.SyncContactsNowRequestSchema
  ], [
    "absolute_path", "database_path", "credential", "credential_reference_id",
    "device_contact_id", "system_contact_id", "permission_token", "public_key", "private_key",
    "sealed_private_key", "proof", "challenge", "ciphertext", "state_json", "projection_json",
    "address", "port"
  ]);
  assert.equal(field(contract.ContactPatchSchema, "display_name").proto.proto3Optional, true);
  assert.equal(field(contract.ContactVCardImportDecisionSchema, "target_contact_id").proto.proto3Optional, true);
  assert.deepEqual([...fieldNames(contract.PreviewSystemContactImportRequestSchema)], []);
  assert.deepEqual([...fieldNames(contract.CommitSystemContactImportRequestSchema)], ["confirmation"]);
});

test("Partner task output metadata preserves execution, ordered Runs, typed status and bounded inventory fields", () => {
  const value = create(contract.ListPartnerTaskOutputsResponseSchema, { partnerId: "partner-a", truncated: true, outputs: [{
    sourceKind: contract.PartnerTaskOutputSourceKind.DELEGATION, sourceId: "delegation", parentSessionId: "parent", sessionId: "child",
    execution: 2n, runIds: ["run-one", "run-two"], sourceRevision: { value: 7n }, title: "Task output",
    completedAt: { seconds: 123n, nanos: 456000000 }, sessionGeneration: 3n,
    readiness: contract.PartnerTaskOutputReadiness.READY, files: [{ path: "report.md", status: contract.PartnerTaskOutputFileStatus.ADDED }], truncated: true
  }] });
  assert.deepEqual(fromBinary(contract.ListPartnerTaskOutputsResponseSchema, toBinary(contract.ListPartnerTaskOutputsResponseSchema, value)), value);
  const request = contract.ListPartnerTaskOutputsRequestSchema;
  assert.deepEqual([...fieldNames(request)], ["partner_id", "for_glance"]);
  assert.equal(fromBinary(request, Uint8Array.of(10, 1, 97)).forGlance, false);
  const glance = create(request, { partnerId: "partner-a", forGlance: true });
  assert.deepEqual(fromBinary(request, toBinary(request, glance)), glance);
  assertNoFields([contract.PartnerTaskOutputSchema, contract.PartnerTaskOutputFileSchema], ["blob", "content", "download_url", "navigation_action"]);
});

test("Partners exposes revision-fenced durable profiles without private home or runtime authority", () => {
  assert.deepEqual([...methodNames(contract.PartnerService)], [
    "getPartnerAutonomySettings", "updatePartnerAutonomySettings", "getPartnerGlance", "readPartnerChannel", "setPartnerChannelPinned",
    "listPartnerTodos", "updatePartnerTodo",
    "listPartnerMemories", "readPartnerMemory", "updatePartnerMemory", "deletePartnerMemory", "getPartnerMemoryPreferences", "updatePartnerMemoryPreferences",
    "getPartnerConnections", "updatePartnerConnections",
    "listPartnerSkills", "readPartnerSkill", "updatePartnerSkill", "importPartnerSkill", "deletePartnerSkill",
    "getPartnerDirectory",
    "listPartners",
    "getPartner",
    "readPartnerAvatar",
    "readPartnerWorkingStatus",
    "createPartner",
    "getPartnerCreation",
    "retirePartnerCreation",
    "updatePartner",
    "setPartnerPinned",
    "setPartnerHidden",
    "setPartnerLifecycle",
    "deletePartner",
    "getPartnerDeletion",
    "retryPartnerDeletion",
    "retirePartnerDeletion",
    "getPartnerRestartControls", "restartPartner", "getPartnerRestart", "retryPartnerRestart", "retirePartnerRestart",
    "retryPartnerInitialization",
    "updatePartnerDefaults",
    "listPartnerSessions",
    "ensurePartnerTopic",
    "getPartnerTopic",
    "listPartnerTaskOutputs",
    "controlPartnerSessionTask",
    "acknowledgePartnerReply",
    "listPartnerPrivateThreads",
    "getPartnerPrivateThread",
    "markPartnerPrivateThreadRead",
    "listPartnerDelegations",
    "getPartnerDelegation",
    "cancelPartnerDelegation",
    "getPartnerWorkbench",
    "addPartnerWorkbenchProject",
    "removePartnerWorkbenchProject",
    "setPartnerWorkbenchJudgment",
    "getPartnerWorkbenchDetail",
    "resolvePartnerWorkbenchReference",
    "readPartnerWorkbenchDocument"
  ]);
  assert.deepEqual([...fieldNames(contract.AcknowledgePartnerReplyRequestSchema)], [
    "partner_id", "canonical_session_id", "expected_runtime_generation", "through_cursor"
  ]);
  assert.deepEqual([...fieldNames(contract.AcknowledgePartnerReplyResponseSchema)], ["activity"]);
  assertNoFields([
    contract.PartnerDirectorySchema,
    contract.PartnerProfileSchema,
    contract.PartnerTemplateSchema,
    contract.PartnerDraftSchema,
    contract.PartnerPatchSchema,
    contract.PartnerActivitySchema,
    contract.PartnerSessionSchema,
    contract.PartnerPrivateThreadSchema,
    contract.PartnerPrivateMessageSchema,
    contract.PartnerPrivateThreadReadStateSchema,
    contract.PartnerDelegationSchema
  ], [
    "absolute_path", "workspace_root", "database_path", "credential", "credential_reference_id",
    "auth_key", "operation_id", "create_operation_id", "enqueue_operation_id", "raw_error", "error_message",
    "sender_session_id", "recipient_session_id"
  ]);
  assert.deepEqual([...fieldNames(contract.SetPartnerPinnedRequestSchema)], ["partner_id", "expected_revision", "pinned"]);
  assert.equal(field(contract.SetPartnerPinnedRequestSchema, "pinned").proto.proto3Optional, true);
  assert.deepEqual([...fieldNames(contract.SetPartnerPinnedResponseSchema)], ["partner", "directory"]);
  assert.equal(field(contract.PartnerProfileSchema, "pinned_at").message.typeName, "google.protobuf.Timestamp");
  assert.deepEqual([...fieldNames(contract.SetPartnerHiddenRequestSchema)], ["partner_id", "expected_revision", "hidden"]);
  assert.equal(field(contract.SetPartnerHiddenRequestSchema, "hidden").proto.proto3Optional, true);
  assert.deepEqual([...fieldNames(contract.SetPartnerHiddenResponseSchema)], ["partner", "directory"]);
  assert.equal(field(contract.PartnerProfileSchema, "hidden_at").message.typeName, "google.protobuf.Timestamp");
  assert.deepEqual([...fieldNames(contract.ImportPartnerSkillRequestSchema)], ["partner_id", "expected_partner_revision",
    "slug", "name", "description", "body", "enabled", "destination"]);
  assert.equal(field(contract.ImportPartnerSkillRequestSchema, "enabled").proto.proto3Optional, true);
  assert.deepEqual([...fieldNames(contract.PartnerSkillDestinationSchema)], ["skill_id", "expected_revision", "expected_content_revision"]);
  assert.equal(field(contract.ListPartnerSkillsResponseSchema, "incomplete").number, 5);
  assert.equal(field(contract.PartnerProfileSchema, "canonical_session_id").proto.proto3Optional, true);
  assert.equal(field(contract.CreatePartnerRequestSchema, "request_id").number, 3);
  assert.equal(roundTrip(contract.CreatePartnerRequestSchema, { requestId: "creation-request-contract" }).requestId, "creation-request-contract");
  assert.equal(roundTrip(contract.RetirePartnerCreationResponseSchema, { retired: true }).retired, true);
  assert.equal(roundTrip(contract.PartnerAvatarInputSchema, { value: { case: "imageBase64", value: "/9j/2w==" } }).value.case, "imageBase64");
  assert.deepEqual(roundTrip(contract.ReadPartnerAvatarResponseSchema, { image: {
    sha256: "a".repeat(64), mimeType: "image/jpeg", byteLength: 4n }, content: new Uint8Array([255, 216, 255, 219]) }).content,
  new Uint8Array([255, 216, 255, 219]));
  assert.equal(field(contract.PartnerPatchSchema, "display_name").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerPatchSchema, "permission_mode").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerPatchSchema, "uses_directory_defaults").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerSessionSchema, "delegation_id").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerPrivateThreadSchema, "close_reason").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerPrivateMessageSchema, "delivered_at").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerDelegationSchema, "child_session_id").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerDelegationSchema, "result_summary").proto.proto3Optional, true);
  assert.equal(field(contract.PartnerDelegationSchema, "error").proto.proto3Optional, true);
});

test("Partner activity exposes workspace labels and separate online snooze authority", () => {
  assert.equal(field(contract.PartnerMemorySummarySchema, "native_file").number, 7);
  assert.equal(field(contract.ListPartnersResponseSchema, "task_groups").number, 5);
  assert.equal(field(contract.PartnerGlanceRowSchema, "group").number, 16);
  assert.deepEqual(fields(contract.PartnerTaskGroupSchema).map(candidate => candidate.name),
    ["host_server_id", "room_id", "join_id", "name", "partner_id", "actor_id", "access_revision", "assistant"]);
  assert.equal(field(contract.PartnerTaskGroupSchema, "assistant").number, 8);
  assert.equal(field(contract.GetPartnerGlanceRequestSchema, "assistant_group").number, 5);
  assert.equal(field(contract.GetPartnerGlanceResponseSchema, "assistant_group").number, 13);
  assert.equal(field(contract.PartnerGlanceRowSchema, "channel").number, 17);
  const channel = roundTrip(contract.PartnerGlanceRowSchema, { channel: { connectionKey: "connection", bindingKey: "binding",
    displayName: "Local plugin", pinned: true, sessionRevision: { value: 7n }, activityAt: { seconds: 123n } } }).channel;
  assert.equal(channel.pinned, true);
  const selection = { partnerId: "owner", partnerRevision: { value: 4n }, sessionId: "channel", targetId: "guest",
    generation: 3n, bindingKey: channel.bindingKey };
  const pin = roundTrip(contract.SetPartnerChannelPinnedRequestSchema,
    { selection, expectedSessionRevision: channel.sessionRevision, pinned: false, operationId: "unpin" });
  assert.equal(pin.expectedSessionRevision.value, 7n);
  const history = roundTrip(contract.ReadPartnerChannelResponseSchema, {
    selection, messages: [{ cursor: 9n, assistant: true, text: "Done" }], nextBeforeCursor: 8n });
  assert.deepEqual(history.selection, pin.selection);
  assert.equal(history.nextBeforeCursor, 8n);
  assert.equal(history.messages[0].text, "Done");
  const assistantGroup = roundTrip(contract.GetPartnerGlanceRequestSchema, { assistantGroup: {
    hostServerId: "studio", roomId: "room", name: "Team", actorId: "assistant", assistant: true, accessRevision: 3n
  } }).assistantGroup;
  assert.equal(assistantGroup.assistant, true);
  assert.equal(assistantGroup.partnerId, "");
  const observed = roundTrip(contract.GetPartnerGlanceResponseSchema, { assistantGroup, rows: [{ sessionId: "local", group: assistantGroup }] });
  assert.equal(observed.partnerRevision, undefined);
  assert.equal(observed.rows[0].creatorPartnerId, undefined);
  assert.deepEqual(observed.rows[0].group, assistantGroup);
  assert.equal(roundTrip(contract.PartnerTaskGroupSchema, { partnerId: "ada", actorId: "member" }).assistant, false);
  assert.equal(field(contract.SessionSchema, "partner_snooze_allowed").proto.proto3Optional, true);
  assert.equal(field(contract.SessionSchema, "inbox_snooze_allowed").proto.proto3Optional, true);
  assert.deepEqual(fields(contract.PartnerGlanceWorkspaceSchema).map(candidate => candidate.name),
    ["owner", "project_names", "automations", "channels"]);
  assert.equal(field(contract.PartnerGlanceWorkspaceSchema, "channels").number, 4);
  assert.equal(field(contract.PartnerWorkbenchSnapshotSchema, "channels").number, 13);
  assert.deepEqual(fields(contract.PartnerWorkspaceChannelSchema).map(candidate => candidate.name),
    ["channel", "runtime_status", "display_name"]);
  const row = { channel: contract.MessagingChannel.WECOM, runtimeStatus: contract.MessagingConnectionRuntimeStatus.AUTH_LOSS, displayName: "Support" };
  assert.deepEqual(contract.partnerWorkspaceChannelLabel(row, "en"), { name: "WeCom · Support", status: "Authorization required" });
  assert.deepEqual(contract.partnerWorkspaceChannelLabel(row, "zh-CN"), { name: "企业微信 · Support", status: "需要重新授权" });
  assert.deepEqual(contract.partnerWorkspaceChannelLabel({ ...row, channel: 900, runtimeStatus: 900, displayName: "" }, "en"),
    { name: "Unknown channel", status: "Status unknown" });
  assert.deepEqual(fields(contract.PartnerGlanceAutomationSchema).map(candidate => candidate.name),
    ["routine_id", "schedule_id", "title", "enabled", "state", "next_run_at", "writable_routine_revision"]);
  assertNoFields([contract.PartnerGlanceWorkspaceSchema, contract.PartnerGlanceAutomationSchema, contract.PartnerWorkbenchOwnerSchema,
    contract.PartnerWorkspaceChannelSchema],
    ["prompt", "instruction", "absolute_path", "workspace_root", "last_run_summary", "credential", "auth_key"]);
});

test("Collaboration exposes exact Goal, worker, lifecycle, and Queue CAS authority without private runtime data", () => {
  assert.deepEqual([...fieldNames(contract.PreviewCollaborationWorkerProjectRequestSchema)], ["lead", "target_id", "workspace"]);
  assert.deepEqual([...fieldNames(contract.PreviewCollaborationWorkerProjectResponseSchema)], [
    "target_id", "target_revision", "backend_id", "backend_generation", "working_directory",
    "source_commit", "default_permission_mode", "project_fingerprint", "source_ref", "source_kind"
  ]);
  assert.deepEqual([...fieldNames(contract.CollaborationWorkerWorkspaceRequestSchema)], [
    "working_directory", "create_worktree", "source_ref"
  ]);
  assert.deepEqual([...fieldNames(contract.CollaborationWorkerWorkspaceSchema)], [
    "working_directory", "worktree_path", "source_ref", "source_kind"
  ]);
  for (const [schema, refNumber, kindNumber] of [
    [contract.PreviewCollaborationWorkerProjectResponseSchema, 9, 10],
    [contract.CollaborationWorkerWorkspaceSchema, 3, 4]
  ]) {
    assert.equal(schema.fields.find(field => field.name === "source_ref").number, refNumber);
    assert.equal(schema.fields.find(field => field.name === "source_kind").number, kindNumber);
    const kind = contract.CollaborationWorkerSourceKind;
    for (const selection of [
      { sourceKind: kind.REMEMBERED, sourceRef: "refs/heads/topic" },
      { sourceKind: kind.EXPLICIT, sourceRef: "refs/remotes/origin/review" },
      { sourceKind: kind.CURRENT }, { sourceKind: kind.NO_PREFERENCE }, { sourceKind: kind.UNAVAILABLE_PREFERENCE }
    ]) {
      const result = fromBinary(schema, toBinary(schema, create(schema, selection)));
      assert.equal(result.sourceRef, selection.sourceRef);
      assert.equal(result.sourceKind, selection.sourceKind);
    }
  }
  assert.deepEqual([...methodNames(contract.CollaborationService)], [
    "listCollaborationPartners",
    "listCollaborationExecutionTargets",
    "previewCollaborationWorkerProject",
    "managePairedWorker",
    "getPairedWorkerOperation",
    "forwardPairedWorkerTool",
    "listCollaborationGoals",
    "getCollaborationGoal",
    "createCollaborationGoal",
    "setCollaborationGoalStatus",
    "createCollaborationWorker",
    "updateCollaborationWorker",
    "focusCollaborationWorker",
    "wakeCollaborationWorker",
    "stopCollaborationWorker",
    "releaseCollaborationWorker",
    "archiveCollaborationWorker",
    "sendCollaborationWorkerMessage",
    "interruptCollaborationWorker",
    "editCollaborationDispatch",
    "cancelCollaborationDispatch",
    "mergeCollaborationDispatches"
  ]);
  assertNoFields([
    contract.CollaborationGoalSchema,
    contract.CollaborationWorkerRouteSchema,
    contract.CollaborationWorkerSchema,
    contract.CollaborationDispatchSchema,
    contract.CollaborationGoalTreeSchema,
    contract.CollaborationGoalAccessSchema,
    contract.ListCollaborationGoalsRequestSchema,
    contract.WorkerDispatchReceiptSchema,
    contract.GetCollaborationGoalRequestSchema,
    contract.CreateCollaborationWorkerRequestSchema,
    contract.WakeCollaborationWorkerRequestSchema,
    contract.ReleaseCollaborationWorkerRequestSchema
  ], [
    "absolute_path", "workspace_root", "credential", "credential_reference_id",
    "auth_key", "private_runtime_handle", "native_reference", "raw_error", "error_message"
  ]);
  assert.equal(field(contract.CollaborationGoalSchema, "maximum_workers").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerSchema, "parent_worker_id").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerSchema, "session_id").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerSchema, "session_generation").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerSchema, "backend_instance_generation").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerRouteSchema, "provider_id").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerRouteSchema, "model_id").proto.proto3Optional, true);
  assert.equal(field(contract.CollaborationWorkerRouteSchema, "effort").proto.proto3Optional, true);
  assert.equal(field(contract.FocusCollaborationWorkerRequestSchema, "worker_id").proto.proto3Optional, true);
  assert.equal(field(contract.FocusCollaborationWorkerRequestSchema, "expected_worker_revision").proto.proto3Optional, true);
  assert.equal(field(contract.StopCollaborationWorkerRequestSchema, "expected_session_generation").proto.proto3Optional, true);
  assert.deepEqual(fields(contract.ListCollaborationGoalsRequestSchema).map((candidate) => candidate.name), [
    "session_id", "include_archived", "dispatch_run_ids", "expected_lead_generation"
  ]);
  assert.equal(field(contract.ListCollaborationGoalsRequestSchema, "expected_lead_generation").proto.proto3Optional, true);
  assert.deepEqual(fields(contract.ListCollaborationGoalsResponseSchema).map(candidate => candidate.name), [
    "access", "dispatch_receipts"
  ]);
  assert.deepEqual(fields(contract.WorkerDispatchReceiptSchema).map(candidate => candidate.name), [
    "lead_session_id", "lead_generation", "run_id", "attempt_id", "goal_id", "worker_id", "worker_session_id", "label", "device_id",
    "reply_access_block", "delivered"
  ]);
  assert.equal(field(contract.WorkerDispatchReceiptSchema, "device_id").proto.proto3Optional, true);
  assert.deepEqual(fields(contract.GetCollaborationGoalRequestSchema).map((candidate) => candidate.name), [
    "goal_id", "viewer_session_id"
  ]);
  assert.equal(field(contract.CollaborationGoalAccessSchema, "worker_id").proto.proto3Optional, true);
});

test("discovery metadata is a closed public allowlist", () => {
  assert.deepEqual(fields(contract.DiscoveredNodeSchema).map((candidate) => candidate.name), [
    "server_id", "display_name", "origin", "version", "api_version", "pairing_enabled", "last_seen",
    "endpoint_public_key", "connection_kinds", "connection_directory_revision"
  ]);
  assert.deepEqual(fields(contract.LanDiscoveryDatagramSchema).map((candidate) => candidate.name), [
    "magic", "protocol_version", "nonce", "kind", "node"
  ]);
});

test("LAN discovery performs bounded binary round trips on administratively scoped multicast", () => {
  const nonce = Uint8Array.from(
    { length: contract.LAN_DISCOVERY_NONCE_BYTES },
    (_, index) => index
  );
  assert.deepEqual(
    contract.decodeLanDiscoveryDatagram(contract.encodeLanDiscoveryQuery(nonce), 1),
    { kind: "query", nonce }
  );

  const announced = {
    serverId: "node-1",
    displayName: "Local node",
    origin: "http://192.168.10.12:43180",
    version: "1.0.0",
    apiVersion: contract.JOKO_API_VERSION,
    pairingEnabled: true,
    lastSeen: 10
  };
  const bytes = contract.encodeLanDiscoveryAnnouncement(nonce, announced);
  assert.ok(bytes.byteLength <= contract.LAN_DISCOVERY_MAX_DATAGRAM_BYTES);
  assert.equal(contract.JOKO_API_VERSION, "joko.v1");
  assert.deepEqual(contract.decodeLanDiscoveryDatagram(bytes, 20), {
    kind: "announce",
    nonce,
    node: { ...announced, lastSeen: 20 }
  });
  assert.match(contract.LAN_DISCOVERY_GROUP, /^239\.(?:\d{1,3}\.){2}\d{1,3}$/u);
});

test("proto3 optional scalars preserve absent values separately from explicit zero values", () => {
  const cases = [
    [contract.RetryChangedEventSchema, "maxAttempts", "max_attempts", 0],
    [contract.BackgroundTaskSchema, "progressRatio", "progress_ratio", 0],
    [contract.SessionContextStateSchema, "compacting", "compacting", false],
    [contract.MoveSessionProjectMutationSchema, "projectId", "project_id", ""],
    [contract.NativeSessionCatalogEntrySchema, "workingDirectory", "working_directory", ""],
    [contract.NativeSessionCatalogEntrySchema, "existingSessionId", "existing_session_id", ""],
    [contract.NativeSessionCatalogEntrySchema, "sourceSizeBytes", "source_size_bytes", 0n],
    [contract.QuestionSingleChoiceInputSchema, "allowOther", "allow_other", false],
    [contract.QuestionMultipleChoiceInputSchema, "allowOther", "allow_other", false],
    [contract.QuestionMultipleChoiceAnswerSchema, "otherText", "other_text", ""],
    [contract.BackendMemorySettingsSchema, "entryCount", "entry_count", 0n],
    [contract.MemoryResetResultSchema, "removedEntries", "removed_entries", 0n],
    [contract.MemoryResetResultSchema, "removedTargets", "removed_targets", 0n]
  ];
  for (const [schema, property, wireName, explicitZero] of cases) {
    assert.equal(field(schema, wireName).proto.proto3Optional, true);
    const absent = roundTrip(schema, {});
    const present = roundTrip(schema, { [property]: explicitZero });
    assert.equal(Object.hasOwn(absent, property), false, `${schema.typeName}.${property} absent`);
    assert.equal(present[property], explicitZero, `${schema.typeName}.${property} explicit zero`);
    assert.equal(Object.hasOwn(present, property), true, `${schema.typeName}.${property} present`);
    assert.ok(toBinary(schema, present).byteLength > 0);
  }
});

test("typed unions retain their exact branch membership", () => {
  const cases = [
    [contract.CapabilityOptionsSchema, "kind", [
      "session", "turn", "input", "model", "permission", "context", "workspace", "interaction", "runtime", "tool"
    ]],
    [contract.InteractionSchema, "request", ["permission", "question", "plan_review", "extension_ui"]],
    [contract.PermissionSubjectSchema, "kind", ["file", "command", "mcp", "browser", "custom_tool", "resource"]],
    [contract.DisplayArgumentSchema, "value", ["text", "number", "integer", "boolean", "blob", "null", "composite"]],
    [contract.QuestionFieldSchema, "input", ["text", "single_choice", "multiple_choice", "boolean"]],
    [contract.InteractionResolutionSchema, "decision", [
      "permission", "question", "plan_review", "extension_ui", "dismissal"
    ]],
    [contract.QuestionAnswerSchema, "value", ["text", "boolean", "single_choice", "multiple_choice"]],
    [contract.QuestionSingleChoiceAnswerSchema, "selection", ["choice_id", "other_text"]],
    [contract.ExtensionUiResolutionSchema, "result", ["value", "confirmed", "cancelled"]],
    [contract.WatchRemoteHostsResponseSchema, "update", ["snapshot", "change"]],
    [contract.BrowserTakeoverActionMutationSchema, "action", [
      "mouse_click", "scroll", "key_press", "text_input", "navigate", "navigation_command", "mouse_move", "mouse_drag"
    ]],
    [contract.FilePreviewSchema, "content", ["text", "image", "blob", "binary"]],
    [contract.SearchSessionMessagesRequestSchema, "scope", ["session_id", "target_id", "owner"]],
    [contract.ResourceAcquisitionSourceSchema, "source", ["local", "npm", "git"]],
    [contract.AndroidDeviceSelectionSchema, "choice", ["automatic", "device_serial"]],
    [contract.AndroidAdbPathSelectionSchema, "choice", ["automatic", "server_path"]],
    [contract.PiEventMetadataSchema, "payload", [
      "rpc_acknowledgement", "native_state", "message_lifecycle", "tool_lifecycle", "bash_update",
      "queue_update", "compaction_update", "retry_update", "session_identity_update", "session_tree_update",
      "command_catalog_update", "extension_ui_effect", "resource_update", "model_update", "diagnostic"
    ]]
  ];
  for (const [schema, name, expected] of cases) {
    assert.deepEqual(oneofMembers(schema, name), expected, `${schema.typeName}.${name}`);
  }
});

test("retired question-answer tags cannot decode as current typed selections", () => {
  const oldSingleChoice = fromBinary(
    contract.QuestionAnswerSchema,
    Uint8Array.from([0x5a, 0x04, 0x66, 0x61, 0x73, 0x74])
  );
  const oldMultipleChoice = fromBinary(
    contract.QuestionAnswerSchema,
    Uint8Array.from([0x62, 0x05, 0x0a, 0x03, 0x77, 0x65, 0x62])
  );
  assert.equal(oldSingleChoice.value.case, undefined);
  assert.equal(oldMultipleChoice.value.case, undefined);
});

test("durable and cross-process field numbers remain stable", () => {
  const expected = [
    [contract.InputContentSchema, "quotes_encoded", 2],
    [contract.InputContentSchema, "pasted_text_ranges", 3],
    [contract.InputContentSchema, "mention_ranges", 4],
    [contract.InputContentSchema, "message_references", 7],
    [contract.InputMessageReferenceSchema, "start", 1],
    [contract.InputMessageReferenceSchema, "end", 2],
    [contract.InputMessageReferenceSchema, "source_session_id", 3],
    [contract.InputMessageReferenceSchema, "message_id", 4],
    [contract.InputMessageReferenceSchema, "event_id", 5],
    [contract.MessageStartedEventSchema, "automation_origin", 6],
    [contract.MessageStartedEventSchema, "user_input_accepted", 11],
    [contract.EditQueueItemMutationSchema, "text_splices", 5],
    [contract.MessageCompletedEventSchema, "usage", 4],
    [contract.MessageCompletedEventSchema, "generation_duration_ms", 6],
    [contract.MessageCompletedEventSchema, "generation_reliable", 7],
    [contract.MessageCompletedEventSchema, "blocks", 9],
    [contract.QuestionAnswerSchema, "single_choice", 15],
    [contract.QuestionAnswerSchema, "multiple_choice", 16],
    [contract.NativeSessionCatalogEntrySchema, "native_session_id", 1],
    [contract.NativeSessionCatalogEntrySchema, "native_reference", 2],
    [contract.NativeSessionCatalogEntrySchema, "working_directory", 4],
    [contract.NativeSessionCatalogEntrySchema, "project_directory", 5],
    [contract.NativeSessionCatalogEntrySchema, "placement", 8],
    [contract.NativeSessionCatalogEntrySchema, "target_id", 9],
    [contract.NativeSessionCatalogEntrySchema, "project_target_id", 10],
    [contract.NativeSessionCatalogEntrySchema, "existing_session_id", 11],
    [contract.NativeSessionCatalogEntrySchema, "source_size_bytes", 13],
    [contract.ScanNativeSessionCatalogRequestSchema, "backend_id", 1],
    [contract.ScanNativeSessionCatalogRequestSchema, "force", 2],
    [contract.ScanNativeSessionCatalogResponseSchema, "entries", 1],
    [contract.ScanNativeSessionCatalogResponseSchema, "rejected_count", 2],
    [contract.ScanNativeSessionCatalogResponseSchema, "existing_count", 3],
    [contract.SettingsSnapshotSchema, "personalization", 13],
    [contract.SettingsSnapshotSchema, "language_tools", 24],
    [contract.SettingsSnapshotSchema, "agent_resource", 25],
    [contract.SettingsSnapshotSchema, "collaboration", 26],
    [contract.SettingsSnapshotSchema, "git_safety", 27],
    [contract.SettingsSnapshotSchema, "auxiliary_text", 30],
    [contract.OperationMutationSchema, "update_auxiliary_text_settings", 179],
    [contract.OperationMutationSchema, "update_personalization_settings", 144],
    [contract.OperationMutationSchema, "update_language_tool_settings", 161],
    [contract.OperationMutationSchema, "update_agent_resource_settings", 163],
    [contract.OperationMutationSchema, "update_collaboration_settings", 164],
    [contract.OperationMutationSchema, "update_git_safety_settings", 165],
    [contract.OperationMutationSchema, "cleanup_git_safety_savepoints", 166],
    [contract.OperationMutationSchema, "start_extension_package_export", 194],
    [contract.OperationMutationSchema, "cancel_extension_package_export", 195],
    [contract.OperationMutationSchema, "apply_skill_draft", 196],
    [contract.OperationMutationSchema, "set_skill_enabled", 197],
    [contract.OperationMutationSchema, "delete_skill", 198],
    [contract.OperationMutationSchema, "add_skill_market_source", 199],
    [contract.OperationMutationSchema, "refresh_skill_market_source", 200],
    [contract.OperationMutationSchema, "remove_skill_market_source", 201],
    [contract.OperationMutationSchema, "install_skill_market_plan", 202],
    [contract.OperationMutationSchema, "enable_skill_market_sync", 203],
    [contract.OperationMutationSchema, "disable_skill_market_sync", 204],
    [contract.OperationMutationSchema, "enqueue_skill_market_sync", 205],
    [contract.OperationMutationSchema, "cancel_skill_market_sync", 206],
    [contract.OperationMutationSchema, "retry_skill_market_sync", 207],
    [contract.OperationResultSchema, "skill", 35],
    [contract.ListSkillFilesRequestSchema, "page", 3],
    [contract.ListSkillFilesResponseSchema, "page", 2],
    [contract.ListSkillRecoveriesRequestSchema, "page", 1],
    [contract.ListSkillRecoveriesResponseSchema, "page", 2],
    [contract.ExtensionCatalogEntrySchema, "library", 22]
  ];
  for (const [schema, name, number] of expected) {
    assert.equal(field(schema, name).number, number, `${schema.typeName}.${name}`);
  }
});

test("Extension package export contracts preserve exact local authority and durable control", () => {
  const methods = methodNames(contract.ExtensionService);
  assert.equal(methods.has("getExtensionPackageExportPreview"), true);
  assert.equal(methods.has("listExtensionPackageExports"), true);
  assert.equal(methods.has("getExtensionPackageExport"), true);
  const authority = {
    extensionId: "extension_0123456789abcdef0123456789abcdef",
    extensionRevision: { value: 7n },
    resourceId: "resource-package",
    resourceRevision: { value: 5n },
    discoveredRevision: `sha256:${"a".repeat(64)}`,
    backendId: "pi",
    backendRevision: { value: 9n },
    backendGeneration: 3n,
    packageName: "@sample/exportable",
    packageVersion: "1.2.3"
  };
  const preview = roundTrip(contract.ExtensionPackageExportPreviewSchema, {
    authority,
    archiveFormat: "npm-tar-gzip",
    fileName: "sample-exportable-1.2.3.tgz",
    maximumEntries: 10_000,
    maximumUncompressedBytes: 67_108_864n,
    localOnly: true
  });
  assert.equal(preview.authority.backendGeneration, 3n);
  assert.equal(preview.authority.discoveredRevision, authority.discoveredRevision);
  assert.equal(preview.localOnly, true);

  const start = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "startExtensionPackageExport", value: {
      extensionId: authority.extensionId,
      expectedExtensionRevision: authority.extensionRevision,
      resourceId: authority.resourceId,
      expectedResourceRevision: authority.resourceRevision,
      backendId: authority.backendId,
      expectedBackendRevision: authority.backendRevision,
      expectedBackendGeneration: authority.backendGeneration
    } }
  });
  assert.equal(start.payload.case, "startExtensionPackageExport");
  assert.equal(start.payload.value.expectedBackendGeneration, 3n);
  const cancel = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "cancelExtensionPackageExport", value: { exportId: "export-1", expectedRevision: { value: 4n } } }
  });
  assert.equal(cancel.payload.case, "cancelExtensionPackageExport");
  assert.equal(cancel.payload.value.expectedRevision.value, 4n);
});

test("Extension Library keeps management paths separate from sandboxed relative-key operations", () => {
  const methods = methodNames(contract.ExtensionService);
  for (const name of [
    "getExtensionLibraryOverview",
    "validateExtensionLibraryLocation",
    "relocateExtensionLibrary",
    "rebindExtensionLibrary",
    "unbindExtensionLibrary",
    "repairExtensionLibraryState",
    "repairExtensionLibraryMetadata",
    "trashExtensionLibrary",
    "listExtensionLibraryTrash",
    "restoreExtensionLibraryTrash",
    "purgeExtensionLibraryTrash",
    "listExtensionLibraryGrace",
    "rollbackExtensionLibrary",
    "purgeExpiredExtensionLibraries",
    "openExtensionLibrary",
    "callExtensionLibrary",
    "closeExtensionLibrary"
  ]) assert.equal(methods.has(name), true, name);

  assert.deepEqual(oneofMembers(contract.ExtensionLibraryCallSchema, "operation"), [
    "read", "write", "stat", "list", "mkdir", "delete", "rename",
    "write_begin", "write_chunk", "write_commit", "write_abort",
    "sql_open", "sql_execute", "sql_batch", "sql_migrate", "sql_backup", "sql_check", "sql_close"
  ]);
  assert.deepEqual(oneofMembers(contract.ExtensionLibrarySqlValueSchema, "value"), [
    "null_value", "number_value", "integer_value", "text_value", "blob_value"
  ]);
  assertNoFields([
    contract.ExtensionLibrarySessionSchema,
    contract.ExtensionLibraryCallSchema,
    contract.ExtensionLibraryCallResultSchema,
    contract.OpenExtensionLibraryRequestSchema,
    contract.CallExtensionLibraryRequestSchema
  ], ["absolute_path", "library_root", "owner_id", "binding_path", "credential"]);

  const call = roundTrip(contract.ExtensionLibraryCallSchema, {
    operation: { case: "sqlExecute", value: {
      handleId: "db-1",
      statement: {
        sql: "SELECT ?, ?",
        parameters: [
          { value: { case: "integerValue", value: "9223372036854775807" } },
          { value: { case: "blobValue", value: Uint8Array.from([1, 2, 3]) } }
        ]
      }
    } }
  });
  assert.equal(call.operation.case, "sqlExecute");
  assert.equal(call.operation.value.statement.parameters[0].value.value, "9223372036854775807");
  assert.deepEqual([...call.operation.value.statement.parameters[1].value.value], [1, 2, 3]);
});

test("Skill management is path-private and mutations retain exact revision authority", () => {
  const methods = methodNames(contract.SkillService);
  for (const name of [
    "listSkills", "openSkill", "listSkillFiles", "readSkillFile", "getSkillDiff",
    "prepareSkillFileEdit", "prepareSkillRename", "listSkillRecoveries", "closeSkill"
  ]) assert.equal(methods.has(name), true, name);

  assertNoFields([
    contract.SkillDescriptorSchema,
    contract.SkillMetadataSchema,
    contract.SkillFileEntrySchema,
    contract.SkillDiffChangeSchema,
    contract.SkillSessionSchema,
    contract.SkillDraftSchema,
    contract.SkillRecoverySchema,
    contract.SkillMutationResultSchema,
    contract.ListSkillsRequestSchema,
    contract.OpenSkillRequestSchema,
    contract.ListSkillFilesRequestSchema,
    contract.ReadSkillFileRequestSchema,
    contract.GetSkillDiffRequestSchema,
    contract.PrepareSkillRenameRequestSchema,
    contract.CloseSkillRequestSchema
  ], [
    "path", "absolute_path", "local_path", "source_path", "root", "workspace_root",
    "candidate_path", "recovery_path", "owner_id", "credential", "credential_value"
  ]);

  const descriptor = {
    skillId: "resource-skill",
    backendId: "pi",
    scope: contract.ResourceScope.GLOBAL,
    name: "review-helper",
    sourceLabel: "review-helper",
    state: contract.ResourceState.LOADED,
    enabled: true,
    canToggle: true,
    contentAvailable: true,
    canEdit: true,
    canDelete: true,
    entityVersion: { revision: { value: 9007199254740993n }, generation: 0n },
    approvedRevision: `sha256:${"a".repeat(64)}`
  };
  const session = roundTrip(contract.SkillSessionSchema, {
    sessionId: "skill_session_0123456789abcdef0123456789abcdef",
    skill: descriptor,
    observedRevision: `sha256:${"b".repeat(64)}`,
    dirty: true,
    baselineAvailable: true,
    diff: { available: true, changes: [{ key: "SKILL.md", kind: contract.SkillDiffChangeKind.MODIFIED, unifiedDiff: "-old\n+new\n" }] }
  });
  assert.equal(session.skill.entityVersion.revision.value, 9007199254740993n);
  assert.equal(fieldNames(contract.SkillSessionSchema).has("files"), false);
  const listing = roundTrip(contract.ListSkillFilesResponseSchema, {
    files: [{ key: "references/guide.md", name: "guide.md", kind: contract.SkillFileKind.FILE, size: 42n, editable: true }],
    page: { totalSize: 1n }
  });
  assert.equal(listing.files[0].key, "references/guide.md");

  const apply = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "applySkillDraft", value: { draftId: "skill_draft_0123456789abcdef0123456789abcdef" } }
  });
  const toggle = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "setSkillEnabled", value: {
      skillId: descriptor.skillId,
      expectedResourceRevision: descriptor.entityVersion.revision,
      enabled: false
    } }
  });
  const remove = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "deleteSkill", value: { sessionId: session.sessionId, confirmation: descriptor.name } }
  });
  assert.equal(apply.payload.case, "applySkillDraft");
  assert.equal(toggle.payload.value.expectedResourceRevision.value, 9007199254740993n);
  assert.equal(remove.payload.value.confirmation, descriptor.name);
});

test("Skill market contracts preserve exact source, install, and durable sync authority without leaking service paths", () => {
  const methods = methodNames(contract.SkillService);
  for (const name of [
    "getSkillMarketGitPreflight", "listSkillMarketSources", "listSkillMarketCatalog", "getSkillMarketEntry",
    "openSkillMarketPreview", "listSkillMarketPreviewFiles", "readSkillMarketPreviewFile", "closeSkillMarketPreview",
    "createSkillMarketInstallPlan", "getSkillMarketInstallPlan", "closeSkillMarketInstallPlan",
    "listSkillMarketSyncPolicies", "listSkillMarketSyncJobs", "getSkillMarketSyncJob"
  ]) assert.equal(methods.has(name), true, name);

  assertNoFields([
    contract.SkillMarketSourceDescriptorSchema,
    contract.SkillMarketEntrySchema,
    contract.SkillMarketPreviewSchema,
    contract.SkillMarketPreviewFileSchema,
    contract.SkillMarketInstallPlanSchema,
    contract.SkillMarketInstallPreviewSchema,
    contract.SkillMarketCurrentResourceSchema,
    contract.SkillMarketSyncPolicySchema,
    contract.SkillMarketSyncJobSchema,
    contract.ListSkillMarketSourcesResponseSchema,
    contract.ListSkillMarketCatalogResponseSchema,
    contract.OpenSkillMarketPreviewResponseSchema,
    contract.CreateSkillMarketInstallPlanResponseSchema
  ], [
    "path", "server_path", "absolute_path", "source_path", "archive_path", "cache_root",
    "generation", "generation_path", "candidate_path", "workspace_root", "credential", "credential_value"
  ]);

  const identity = {
    sourceId: "skill_market_source_0123456789abcdef0123456789abcdef",
    sourceRevision: { value: 9007199254740993n },
    entryId: "skill_market_entry_0123456789abcdef0123456789abcdef",
    entryRevision: { value: 9007199254740995n },
    contentRevision: `sha256:${"a".repeat(64)}`
  };
  const entry = roundTrip(contract.SkillMarketEntrySchema, {
    identity,
    slug: "writer",
    name: "Writer",
    description: "Writing helper",
    category: "Writing",
    tags: ["writing"],
    version: "1.2.3",
    downloads: 42n,
    trendScore: 3.5,
    archiveBytes: 1024n,
    sourceName: "team-skills",
    sourceState: contract.SkillMarketSourceState.READY
  });
  assert.equal(entry.identity.sourceRevision.value, 9007199254740993n);
  assert.equal(entry.identity.entryRevision.value, 9007199254740995n);

  const globalTarget = roundTrip(contract.SkillMarketInstallTargetSchema, {
    backendId: "pi",
    scope: contract.ResourceScope.GLOBAL
  });
  assert.equal(globalTarget.targetId, undefined);
  assert.equal(globalTarget.relativeParent, undefined);
  const customTarget = roundTrip(contract.SkillMarketInstallTargetSchema, {
    backendId: "pi",
    scope: contract.ResourceScope.PROJECT,
    targetId: "target-a",
    relativeParent: ".joko/skills"
  });
  assert.equal(customTarget.relativeParent, ".joko/skills");

  const mutations = [
    { case: "addSkillMarketSource", value: { source: { kind: { case: "local", value: { serverPath: "D:/selected/skills" } } }, expectedCatalogRevision: { value: 1n } } },
    { case: "refreshSkillMarketSource", value: { sourceId: identity.sourceId, expectedRevision: identity.sourceRevision } },
    { case: "removeSkillMarketSource", value: { sourceId: identity.sourceId, expectedRevision: identity.sourceRevision } },
    { case: "installSkillMarketPlan", value: { planId: "skill_market_install_0123456789abcdef0123456789abcdef", expectedCandidateRevision: identity.contentRevision, confirmReplacement: true } },
    { case: "enableSkillMarketSync", value: { resourceId: "resource-skill", expectedResourceRevision: { value: 7n }, target: customTarget } },
    { case: "disableSkillMarketSync", value: { resourceId: "resource-skill", expectedPolicyRevision: { value: 8n } } },
    { case: "enqueueSkillMarketSync", value: { resourceId: "resource-skill", expectedPolicyRevision: { value: 8n } } },
    { case: "cancelSkillMarketSync", value: { jobId: "skill_sync_0123456789abcdef0123456789abcdef", expectedRevision: { value: 9n } } },
    { case: "retrySkillMarketSync", value: { jobId: "skill_sync_0123456789abcdef0123456789abcdef", expectedRevision: { value: 10n } } }
  ];
  for (const payload of mutations) {
    const decoded = roundTrip(contract.OperationMutationSchema, { payload });
    assert.equal(decoded.payload.case, payload.case);
  }
});

test("auxiliary routing preserves ordered exact routes and independent revisions", () => {
  const models = [
    { backendId: "backend-a", providerId: "provider", modelId: "model" },
    { backendId: "backend-b", providerId: "provider", modelId: "model" }
  ];
  const value = roundTrip(contract.AuxiliaryTextSettingsSchema, {
    models, automaticModels: [models[1]],
    options: [{ route: models[0], available: false, unavailableReason: "Credentials are unavailable." }],
    revision: { value: 9007199254740993n }, runtimeRevision: "service-incarnation:7"
  });
  assert.deepEqual(value.models.map(({ backendId, providerId, modelId }) => ({ backendId, providerId, modelId })), models);
  assert.equal(value.revision.value, 9007199254740993n);
  assert.equal(value.runtimeRevision, "service-incarnation:7");
  assert.equal(value.options[0].available, false);
  const reset = roundTrip(contract.OperationMutationSchema, {
    payload: { case: "updateAuxiliaryTextSettings", value: { models: [], expectedRevision: { value: 8n } } }
  });
  assert.equal(reset.payload.case, "updateAuxiliaryTextSettings");
  assert.deepEqual(reset.payload.value.models, []);
  assert.equal(reset.payload.value.expectedRevision.value, 8n);
});

test("Browser page-open mutations carry one exact presentation target", () => {
  const target = field(contract.OpenBrowserPageMutationSchema, "presentation_target");
  assert.equal(target.number, 9);
  assert.equal(target.enum?.typeName, "joko.v1.BrowserAutomationTarget");
  const omitted = roundTrip(contract.OpenBrowserPageMutationSchema, {
    browserProviderId: "browser",
    sessionId: "session"
  });
  assert.equal(omitted.presentationTarget, contract.BrowserAutomationTarget.UNSPECIFIED);
  const external = roundTrip(contract.OpenBrowserPageMutationSchema, {
    browserProviderId: "browser",
    sessionId: "session",
    presentationTarget: contract.BrowserAutomationTarget.EXTERNAL
  });
  assert.equal(external.presentationTarget, contract.BrowserAutomationTarget.EXTERNAL);
  assert.equal(contract.BrowserAutomationTarget.USER_BROWSER, 3);
  assert.equal(field(contract.BrowserSettingsSchema, "use_real_profile").number, 13);
  assert.equal(field(contract.BrowserSettingsPatchSchema, "use_real_profile").number, 9);
  assert.equal(field(contract.BrowserSettingsPatchSchema, "use_real_profile").proto.proto3Optional, true);
  assert.equal(roundTrip(contract.BrowserSettingsPatchSchema, { browserProviderId: "browser" }).useRealProfile, undefined);
  assert.equal(roundTrip(contract.BrowserSettingsPatchSchema, { browserProviderId: "browser", useRealProfile: true }).useRealProfile, true);
  assert.equal(roundTrip(contract.BrowserSettingsSchema, { browserProviderId: "browser", automationTarget: contract.BrowserAutomationTarget.USER_BROWSER, useRealProfile: true }).useRealProfile, true);
});

test("public enum wire numbers remain stable", () => {
  const cases = [
    [contract.CapabilitySupport, {
      SUPPORTED: 1, UPSTREAM_MISSING: 2, NOT_IMPLEMENTED: 3, PLATFORM_LIMITED: 4,
      DISABLED_BY_POLICY: 5, TEMPORARILY_UNAVAILABLE: 6
    }],
    [contract.QueueDeliveryMode, { PROMPT: 1, STEER: 2, FOLLOW_UP: 3 }],
    [contract.QueueItemState, {
      ACCEPTED: 1, DISPATCHING: 2, BACKEND_ACCEPTED: 3, DISPATCH_UNKNOWN: 4,
      COMPLETED: 5, CANCELLED: 6, FAILED: 7
    }],
    [contract.PermissionMode, { ASK: 1, AUTO: 2, BYPASS_PERMISSIONS: 3 }],
    [contract.SessionAttentionAcknowledgementIntent, { VIEWED: 1, EXPLICIT: 2 }],
    [contract.ReviewFreshnessState, { CURRENT: 1, STALE: 2, UNAVAILABLE: 3 }],
    [contract.RemoteHostCapabilityKind, {
      CATALOG: 1, MANAGEMENT: 2, CONNECTION_CONTROL: 3, CONNECTION_TEST: 4, TRUST_RESET: 5
    }],
    [contract.RemoteHostStatus, { DISCONNECTED: 1, CONNECTING: 2, AUTHENTICATING: 3, READY: 4, FAILED: 5 }],
    [contract.RemoteHostFailureCode, {
      ABORTED: 1, AUTHENTICATION_FAILED: 2, CONNECTION_FAILED: 3, CONNECTION_TIMEOUT: 4,
      CONNECTOR_PROTOCOL: 5, CONNECTOR_UNAVAILABLE: 6, HOST_KEY_CHANGED: 7, HOST_KEY_CONFLICT: 8,
      HOST_KEY_INVALID: 9, HOST_KEY_MISSING: 10, HOST_KEY_STORE_CORRUPT: 11,
      HOST_KEY_STORE_MISSING: 12, HOST_KEY_STORE_UNREADABLE: 13, HOST_KEY_STORE_WRITE_FAILED: 14
    }],
    [contract.RemoteHostChangeKind, { UPSERTED: 1, DELETED: 2 }],
    [contract.CompactionState, { STARTED: 1, COMPLETED: 2, NO_OP: 3, ABORTED: 4, FAILED: 5 }],
    [contract.CompactSessionOutcome, { COMPACTED: 1, NOOP: 2 }],
    [contract.EntityKind, { DEVICE_CONTROL_RELATION: 23 }],
    [contract.GitDiffSource, { UNSTAGED: 1, STAGED: 2, COMMIT: 3, BRANCH: 4, LAST_TURN: 5, TURN_SET: 6 }],
    [contract.WorkspaceDiffAction, { STAGE: 1, UNSTAGE: 2, REVERT: 3 }],
    [contract.ResourceAcquisitionKind, { LOCAL: 1, NPM: 2, GIT: 3, EXTENSION_SOURCE: 4, SKILL_MARKET: 5 }],
    [contract.SkillMarketSourceKind, { LOCAL: 1, GIT: 2 }],
    [contract.SkillMarketSort, { TRENDING: 1, DOWNLOADS: 2, UPDATED: 3, CREATED: 4 }],
    [contract.SkillMarketInstallAction, { INSTALL: 1, UPDATE: 2, REPLACE: 3 }],
    [contract.SkillMarketSyncJobState, {
      PENDING_REVALIDATION: 1, RUNNING: 2, CANCELLING: 3, SUCCEEDED: 4,
      UP_TO_DATE: 5, BLOCKED: 6, FAILED: 7, CANCELLED: 8
    }],
    [contract.ResourceKind, { THEME: 5 }],
    [contract.ResourceCompatibility, { SUPPORTED: 1, PARTIAL: 2, UNSUPPORTED: 3, UNKNOWN: 4 }],
    [contract.ResourcePackageWarning, { LIFECYCLE_SCRIPTS_DISABLED: 4 }],
    [contract.NativeSessionCandidateState, { READY: 1, ERROR: 2 }],
    [contract.NativeSessionPlacement, { PROJECT: 1, DIALOGUE: 2 }],
    [contract.ToolProviderKind, { ANDROID: 6 }],
    [contract.AndroidAutomationRuntimeState, { CHECKING: 2, PREPARING: 3 }],
    [contract.BrowserBackendStatus, { READY: 1, RECOVERING: 2, DISCONNECTED: 3, UNAVAILABLE: 4, ERROR: 5 }],
    [contract.BrowserBackendFailureReason, {
      DISPOSING: 1, HOST_UNAVAILABLE: 2, START_FAILED: 3, STATUS_FAILED: 4, RECOVERY_FAILED: 5,
      EXTENSION_DISCONNECTED: 6, PLUGIN_MISSING: 7, BROWSER_MISSING: 8, PLUGIN_UPDATING: 9, PLUGIN_SELECTION_REQUIRED: 10
    }],
    [contract.ComputerAutomationUpdatePhase, { DOWNLOADING: 1, INSTALLING: 2, DONE: 3 }],
    [contract.WorkspaceEntryListingPolicy, { UNSPECIFIED: 0, DEFAULT: 1, DOCUMENT_TREE: 2, DOCUMENT_TREE_SHOW_IGNORED: 3 }],
    [contract.WorkspaceFileChangeKind, { CREATED: 1, MODIFIED: 2, DELETED: 3, RENAMED: 4, OVERFLOW: 5, RESYNC: 6 }],
    [contract.SessionMessageSearchRole, { USER: 1, ASSISTANT: 2 }],
    [contract.SessionMessageSearchKind, { TEXT_MESSAGE: 1 }],
    [contract.SessionMessageSearchSemanticMode, { HYBRID: 1, KEYWORD: 2 }],
    [contract.SessionMessageSearchSessionStatus, { ACTIVE: 1, ARCHIVED: 2 }],
    [contract.PiStateObservationSource, { DURABLE_RPC: 1, LIVE_RPC: 2 }],
    [contract.PiStateObservationCompleteness, { UNOBSERVED: 1, PARTIAL: 2, COMPLETE: 3, STALE: 4 }]
  ];
  for (const [actual, expected] of cases) {
    for (const [name, number] of Object.entries(expected)) {
      assert.equal(actual[name], number, name);
    }
  }
});

test("plugin form answers round trip text, unchecked boxes and nested rows", () => {
  const { entries } = roundTrip(contract.ExtensionFormValuesSchema, { entries: {
    title: { kind: { case: "text", value: "Original field" } },
    tasks: { kind: { case: "rows", value: { items: [{ entries: { selected: { kind: { case: "checked", value: false } } } }] } } }
  } });
  assert.deepEqual(entries.title.kind, { case: "text", value: "Original field" });
  assert.equal(entries.tasks.kind.case, "rows");
  assert.deepEqual(entries.tasks.kind.value.items[0].entries.selected.kind, { case: "checked", value: false });
});

test("local model migration distinguishes absent, explicitly empty and localized descriptions on the wire", () => {
  const roundTrip = (descriptions) => fromBinary(contract.SetupLocalModelDisplayPatchSchema,
    toBinary(contract.SetupLocalModelDisplayPatchSchema, create(contract.SetupLocalModelDisplayPatchSchema, { modelId: "local", descriptions })));
  assert.equal(roundTrip(undefined).descriptions, undefined);
  assert.deepEqual(roundTrip({ values: {} }).descriptions.values, {});
  const values = { en: "Local model", zh: "本地模型" };
  assert.deepEqual(roundTrip({ values }).descriptions.values, values);
});

test("group notifications retain bounded original message pointers across the v1 room response", () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", selfId: "reader", state: "active", revision: 14n,
    availability: "available", unreadCount: 1n, latestSequence: 311n, notifications: { mode: "all",
      alerts: [{ messageId: "answer", threadRootId: "root", sequence: 311n }] }, members: [{ id: "reader", kind: "human", state: "joined" }] });
  const result = fromBinary(contract.PartnerNetworkRoomSchema, toBinary(contract.PartnerNetworkRoomSchema, room));
  const position = result.notifications.alerts[0];
  assert.equal(contract.currentNetworkAlert(result, position), true);
  assert.equal(contract.currentNetworkAlert(result, { ...position, sequence: 310n }), false);
  assert.equal(contract.currentNetworkAlert(result, { ...position, threadRootId: "" }), false);
  result.notifications.mode = "none";
  assert.equal(contract.currentNetworkAlert(result, position), false);
});

test("group notifications carry only the personal revision and filter attention without clearing unread", () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", selfId: "reader", state: "active", revision: 14n,
    availability: "available", unreadCount: 1n, notifications: { mode: "mentions", revision: 2n, inherited: true },
    members: [{ id: "reader", kind: "human", state: "joined" }] });
  assert.equal(contract.partnerNetworkAttention(room), false);
  room.notifications.mentioned = true;
  assert.equal(contract.partnerNetworkAttention(room), true);
  const preference = contract.networkNotificationChange(room, "mentions");
  const encoded = toBinary(contract.ManagePartnerNetworkRequestSchema,
    create(contract.ManagePartnerNetworkRequestSchema, { roomId: room.id, action: "notifications", ...preference }));
  const wire = fromBinary(contract.PartnerNetworkGuestServiceManagePartnerNetworkRequestSchema, encoded);
  assert.equal(wire.expectedRevision, 0n);
  assert.equal(wire.notificationPreference.expectedRevision, 2n);
  assert.equal(wire.notificationPreference.mode, "mentions");
  room.notifications.inherited = false;
  assert.equal(contract.networkNotificationChange(room, "mentions"), undefined);
  room.notifications.mode = "none";
  assert.equal(contract.partnerNetworkAttention(room), false);
  assert.equal(room.unreadCount, 1n);
  room.notifications.mode = "all";
  assert.equal(contract.partnerNetworkAttention(room), true);
  room.availability = "denied";
  assert.equal(contract.partnerNetworkAttention(room), false);
  assert.equal(contract.networkNotificationChange(room, "none"), undefined);
  assert.equal(contract.partnerNetworkDirectoryRoom(room).notifications, undefined);
});

test("message readers keep the current author and reject leaked lists, stale rooms and late confirmations", async () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", joinId: "joined", selfId: "sender",
    hostServerId: "host", availability: "available", state: "active", revision: 3n, members: [{ id: "sender", kind: "human", state: "joined" }] });
  const own = create(contract.PartnerNetworkMessageSchema, { id: "question", authorId: "sender", readByOthers: false });
  const query = create(contract.GetPartnerNetworkRequestSchema, { roomId: "original", joinId: "joined", readersMessageId: own.id });
  assert.equal(fromBinary(contract.PartnerNetworkGuestServiceGetPartnerNetworkRequestSchema,
    toBinary(contract.GetPartnerNetworkRequestSchema, query)).readersMessageId, own.id);
  const bytes = toBinary(contract.PartnerNetworkMessageSchema, own);
  assert.equal(fromBinary(contract.PartnerNetworkMessageSchema, bytes).readByOthers, false);
  assert.equal(contract.canViewPartnerReaders(room, own), true);
  for (const change of [{ deleted: true }, { authorId: "other" }, { kind: "thread-share" }, { readByOthers: undefined }]) {
    assert.equal(contract.canViewPartnerReaders(room, { ...own, ...change }), false);
  }
  let settle;
  const controller = new AbortController();
  const panel = new contract.PartnerMessageReaders({ getPartnerNetwork(request) {
    assert.deepEqual(request, { roomId: "original", joinId: "joined", readersMessageId: own.id });
    return new Promise(resolve => { settle = resolve; });
  } }, controller.signal, () => {});
  const counts = { messageId: own.id, readCount: 37, eligibleCount: 180, listed: false };
  const response = (messageReaders, current = room) => ({ snapshot: create(contract.PartnerNetworkSnapshotSchema, { room: current, messageReaders }) });
  for (const bad of [response({ ...counts, readers: [{ actorId: "peer" }] }), response({ ...counts, messageId: "other" }),
    response(counts, { ...room, joinId: "replacement" }), response(counts, { ...room, revision: 2n })]) {
    const reply = panel.show(room, own);
    settle(bad); await reply;
    assert.equal(panel.failed, true);
    assert.equal(panel.result, undefined);
  }
  const delayed = panel.show(room, own), previous = settle;
  const active = panel.show(room, own);
  settle(response(counts)); await active;
  previous(response({ ...counts, readCount: 0 })); await delayed;
  assert.equal(panel.result.readCount, 37);
  assert.equal(panel.current(room, [own]), own);
  panel.sync(room, panel.current(room, [{ ...own, deleted: true }]));
  assert.equal(panel.open, false);
  assert.equal(panel.result, undefined);
});

test("personal mention reveal moves to the nearest edge only when the original needs it", () => {
  const delta = contract.partnerMentionRevealDelta;
  for (const [top, height] of [[15, 20], [0, 100], [80, 20], [-90, 200], [0, 200], [-.3, 10], [.4, 102]]) {
    assert.equal(delta(top, height, 100), 0);
  }
  assert.equal(delta(-10, 50, 100), -10);
  assert.equal(delta(90, 30, 100), 20);
  assert.equal(delta(120, 25, 100), 45);
  assert.equal(delta(-130, 200, 100), -30);
  assert.equal(delta(30, 200, 100), 30);
  assert.equal(delta(80, 0, 100), undefined);
  assert.equal(delta(NaN, 20, 100), undefined);
});

test("personal mention alerts span pages, dismiss once per owner, and leave all read receipts untouched", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const room = create(contract.PartnerNetworkRoomSchema, { id: "hint", joinId: "joined", selfId: "me", hostServerId: "host",
    availability: "available", state: "active", members: [{ id: "me", kind: "human", state: "joined" }] });
  const mentions = Array.from({ length: 101 }, (_, i) => ({ messageId: "id-" + i, sequence: BigInt(101 - i),
    threadRootId: "thread", revision: 1, unread: true }));
  const page = create(contract.PartnerNetworkMentionPageSchema, { unreadCount: 101, items: mentions.slice(0, 100), nextBeforeSequence: 2n });
  const signal = new AbortController().signal;
  const writes = [], reads = [];
  const inbox = new contract.PartnerMentionInbox({
    async getPartnerNetwork(request) {
      reads.push(request.mentionQuery.beforeSequence);
      return { snapshot: create(contract.PartnerNetworkSnapshotSchema, { room, personalMentions: { items: mentions.slice(100) } }) };
    },
    async managePartnerNetwork(request) { writes.push(request); return { room }; }
  }, signal, () => "unused", () => {}, () => {});
  let leave = inbox.enterHints("owner", false);
  await inbox.syncHints(room, page);
  assert.equal(inbox.hint("owner").count, 101);
  assert.equal(inbox.hint("owner").target.messageId, "id-100");
  assert.equal(inbox.hint("elsewhere"), undefined);
  context.mock.timers.tick(3999);
  await inbox.syncHints(room, { ...page });
  assert.equal(inbox.hint("owner").count, 101);
  context.mock.timers.tick(1);
  assert.equal(inbox.hint("owner"), undefined);
  assert.deepEqual(reads, [2n]);
  const next = create(contract.PartnerNetworkMentionPageSchema, { unreadCount: 2, items: [
    { ...mentions[0], messageId: "later", sequence: 102n }, mentions[0]] });
  await inbox.syncHints(room, next);
  assert.equal(inbox.hint("owner").count, 1);
  leave();
  await Promise.resolve();
  leave = inbox.enterHints("owner", false);
  await inbox.syncHints(room, next);
  assert.equal(inbox.hint("owner"), undefined);
  leave();
  leave = inbox.enterHints("other", true);
  await inbox.syncHints(room, next);
  context.mock.timers.tick(8000);
  assert.equal(inbox.hint("other").count, 2);
  leave();
  await Promise.resolve();
  leave = inbox.enterHints("other", true);
  await inbox.syncHints(room, next);
  assert.equal(inbox.hint("other").count, 2);
  inbox.dismissHint();
  assert.equal(inbox.hint("other"), undefined);
  leave();
  assert.deepEqual(writes, []);
  assert.equal(inbox.open, false);
});

test("personal mentions require one continuous visible interval and retain an exact guest read batch on lost confirmation", async () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", joinId: "joined", selfId: "reader",
    hostServerId: "host", availability: "available", state: "active", members: [{ id: "reader", kind: "human", state: "joined" }] });
  const exposure = new contract.PartnerMentionExposure();
  const row = create(contract.PartnerNetworkMessageSchema, { id: "first", revision: 1, unreadMention: true });
  assert.equal(contract.readablePartnerMention(-40, 100, 200), true);
  assert.equal(contract.readablePartnerMention(41, 200, 100), false);
  assert.equal(contract.readablePartnerMention(-140, 200, 100), true);
  assert.deepEqual(exposure.sample([row], () => true, 0), []);
  assert.deepEqual(exposure.sample([row], () => false, 799), []);
  assert.deepEqual(exposure.sample([row], () => true, 1000), []);
  row.revision++;
  assert.deepEqual(exposure.sample([row], () => true, 1800), []);
  assert.deepEqual(exposure.sample([row], () => true, 2599), []);
  assert.deepEqual(exposure.sample([row], () => true, 2600), [{ messageId: "first", revision: 2 }]);
  assert.deepEqual(exposure.sample([row], () => true, 3600), []);
  const reads = [], pages = [], scope = new AbortController();
  const items = Array.from({ length: 101 }, (_, index) => ({ messageId: "message-" + index, sequence: BigInt(101 - index), unread: true, revision: 1 }));
  const api = {
    async getPartnerNetwork(request) {
      const guest = fromBinary(contract.PartnerNetworkGuestServiceGetPartnerNetworkRequestSchema,
        toBinary(contract.GetPartnerNetworkRequestSchema, create(contract.GetPartnerNetworkRequestSchema, request)));
      pages.push(guest.mentionQuery.beforeSequence);
      const older = guest.mentionQuery.beforeSequence === 2n;
      return { snapshot: create(contract.PartnerNetworkSnapshotSchema, { room, personalMentions: {
        items: older ? items.slice(100) : items.slice(0, 100), nextBeforeSequence: older ? undefined : 2n } }) };
    },
    async managePartnerNetwork(request) {
      reads.push(fromBinary(contract.PartnerNetworkGuestServiceManagePartnerNetworkRequestSchema,
        toBinary(contract.ManagePartnerNetworkRequestSchema, create(contract.ManagePartnerNetworkRequestSchema, request))));
      if (reads.length === 1) throw { code: 14 };
      return { room };
    }
  };
  const inbox = new contract.PartnerMentionInbox(api, scope.signal, () => "op" + reads.length, () => {}, () => {});
  await inbox.show(room);
  assert.deepEqual(pages, [undefined, 2n]);
  assert.equal(inbox.items.length, 101);
  await inbox.mark(room, inbox.items);
  assert.equal(inbox.readFailed, true);
  assert.equal(inbox.items.length, 101);
  await inbox.retry({ ...room, selfId: "someone-else" });
  assert.equal(reads.length, 1);
  await inbox.retry(room);
  assert.deepEqual(reads[0], reads[1]);
  assert.deepEqual(reads.map(read => read.seenMentions.length), [100, 100, 1]);
  assert.notEqual(reads[1].operationId, reads[2].operationId);
  assert.ok(reads.every(read => read.action === "mark-mentions-read" && !read.throughSequence && !read.threadRootId));
  assert.equal(inbox.readFailed, false);
  assert.equal(inbox.items.length, 0);
  await inbox.show(room, true);
  assert.equal(inbox.items.length, 100);
  assert.ok(inbox.items.every(item => !item.unread));
  scope.abort();
  await inbox.mark(room, [{ messageId: "new", revision: 1 }]);
  assert.equal(reads.length, 3);
});

test("personal mention navigation verifies a thread root on every forward page, keeping exactly one", async () => {
  const get = async ({ afterSequence }) => create(contract.GetPartnerNetworkResponseSchema, { snapshot: {
    room: { id: "room", selfId: "self" }, readingAfterSequence: afterSequence, hasMore: true,
    nextAfterSequence: afterSequence === 111n ? 122n : undefined, messages: [
      { id: "thread", sequence: 10n }, { id: "reply" + afterSequence, threadRootId: "thread", sequence: afterSequence + 11n }
    ] } });
  const entry = await contract.readPartnerNetworkWindow(get, { after: [111n] }, "refresh", false, undefined, "thread");
  const next = await contract.readPartnerNetworkWindow(get, entry.window, "next", false, undefined, "thread");
  assert.deepEqual(next.snapshot.messages.map(message => message.id), ["thread", "reply111", "reply122"]);
  await assert.rejects(contract.readPartnerNetworkWindow(get, entry.window, "next", false, undefined, "swapped"));
  await assert.rejects(contract.readPartnerNetworkWindow(get, entry.window, "next", false));
});

test("group editing preserves quotes and files and binds a retry to the reviewed guest lane", () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", joinId: "member", selfId: "owner",
    revision: 8n, availability: "available", state: "active", members: [{ id: "owner", kind: "human", state: "joined" }] });
  const quotes = [{ author: "Peer", text: "Only a quote" }];
  const message = create(contract.PartnerNetworkMessageSchema, { id: "source", authorId: room.selfId, revision: 3, canEdit: true,
    text: contract.formatGroupQuotes(quotes, "First"), editWork: "restart" });
  assert.equal(contract.partnerNetworkEditedText(message, ""), undefined);
  assert.equal(contract.partnerNetworkEditedText(message, "a".repeat(8001)), undefined);
  assert.equal(contract.partnerNetworkEditedText(message, contract.formatGroupQuotes(quotes, "Added quote")), undefined);
  assert.equal(contract.partnerNetworkEditedText(message, "a".repeat(8000)), contract.formatGroupQuotes(quotes, "a".repeat(8000)));
  const withFile = { ...message, attachments: [{ id: "kept" }] };
  assert.equal(contract.partnerNetworkEditedText(withFile, ""), contract.formatGroupQuotes(quotes, ""));
  assert.equal(contract.partnerNetworkEditedText({ ...message, attachments: Array(31).fill({ id: "file" }) }, "too many"), undefined);
  const draft = { ...contract.startPartnerNetworkTextDraft(room, message), text: " Second " };
  const request = contract.submitPartnerNetworkTextDraft(room, message, draft, "save");
  const remote = fromBinary(contract.PartnerNetworkGuestServiceManagePartnerNetworkRequestSchema,
    toBinary(contract.ManagePartnerNetworkRequestSchema, create(contract.ManagePartnerNetworkRequestSchema, request)));
  assert.equal(remote.action, "edit-message");
  assert.equal(remote.messageTarget.expectedRevision, 3);
  assert.equal(remote.messageTarget.edit.text, "Second");
  assert.equal(remote.messageTarget.edit.rerunIfActive, true);
  assert.equal(contract.submitPartnerNetworkTextDraft({ ...room, revision: 12n }, message, { ...draft, attempt: request }, "repeat"), request);
  for (const change of [{ selfId: "other" }, { joinId: "other" }, { hostServerId: "other" }, { state: "archived" }]) {
    assert.equal(contract.currentPartnerNetworkTextDraft(draft, { ...room, ...change }, [message]), undefined);
  }
  for (const change of [{ deleted: true }, { canEdit: false }, { authorId: "other" }]) {
    assert.equal(contract.partnerNetworkEditRequest(room, { ...message, ...change }, "Change", "edit"), undefined);
  }
});

test("group deletion preserves the exact room and message revisions on the guest wire", () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", joinId: "member", selfId: "owner",
    revision: 8n, availability: "available", state: "active", members: [{ id: "owner", kind: "human", state: "joined" }] });
  const message = create(contract.PartnerNetworkMessageSchema, { id: "older", revision: 3, canDelete: true });
  const request = contract.partnerNetworkDeletion(room, message);
  const remote = fromBinary(contract.PartnerNetworkGuestServiceManagePartnerNetworkRequestSchema,
    toBinary(contract.ManagePartnerNetworkRequestSchema, create(contract.ManagePartnerNetworkRequestSchema, request)));
  assert.equal(remote.action, "delete-message");
  assert.equal(remote.messageTarget.messageId, message.id);
  assert.equal(remote.messageTarget.expectedRevision, 3);
  assert.equal(remote.expectedRevision, 8n);
  assert.deepEqual(contract.partnerNetworkDeletion(room, message), request);
  for (const change of [{ deleted: true }, { canDelete: false }, { revision: 0 }]) {
    assert.equal(contract.partnerNetworkDeletion(room, { ...message, ...change }), undefined);
  }
  assert.equal(contract.partnerNetworkDeletion({ ...room, state: "archived" }, message), undefined);
});

test("a group profile edit retains the opening revision and never changes membership or a later room", () => {
  const room = create(contract.PartnerNetworkRoomSchema, { id: "original", name: "Team", topic: "Planning", description: "Notes",
    hostServerId: "host", joinId: "join", selfId: "owner", revision: 3n, availability: "available", state: "active",
    members: [{ id: "owner", kind: "human", role: "admin", state: "joined" }] });
  const edit = contract.editPartnerNetworkProfile(room, undefined, { topic: "Design" }, "first");
  const refreshed = { ...room, revision: 5n, name: "Changed elsewhere" };
  const later = contract.editPartnerNetworkProfile(refreshed, edit, { description: "" }, "second");
  assert.deepEqual(later.profile, { name: "Team", topic: "Design", description: "" });
  assert.equal(later.expectedRevision, 3n);
  assert.equal(later.operationId, "second");
  for (const change of [{ id: "other" }, { joinId: "new" }, { hostServerId: "other" }, { selfId: "other" },
    { availability: "denied" }, { state: "dissolved" }, { members: [{ ...room.members[0], role: "member" }] }, later.profile]) {
    assert.equal(contract.currentPartnerNetworkProfileEdit(later, { ...refreshed, ...change }), undefined);
  }
  const request = create(contract.ManagePartnerNetworkRequestSchema, { roomId: room.id, joinId: room.joinId,
    action: "update-profile", expectedRevision: later.expectedRevision, operationId: later.operationId, profile: later.profile });
  const remote = fromBinary(contract.PartnerNetworkGuestServiceManagePartnerNetworkRequestSchema,
    toBinary(contract.ManagePartnerNetworkRequestSchema, request));
  assert.deepEqual(remote.profile, request.profile);
  assert.equal(remote.expectedRevision, 3n);
});

test("owner and guest history queries preserve zero cursors, media absence and same-time boundaries on the wire", () => {
  const owner = contract.GetPartnerNetworkRequestSchema;
  const guest = contract.PartnerNetworkGuestServiceGetPartnerNetworkRequestSchema;
  for (const selection of [
    { case: "window", value: { afterSequence: 0n, includeThreads: true, limit: 30 } },
    { case: "threads", value: { beforeSequence: 5n, limit: 1 } },
    { case: "search", value: { scope: "threads", beforeMs: 42n, beforeSequenceAtMs: 0n, hasMedia: false, limit: 10 } }
  ]) {
    const request = create(owner, { roomId: "room", history: { selection } });
    const read = fromBinary(guest, toBinary(owner, request));
    assert.deepEqual(read.history, request.history);
    assert.equal(read.afterSequence, undefined);
  }
  const snapshot = contract.PartnerNetworkSnapshotSchema;
  const original = create(snapshot, { history: { entries: [{ message: { id: "reply" },
    quote: { id: "source" }, context: [{ id: "neighbor" }] }], hasMore: true } });
  assert.deepEqual(fromBinary(snapshot, toBinary(snapshot, original)), original);
});

test("a group thread request retains its exact floor and its original share outcome across both services", () => {
  const owner = contract.SendPartnerNetworkRequestSchema;
  const guest = contract.PartnerNetworkGuestServiceSendPartnerNetworkRequestSchema;
  const input = { roomId: "room", threadRootId: "root", replyTargetId: "floor", shareToMain: true };
  const request = fromBinary(guest, toBinary(owner, create(owner, input)));
  for (const [field, value] of Object.entries(input)) assert.equal(request[field], value);
  const message = contract.PartnerNetworkMessageSchema;
  for (const threadReceipt of [undefined, { createdThread: false }, { createdThread: true, sharedMessageId: "card" },
    { createdThread: false, shareError: "THREAD_SHARE_FORBIDDEN" }]) {
    const sent = create(message, { id: "reply", threadReceipt });
    assert.deepEqual(fromBinary(message, toBinary(message, sent)), sent);
  }
});

test("interactive companion posts and reactions retain their membership revision without a handoff grant", () => {
  const schema = contract.PublishPartnerNetworkActorRequestSchema;
  for (const interactive of [
    { case: "post", value: { accessRevision: 9007199254740993n, mentions: ["author"], threadRootId: "root",
      replyTargetId: "floor", shareToMain: true } },
    { case: "reaction", value: { accessRevision: 14n, messageId: "original", emoji: "⭐", add: false } }
  ]) {
    const request = create(schema, { roomId: "room", actorId: "companion", operationId: "publication", interactive });
    const read = fromBinary(schema, toBinary(schema, request));
    assert.deepEqual(read.interactive, request.interactive);
    assert.equal(read.threadReply, undefined);
  }
});

test("group assistant reply sources preserve the exact reply and question IDs on the wire", () => {
  const schema = contract.PartnerNetworkSnapshotSchema;
  assert.equal(schema.fields.find(field => field.name === "assistant_reply_sources")?.number, 16);
  for (const assistantReplySources of [{}, { "reply-A": "source-A", "reply-B": "source-B" }]) {
    const bytes = toBinary(schema, create(schema, { assistantReplySources }));
    assert.deepEqual(fromBinary(schema, bytes).assistantReplySources, assistantReplySources);
  }
});

test("selected replies are optional on host actions and views and distinct from a menu token", () => {
  for (const schema of [contract.InvokeExtensionHostUiRequestSchema, contract.OpenExtensionHostUiRequestSchema]) {
    assert.equal(schema.fields.find(field => field.name === "selected_text")?.number, 9);
    const request = { sessionId: "task", extensionId: "plugin", expectedRevision: { value: 3n }, expectedSessionGeneration: 7n,
      placement: { case: "contributionId", value: "quote" } };
    const roundTrip = input => fromBinary(schema, toBinary(schema, create(schema, input)));
    assert.equal(roundTrip(request).selectedText, undefined);
    for (const selectedText of ["", "  片段\n🌲 ", "x".repeat(128000)]) {
      const read = roundTrip({ ...request, selectedText });
      assert.equal(read.selectedText, selectedText);
      assert.equal(read.selectionToken, undefined);
      assert.deepEqual(read.placement, request.placement);
    }
  }
});

test("plugin settings retain every explicit scalar override, including falsy values, on the wire", () => {
  const schema = contract.ExtensionHostSettingPatchSchema;
  assert.equal(schema.fields.find(field => field.name === "fields")?.number, 1);
  const patch = create(schema, { fields: {
    enabled: { value: { case: "flag", value: false } },
    prefix: { value: { case: "text", value: "" } },
    weight: { value: { case: "number", value: 0 } }
  } });
  const values = fromBinary(schema, toBinary(schema, patch)).fields;
  assert.deepEqual(values, patch.fields);
  assert.equal(Object.hasOwn(values, "absent"), false);
});

test("automatic provider reserve percentages survive both the save request and the returned model configuration", () => {
  for (const [schema, revision] of [
    [contract.SaveTaskModelGroupsRequestSchema, "expectedRevision"],
    [contract.TaskModelGroupConfigSchema, "revision"]
  ]) {
    const autoReservePercent = { openai: 1, anthropic: 99 };
    const request = create(schema, { [revision]: 17n, autoReservePercent });
    const decoded = fromBinary(schema, toBinary(schema, request));
    assert.equal(decoded[revision], 17n);
    assert.deepEqual(decoded.autoReservePercent, autoReservePercent);
    assert.deepEqual(fromBinary(schema, new Uint8Array()).autoReservePercent, {});
  }
});

test("public messages allow only the explicit typed maps and reject Struct or Any", () => {
  const maps = new Map([
    ["joko.v1.SaveTaskModelGroupsRequest.auto_reserve_percent", { kind: "scalar", value: ScalarType.UINT32 }],
    ["joko.v1.TaskModelGroupConfig.auto_reserve_percent", { kind: "scalar", value: ScalarType.UINT32 }],
    ["joko.v1.PartnerNetworkSnapshot.assistant_reply_sources", { kind: "scalar", value: ScalarType.STRING }],
    ["joko.v1.ManagedModelRuntimeCatalogModel.descriptions", { kind: "scalar", value: ScalarType.STRING }],
    ["joko.v1.SetupCatalogDescriptions.values", { kind: "scalar", value: ScalarType.STRING }],
    ["joko.v1.ServerAccessEntry.fields", { kind: "scalar", value: ScalarType.STRING }],
    ["joko.v1.SaveServerAccessEntryRequest.fields", { kind: "scalar", value: ScalarType.STRING }],
    ["joko.v1.ExtensionLibrarySqlStatement.named_parameters", { kind: "message", value: "joko.v1.ExtensionLibrarySqlValue" }],
    ["joko.v1.ExtensionFormValues.entries", { kind: "message", value: "joko.v1.ExtensionFormValue" }],
    ["joko.v1.ExtensionHostSettingPatch.fields", { kind: "message", value: "joko.v1.ExtensionHostSettingValue" }]
  ]);
  const observedMaps = new Set();
  for (const [exportName, descriptor] of Object.entries(contract)) {
    if (!exportName.endsWith("Schema") || descriptor?.kind !== "message") continue;
    for (const candidate of descriptor.fields) {
      const identity = `${descriptor.typeName}.${candidate.name}`;
      const expected = maps.get(identity);
      if (expected !== undefined) {
        assert.equal(candidate.fieldKind, "map", identity);
        assert.equal(candidate.mapKey, ScalarType.STRING, identity);
        assert.equal(candidate.mapKind, expected.kind, identity);
        assert.equal(expected.kind === "message" ? candidate.message?.typeName : candidate.scalar, expected.value, identity);
        observedMaps.add(identity);
      } else {
        assert.notEqual(candidate.fieldKind, "map", `${identity} uses a map`);
      }
      if (candidate.message !== undefined) {
        assert.notEqual(candidate.message.typeName, "google.protobuf.Struct");
        assert.notEqual(candidate.message.typeName, "google.protobuf.Any");
      }
    }
  }
  assert.deepEqual(observedMaps, new Set(maps.keys()));
});
