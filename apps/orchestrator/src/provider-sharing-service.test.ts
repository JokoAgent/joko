import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import Fastify from "fastify";
import { fastifyConnectPlugin } from "@connectrpc/connect-fastify";
import { createIdentity } from "@jokoagent/linkspan-noise";
import { attachTestLinkspanTransport } from "./test-linkspan-transport.js";
import { OrchestratorServiceLifecycle } from "./service-lifecycle.js";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createContextValues, createHandlerContext, createRouterTransport, type Interceptor } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { AdapterContext, BackendAdapter, BackendDescriptor, CreateNativeSessionInput, EventPayload, NativeSessionBinding, PromptInput, ProviderModel } from "@joko/core";
import { createPiAdapter } from "@joko/adapter-pi";
import { HostedAgentSourceAdapter } from "@joko/adapter-hosted";
import { HostedAgentStore, OperationalStore, ProviderGroupStore, ProviderGroupUsageStore, type ProviderSharingMemberRecord } from "@joko/store";
import { ProviderGroupDirectory } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader, type ProviderGroupQuotaReaderOptions } from "./provider-group-quota.js";
import { TaskModelGroups } from "./task-model-groups.js";
import { expect, it, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { HostedAgentRuntime, type HostedAgentBackendCreation, type HostedAgentRuntimeOptions } from "./hosted-agent-runtime.js";
import { toProtoModelDescriptor } from "./proto-mapper.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import { ProviderSharingHost, PROVIDER_SHARING_SOURCE_DEVICE_HEADER, PROVIDER_SHARING_RECIPIENT_HEADER } from "./provider-sharing-host.js";
import { ProviderSharingHome, type ProviderSharingRemote, type ProviderSharingRemoteOptions } from "./provider-sharing-home.js";
import { PROVIDER_SHARE_AUTHORITY_GRACE_MS, type ProviderShareClock } from "./provider-sharing-continuity.js";
import { createProviderSharingConnectService, createProviderSharingGuestConnectService } from "./provider-sharing-connect-service.js";
import { providerSharingReshareKey } from "./provider-sharing-ports.js";
import type { HostedAgentOpen } from "./hosted-agent-host.js";
import { HOSTED_AGENT_SETTING_KEY } from "./hosted-agent-settings.js";
import { encodeHostedAgentValue } from "./hosted-agent-wire.js";
import { HostedAgentPoller } from "./hosted-agent-poller.js";
import { createHostedAgentSourceController } from "./hosted-agent-source-controller.js";
import { decideProviderGroupFailure, providerGroupFailureSignals } from "./provider-group-failure-policy.js";
import { budgetSnapshot, sharedModelSource, tokenLimitSnapshot } from "./provider-sharing-budget.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex"), signal = () => new AbortController().signal;
async function fixture(options: { readonly backendId?: string; readonly origin?: string | (() => string); readonly createNative?: (creation: HostedAgentBackendCreation) => BackendAdapter | Promise<BackendAdapter>;
  readonly resolveSharedProvider?: HostedAgentRuntimeOptions["resolveSharedProvider"];
  readonly pluginEngine?: boolean;
  readonly observeWindow?: (tokens: number | undefined) => void;
  readonly readSubscription?: ProviderGroupQuotaReaderOptions["readLocal"];
  readonly endpointPublicKey?: string;
  readonly readQuota?: (backendId: string, providerId: string, signal: AbortSignal, options: { cachedOnly: boolean; modelId?: string }) => Promise<readonly contract.ProviderSharingQuotaAccount[]>;
  readonly clock?: ProviderShareClock } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-provider-sharing-service-"))), database = new OperationalStore(":memory:"), connections = new ConnectionManager(database);
  database.createConnection({ id: "owner", name: "Owner", authKeyDigest: hash("private-owner-key") });
  let sharing!: ProviderSharingHost, captured: AdapterContext | undefined, created = 0, disposed = 0, cleanupUnknown = false;
  let beforeCreate: (() => Promise<void>) | undefined;
  const model: ProviderModel = { providerId: "provider", modelId: "model", displayName: "Model", api: "openai-completions", contextWindow: 32768, contextWindowMax: 262144,
    maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const backendId = options.backendId ?? "native";
  const models = [model, { ...model, providerId: "foreign-provider", modelId: "foreign-model" }];
  database.upsertBackend({ id: backendId, adapterKind: "native-test", instanceGeneration: 1, displayName: "Provider host",
    health: "healthy", version: "1", installationState: "installed", authenticationState: "not_required",
    capabilities: new Map(), models, tools: [], diagnostics: [] });
  const directory = new ProviderGroupDirectory({ sources: () => [{ key: "local", kind: "local", backendId, nativeBackendId: backendId,
    providerId: "provider", nodeId: "node", displayName: "Computer", providerName: "Subscription", agentKind: "pi", available: true, brand: "openai",
    remotelyEnabled: true, accessKind: "subscription", models, assertCurrent() {} }],
    quotas: new ProviderGroupQuotaReader({ readLocal: options.readSubscription ?? (async () => undefined), readRemote: async () => undefined }),
    running: () => 0, ownerGeneration: () => "owner" });
  const groups = { directory, store: new ProviderGroupStore(database, "node"), taskModels: new TaskModelGroups({ directory, store: database,
    ownerId: "node", ownerGeneration: () => "owner", modelEnabled: () => true, now: Date.now }) };
  const native = new HostedAgentRuntime({ store: database, root: join(root, "native"), artifactCapacityBytes: 1024 * 1024, connections,
    ...(options.readSubscription && { providerGroups: () => groups }),
    ...(options.resolveSharedProvider && { resolveSharedProvider: options.resolveSharedProvider }),
    authenticateGuest: context => sharing.authenticateNative(context),
    factories: [{ backendId, providerIds: () => ["provider", "foreign-provider"], isolatedGuests: () => true,
      ...(options.observeWindow || backendId === "pi" ? { capabilities: () => new Map([["model.working_context", { key: "model.working_context", supported: true }]]) } : {}),
      ...(options.pluginEngine && { ordinaryTasksOnly: true as const }),
      models: () => models,
      describe: () => ({ adapterKind: options.pluginEngine ? "plugin-acp" : "native-test", providers: [] }), create: async creation => {
        await beforeCreate?.(); if (options.createNative) return options.createNative(creation);
        return { id: backendId, hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
          createSession: async (_input: CreateNativeSessionInput, context: AdapterContext) => {
            captured = context; options.observeWindow?.(context.resolveModelWorkingContext?.(model));
            return { opaqueRef: `private-native-${++created}`, nativeSessionId: `sdk-${created}`, generation: 1 };
          },
          refreshModelWorkingContext: async (context: AdapterContext) => { options.observeWindow?.(context.resolveModelWorkingContext?.(model)); },
          send: async (_input: PromptInput, context: AdapterContext) => { captured = context; await context.emit({ type: "run_state", state: "running" }); },
          setModel: async (providerId: string, modelId: string) => ({ providerId, modelId }),
          inspectSession: async (binding: NativeSessionBinding) => ({ binding, streaming: false, compacting: false, pendingMessages: 0, permissionMode: "ask", fastMode: false }),
          resumeSession: async (binding: NativeSessionBinding) => ({ binding, providerId: "provider", modelId: "model", streaming: false, compacting: false, pendingMessages: 0, permissionMode: "ask", fastMode: false }),
          dispose: async () => { disposed++; if (cleanupUnknown) throw new Error("Exact process closure is unconfirmed."); }
        } as unknown as BackendAdapter;
      } }] });
  let settings = native.settings.update({ kind: "remote_control", enabled: true }, 0n);
  for (const providerId of ["provider", "foreign-provider"]) settings = native.settings.update({ kind: "provider", backendId, providerId, enabled: true }, settings.revision);
  sharing = new ProviderSharingHost({ store: database, serverId: "issuer-home", origin: options.origin ?? "http://127.0.0.1:43210", endpointPublicKey: options.endpointPublicKey ?? `ed25519:${"a".repeat(64)}`, native,
    ...(options.readQuota ? { readQuota: options.readQuota } : {}) });
  const vault = await CredentialVault.open(join(root, "master.key")), homeDirectory = join(root, "received-home");
  let loseSubmit = false, submits = 0, seenSecret = "", afterRead: (() => Promise<void>) | undefined;
  const connect = (options: ProviderSharingRemoteOptions): ProviderSharingRemote => {
    expect(options.endpointPublicKey).toBe(`ed25519:${"a".repeat(64)}`);
    const authorization: Interceptor = next => async request => {
      options.assertCurrent(); if (options.serverId && options.serverId !== "issuer-home") throw new ConnectError("Different Home", Code.PermissionDenied);
      const auth = options.authorization?.(); if (auth) { request.header.set("authorization", auth); if (auth.startsWith("ProviderShareGuest ")) seenSecret = auth; }
      if (options.sourceDeviceId) request.header.set(PROVIDER_SHARING_SOURCE_DEVICE_HEADER, options.sourceDeviceId);
      if (options.recipientKey) request.header.set(PROVIDER_SHARING_RECIPIENT_HEADER, options.recipientKey);
      if (request.method.name === "SubmitProviderShareRequest") submits++;
      const response = await next(request); options.assertCurrent();
      if (request.method.name === "ReadProviderShare") await afterRead?.();
      if (loseSubmit && request.method.name === "SubmitProviderShareRequest") { loseSubmit = false; throw new ConnectError("Reply lost", Code.Unavailable); }
      return response;
    };
    const transport = createRouterTransport(router => {
      router.service(contract.ProviderSharingGuestService, createProviderSharingGuestConnectService(sharing));
      router.service(contract.HostedAgentService, createHostedAgentConnectService(native.connectOptions()));
    }, { transport: { interceptors: [authorization] } });
    return { verify: async expected => { if (expected && expected !== "issuer-home") throw new ConnectError("Different Home", Code.PermissionDenied); return "issuer-home"; },
      guest: createClient(contract.ProviderSharingGuestService, transport), native: createClient(contract.HostedAgentService, transport) };
  };
  const createHome = () => new ProviderSharingHome({ store: database, directory: homeDirectory, serverId: "recipient-home", vault,
    ...(options.endpointPublicKey ? {} : { connect }), ...(options.clock ? { clock: options.clock } : {}) });
  let home = createHome(); await home.initialize();
  const authority = { deviceId: "recipient-device", signal: signal(), assertCurrent: () => {} };
  const issue = () => sharing.issue(create(contract.CreateProviderShareLinkRequestSchema, { operationId: crypto.randomUUID(), backendId, providerId: "provider", providerName: "My Provider", owner: { name: "Issuer" } }));
  const apply = async (link: string, operationId: string = crypto.randomUUID()) => home.apply(create(contract.ApplyProviderShareRequestSchema, { operationId, link, person: { name: "Recipient" } }), authority);
  const approve = async (requestId: string) => { sharing.decide(create(contract.DecideProviderShareRequestRequestSchema, { operationId: crypto.randomUUID(), requestId, approve: true })); await home.refresh(authority); return home.listReceived()[0]!; };
  const open = (runId: string): HostedAgentOpen => ({ runId, nativeSessionId: `native-${runId}`, start: "create", sessionId: "task", targetId: "workspace", generation: 1,
    backendId, providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false, workspace: { platform: process.platform as "win32" | "linux" | "darwin", shell: "bash", isGitRepository: false } });
  return { root, database, connections, native, models, groups, sharing, connect, authority, issue, apply, approve, open,
    home: () => home, secret: () => seenSecret, submits: () => submits, created: () => created, disposed: () => disposed, captured: () => captured,
    loseSubmit: () => { loseSubmit = true; }, unknownCleanup: (value: boolean) => { cleanupUnknown = value; }, beforeCreate: (value: (() => Promise<void>) | undefined) => { beforeCreate = value; },
    afterRead: (value: (() => Promise<void>) | undefined) => { afterRead = value; },
    restart: async () => { await home.close(); home = createHome(); await home.initialize(); },
    close: async () => { await home.close(); sharing.close(); await native.close(); database.close(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe fixture cleanup."); await rm(root, { recursive: true, force: true }); } };
}

function ownerClient(f: Awaited<ReturnType<typeof fixture>>, auth: string) {
  return createClient(contract.ProviderSharingService,
      createRouterTransport(router => router.service(contract.ProviderSharingService, createProviderSharingConnectService({
        host: f.sharing, home: f.home(), connections: f.connections
      })), { transport: { interceptors: [next => async request => {
        request.header.set("authorization", auth);
        return next(request);
      }] } }));
}

it("allows only the original owner to edit a private Provider member note without exposing it through the guest service", async () => {
  const f = await fixture();
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const { memberId, shareId } = received;
    const input = { operationId: "note", shareId, memberId, memberGeneration: BigInt(received.generation), expectedNoteRevision: 0n,
      note: "  Owner-only\nlabel\u2028one\u0007 " };
    const original = (await rpc.listProviderShares({})).owned[0]!;
    expect(original.memberNotes).toMatchObject([{ memberId, revision: 0n, text: "" }]);
    await expect(ownerClient(f, "ProviderShareGuest foreign").setProviderShareMemberNote(input)).rejects.toBeDefined();
    await expect(rpc.setProviderShareMemberNote({ ...input, note: "a".repeat(81) })).rejects.toMatchObject({ code: Code.InvalidArgument });
    const saved = (await rpc.setProviderShareMemberNote(input)).share!;
    expect(saved.memberNotes).toMatchObject([{ memberId, revision: 1n, text: "Owner-only label one" }]);
    expect(saved.members).toEqual(original.members);
    expect(saved.revision).toBe(original.revision);
    expect((await rpc.setProviderShareMemberNote(input)).share).toEqual(saved);
    await expect(rpc.setProviderShareMemberNote({ ...input, operationId: "stale" })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(rpc.setProviderShareMemberNote({ ...input, note: "different" })).rejects.toBeDefined();
    await f.home().refresh(f.authority);
    const guest = f.connect({ origin: "http://127.0.0.1:43210", endpointPublicKey: `ed25519:${"a".repeat(64)}`,
      authorization: f.secret, sourceDeviceId: "original-computer", assertCurrent: () => {} });
    const external = await guest.guest.readProviderShare({ shareId });
    expect(external.member?.person?.name).toBe("Recipient");
    expect(JSON.stringify([external, f.home().received(), f.home().intents()], (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("Owner-only");
    const cleared = await rpc.setProviderShareMemberNote({ ...input, operationId: "clear-note", expectedNoteRevision: 1n, note: "  " });
    expect(cleared.share!.memberNotes).toMatchObject([{ memberId, revision: 2n, text: "" }]);
    expect((await rpc.setProviderShareMemberNote(input)).share).toEqual(cleared.share);
    await rpc.setProviderShareMember({ operationId: "remove", shareId, memberId, generation: input.memberGeneration, action: "remove" });
    expect((await rpc.listProviderShares({})).owned[0]!.memberNotes).toEqual([]);
    await expect(rpc.setProviderShareMemberNote({ ...input, expectedNoteRevision: 2n, operationId: "after-remove" })).rejects.toBeDefined();
  } finally { await f.close(); }
});

it("requires the receiving desktop proof to label the original received share and retires the label on departure", async () => {
  const f = await fixture();
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const hostKey = "h".repeat(43);
    const desktop = f.connections.issueTrustedDesktopConnection({ desktopInstanceId: crypto.randomUUID(), desktopDeviceId: crypto.randomUUID(),
      defaultDeviceName: "Desktop", platform: process.platform, appVersion: "development", desktopHostAuthKey: hostKey });
    f.connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
    const client = () => ownerClient(f, `Bearer ${desktop.authKey}`);
    const proof = { headers: { [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` } };
    const { joinId, memberId, shareId } = received;
    const change = { operationId: "local-note", joinId, memberId, shareId, memberGeneration: BigInt(received.generation),
      expectedNoteRevision: 0n, note: " Personal\tplan " };
    await expect(client().manageReceivedProviderShareNotes({})).rejects.toBeDefined();
    await expect(ownerClient(f, "Bearer private-owner-key").manageReceivedProviderShareNotes({ change }, proof)).rejects.toBeDefined();
    await expect(client().manageReceivedProviderShareNotes({ change: { ...change, memberId: "elsewhere" } }, proof)).rejects.toBeDefined();
    await expect(client().manageReceivedProviderShareNotes({ change: { ...change, note: "x".repeat(81) } }, proof)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const saved = await client().manageReceivedProviderShareNotes({ change }, proof);
    expect(saved.notes).toMatchObject([{ joinId, memberId, text: "Personal plan", revision: 1n }]);
    expect((await client().manageReceivedProviderShareNotes({ change }, proof)).notes).toEqual(saved.notes);
    await expect(client().manageReceivedProviderShareNotes({ change: { ...change, operationId: "stale" } }, proof)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await f.restart(); await f.home().refresh(f.authority);
    expect((await client().manageReceivedProviderShareNotes({}, proof)).notes).toEqual(saved.notes);
    const other = await ownerClient(f, "Bearer private-owner-key").listProviderShares({});
    expect(JSON.stringify(other, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("Personal plan");
    const cleared = await client().manageReceivedProviderShareNotes({ change: { ...change, operationId: "clear", expectedNoteRevision: 1n, note: "" } }, proof);
    expect(cleared.notes).toMatchObject([{ joinId, text: "", revision: 2n }]);
    await client().manageReceivedProviderShareNotes({ change: { ...change, operationId: "again", expectedNoteRevision: 2n } }, proof);
    await f.home().leave("leave", joinId, f.authority);
    expect((await client().manageReceivedProviderShareNotes({}, proof)).notes).toEqual([]);
    await expect(client().manageReceivedProviderShareNotes({ change }, proof)).rejects.toBeDefined();
  } finally { await f.close(); }
});

it("fences an owner's invitation withdrawal, replay and the applicant's competing withdrawal", async () => {
  const f = await fixture();
  try {
    const owner = (auth: string) => ownerClient(f, auth);
    const rpc = owner("Bearer private-owner-key");
    const input = { operationId: "issue-private", backendId: "native", providerId: "provider", providerName: "Shared", owner: { name: "Owner" } };
    const invitation = await rpc.createProviderShareLink(input);
    const parsed = contract.parseProviderSharingLink(invitation.link);
    expect(invitation.share!.invitations.map(row => row.linkId)).toEqual([invitation.linkId]);
    const metadata = (await rpc.listProviderShares({})).owned[0]!.invitations[0]!;
    expect(metadata.linkId).toBe(invitation.linkId);
    expect(metadata.expiresAtMs - metadata.createdAtMs!).toBe(86_400_000n);
    expect(JSON.stringify(metadata, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(parsed.secret);
    const request = { operationId: "cancel-invitation", shareId: invitation.share!.shareId, linkId: invitation.linkId };
    await expect(owner("ProviderShareGuest foreign").revokeProviderShareLink(request)).rejects.toBeDefined();
    expect(f.sharing.inspect(parsed.secret).state).toBe("unused");
    expect((await rpc.revokeProviderShareLink(request)).share!.invitations).toEqual([]);
    expect(f.sharing.inspect(parsed.secret).state).toBe("used");
    await expect(rpc.createProviderShareLink(input)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const second = f.issue();
    expect((await rpc.revokeProviderShareLink(request)).share!.invitations.map(row => row.linkId)).toEqual([second.linkId]);
    await expect(rpc.revokeProviderShareLink({ ...request, linkId: second.linkId })).rejects.toBeDefined();
    const intent = await f.apply(second.link);
    await expect(rpc.revokeProviderShareLink({ ...request, operationId: "too-late", linkId: second.linkId })).rejects.toBeDefined();
    expect((await rpc.listProviderShares({})).owned[0]!.requests[0]!.requestId).toBe(intent.request!.requestId);
    await f.home().withdraw("withdraw-request", intent.operationId, f.authority);
    expect((await rpc.listProviderShares({})).owned[0]).toMatchObject({ requests: [], invitations: [], members: [] });
    await expect(rpc.decideProviderShareRequest({ operationId: "stale", requestId: intent.request!.requestId, approve: true })).rejects.toBeDefined();
  } finally { await f.close(); }
});

it("retains separate working and maximum capacities through the original shared catalog and recipient restart", async () => {
  const f = await fixture();
  try {
    const intent = await f.apply(f.issue().link);
    await f.approve(intent.request!.requestId);
    expect(f.home().received()[0]!.models[0]).toMatchObject({ key: { modelId: "model" }, contextWindowTokens: 32768n, contextWindowMaxTokens: 262144n });
    await f.restart();
    expect(f.home().received()[0]!.models[0]).toMatchObject({ key: { modelId: "model" }, contextWindowTokens: 32768n, contextWindowMaxTokens: 262144n });
    await f.home().refresh(f.authority);
    expect(f.home().received()[0]!.models[0]).toMatchObject({ key: { modelId: "model" }, contextWindowTokens: 32768n, contextWindowMaxTokens: 262144n });
  } finally { await f.close(); }
});

it("protects the original host reserve on every native send and accepts only a stricter owner controller floor", async () => {
  let left = 20;
  const f = await fixture({ readSubscription: async member => ({ providerId: member.providerId, observedAt: Date.now(),
    primaryWindow: { usedPercent: 100 - left, resetAt: Date.now() + 1_000, windowMinutes: 300 },
    secondaryWindow: { usedPercent: 1, resetAt: Date.now() + 100_000, windowMinutes: 10_080 } }) });
  try {
    f.groups.taskModels.save(0n, [], { openai: 20 });
    const raw = f.connect({ origin: "http://127.0.0.1:43210", endpointPublicKey: "ed25519:" + "a".repeat(64),
      authorization: () => "Bearer private-owner-key", assertCurrent: () => {} });
    const owner = new HostedAgentConnectClient(raw.native, () => {});
    const providers = (await raw.native.getHostedAgentCatalog({ format: 1 })).backends[0]!.providers;
    expect(providers[0]?.inheritedReservePercent).toBe(20);
    expect(providers[1]?.inheritedReservePercent).toBeUndefined();
    const set = async (percent?: number) => raw.native.updateHostedAgentSettings({ expectedRevision: f.native.settings.snapshot().revision,
      update: { case: "providerReserve", value: { backendId: "native", providerId: "provider", percent } } });
    const input = { kind: "send", durableFence: false, input: { text: "Work", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
    await owner.open({ ...f.open("owner-reserve"), controllerReservePercent: 10 }, signal());
    await expect(owner.call("owner-reserve", "low", input, signal())).rejects.toMatchObject({ code: Code.Unavailable });
    left = 21;
    await expect(owner.call("owner-reserve", "high", { ...input, controllerReservePercent: 21 }, signal())).rejects.toMatchObject({ code: Code.Unavailable });
    await owner.call("owner-reserve", "ready", input, signal());
    await f.captured()!.emit({ type: "done", outcome: "completed" });
    await set(0);
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const { client } = f.home().captureNative(received, "source");
    const route = f.open("guest-reserve");
    await client.open({ ...route, controllerReservePercent: 99 }, signal());
    left = 1;
    await client.call(route.runId, "ignored", { ...input, controllerReservePercent: 99 }, signal());
    await f.captured()!.emit({ type: "done", outcome: "completed" });
    await set(30);
    await expect(client.call(route.runId, "cannot-lower", { ...input, controllerReservePercent: 0 }, signal())).rejects.toBeDefined();
    expect(await client.call(route.runId, "read-only", { kind: "state" }, signal())).toMatchObject({ streaming: false });
    await set();
    left = 21;
    await client.call(route.runId, "restored", input, signal());
  } finally { await f.close(); }
});

it("caps the recipient working window on the granted model and refuses edits after revocation", async () => {
  const windows: Array<number | undefined> = [];
  const f = await fixture({ observeWindow: tokens => windows.push(tokens) });
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const { client } = f.home().captureNative(received, "source");
    const route = f.open("shared-window");
    await client.open({ ...route, workingContextTokens: 500_000 }, signal());
    const refresh = { kind: "refresh_working_context" as const, providerId: "provider", modelId: "model", workingContextTokens: 8_000 };
    await client.call(route.runId, "budget", refresh, signal());
    await expect(client.call(route.runId, "foreign", { ...refresh, providerId: "foreign-provider" }, signal())).rejects.toBeDefined();
    const share = f.sharing.list()[0]!, member = share.members[0]!;
    f.sharing.setModelAccess(create(contract.SetProviderShareModelAccessRequestSchema, { operationId: "withdraw", shareId: share.shareId,
      memberId: member.memberId, expectedRevision: share.revision, memberGeneration: member.generation, access: contract.toRemoteModelAccess([]) }));
    await expect(client.call(route.runId, "after-revocation", refresh, signal())).rejects.toBeDefined();
    expect(windows).toEqual([262_144, 8_000]);
  } finally { await f.close(); }
});

it("intersects Provider and member selections at catalogs, native dispatch and revoked existing runs", async () => {
  const f = await fixture(); try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId), captured = f.home().captureNative(received, "source");
    const reads = vi.spyOn(f.database, "findSetting");
    const catalogReads = async (expectedModels: number) => {
      reads.mockClear();
      const catalog = await captured.client.catalog(signal());
      expect(catalog.backends[0]!.providers[0]!.models).toHaveLength(expectedModels);
      return reads.mock.calls.filter(([, , key]) => key === HOSTED_AGENT_SETTING_KEY).length;
    };
    const single = await catalogReads(1);
    f.models.push(...Array.from({ length: 63 }, (_, index) => ({ ...f.models[0]!, modelId: `extra-${index}` })));
    const expanded = await catalogReads(64);
    reads.mockRestore();
    console.info("Shared catalog settings reads", { oneModel: single, sixtyFourModels: expanded });
    expect(single).toBeGreaterThan(0);
    expect(expanded).toBe(single);
    await captured.client.open(f.open("model-grant"), signal());
    expect(await captured.client.call("model-grant", "before-revoke", { kind: "state" }, signal()))
      .toMatchObject({ binding: { nativeSessionId: "sdk-1" }, streaming: false });
    expect(f.created()).toBe(1);
    const share = f.sharing.list()[0]!, member = share.members[0]!;
    const request = create(contract.SetProviderShareModelAccessRequestSchema, { operationId: "deny-models", shareId: share.shareId, memberId: member.memberId,
      expectedRevision: share.revision, memberGeneration: member.generation, access: contract.toRemoteModelAccess([]) });
    f.sharing.setModelAccess(request); f.sharing.setModelAccess(request);
    await expect(captured.client.call("model-grant", "after-revoke", { kind: "state" }, signal())).rejects.toBeDefined();
    const catalog = await captured.client.catalog(signal()); expect(catalog.backends[0]!.providers[0]!.models).toEqual([]);
    expect(catalog.backends[0]!.providers[0]!.manageableModels).toEqual([]);
    await expect(captured.client.open(f.open("denied-model"), signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(f.created()).toBe(1);
    expect(() => f.sharing.setModelAccess(create(contract.SetProviderShareModelAccessRequestSchema, { ...request, access: contract.toRemoteModelAccess(undefined) }))).toThrow();
    const denied = f.sharing.list()[0]!;
    f.sharing.setModelAccess(create(contract.SetProviderShareModelAccessRequestSchema, { operationId: "select-model", shareId: share.shareId, memberId: member.memberId,
      expectedRevision: denied.revision, memberGeneration: denied.members[0]!.generation, access: contract.toRemoteModelAccess(["model"]) }));
    const settings = f.native.settings.snapshot();
    f.native.settings.update({ kind: "model_access", backendId: "native", providerId: "provider", modelIds: ["other-model"] }, settings.revision);
    expect((await captured.client.catalog(signal())).backends[0]!.providers[0]!.models).toEqual([]);
    await f.home().refresh(f.authority); expect(f.home().received()[0]!.models).toEqual([]);
  } finally { await f.close(); }
});

it("offers and validates member limits against the same group catalog the guest receives, even with a local factory", async () => {
  let groupModels: ProviderModel[] | undefined;
  const f = await fixture({ resolveSharedProvider: (backendId, providerId) => {
    if (!groupModels || providerId !== "provider") return undefined;
    return { models: groupModels, assertCurrent: () => {}, catalog: create(contract.HostedAgentBackendCatalogSchema, {
      backendId, instanceGeneration: 1n, providers: [{ providerId, remoteInvocationEnabled: true, connected: true,
        models: groupModels.map(model => toProtoModelDescriptor(backendId, model)) }]
    }) };
  } });
  try {
    groupModels = [{ ...f.models[0]!, modelId: "group-only" }];
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const current = async () => (await rpc.listProviderShares({})).owned[0]!;
    const original = await current();
    expect(original.availableModels.map(model => model.key?.modelId)).toEqual(["group-only"]);
    const limit = (modelId: string, recommendedModel: string) => rpc.setProviderShareModelAccess({
      operationId: crypto.randomUUID(), shareId: received.shareId, memberId: received.memberId,
      expectedRevision: original.revision, memberGeneration: original.members[0]!.generation,
      access: contract.toRemoteModelAccess(["group-only"]), budget: { basis: "member-input-output-7d", enabled: true,
        recommendedModel, rules: [{ id: "original", modelId, maxPercent: 35 }] }
    });
    await expect(limit("model", "group-only")).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(limit("group-only", "model")).rejects.toMatchObject({ code: Code.InvalidArgument });
    const saved = (await limit("group-only", "group-only")).share!;
    expect(saved.memberBudgets[0]?.status?.recommendedModel).toBe("group-only");
    await f.home().refresh(f.authority);
    expect((await f.home().insights(received.joinId, false, f.authority)).memberBudget).toMatchObject({
      recommendedModel: "group-only", rules: [{ rule: { modelId: "group-only", maxPercent: 35 } }]
    });
    groupModels = [];
    expect((await current()).availableModels).toEqual([]);
    groupModels = undefined;
    expect((await current()).availableModels.map(model => model.key?.modelId)).toEqual(["model"]);
    expect((await current()).memberBudgets[0]).toMatchObject({ policy: { recommendedModel: "group-only" }, status: { recommendedModel: "" } });
  } finally { await f.close(); }
});

it("keeps isolated plugin model access independent of member limits and lets the owner retire an older policy", async () => {
  const f = await fixture({ pluginEngine: true });
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const original = (await rpc.listProviderShares({})).owned[0]!;
    expect(original.memberBudgets).toEqual([]);
    expect(original.availableModels.map(model => model.key?.modelId)).toEqual(["model"]);
    const input = { shareId: received.shareId, memberId: received.memberId, expectedRevision: original.revision,
      memberGeneration: original.members[0]!.generation, access: contract.toRemoteModelAccess(["model"]) };
    const budget = { basis: "member-input-output-7d" as const, enabled: true, recommendedModel: "",
      rules: [{ id: "original", modelId: "model", maxPercent: 35 }] };
    for (const enabled of [true, false]) {
      await expect(rpc.setProviderShareModelAccess({ ...input, operationId: crypto.randomUUID(), budget: { ...budget, enabled } }))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
    }
    const allowed = (await rpc.setProviderShareModelAccess({ ...input, operationId: "select-plugin-model" })).share!;
    expect(allowed.members[0]?.generation).toBe(input.memberGeneration + 1n);
    expect(allowed.memberBudgets).toEqual([]);
    // A previous host may already have saved a policy. Reading it or
    // changing access from an older client must never silently erase it.
    f.sharing.records.setModelAccess(input.shareId, input.memberId, Number(allowed.revision),
      Number(allowed.members[0]!.generation), ["model"], budget);
    const old = (await rpc.listProviderShares({})).owned[0]!;
    expect(old.memberBudgets).toMatchObject([{ memberId: input.memberId, clearOnly: true, policy: budget }]);
    const kept = (await rpc.setProviderShareModelAccess({ ...input, operationId: "edit-plugin-access",
      access: contract.toRemoteModelAccess([]), expectedRevision: old.revision, memberGeneration: old.members[0]!.generation })).share!;
    expect(kept.memberBudgets[0]?.policy).toMatchObject(budget);
    const cleared = (await rpc.setProviderShareModelAccess({ ...input, operationId: "clear-plugin-rule",
      access: contract.toRemoteModelAccess([]), expectedRevision: kept.revision, memberGeneration: kept.members[0]!.generation,
      budget: { ...budget, enabled: false, rules: [] } })).share!;
    expect(cleared.memberBudgets).toEqual([]);
    expect(contract.readRemoteModelAccess(cleared.members[0]!.modelAccess)).toEqual([]);
  } finally { await f.close(); }
});

it("releases a 30-day total at local midnight without borrowing cache tokens or other members' usage", () => {
  const db = new OperationalStore(":memory:");
  try {
    const usage = new ProviderGroupUsageStore(db, "owner"), group = { backendId: "native", providerId: "account" };
    const member: ProviderSharingMemberRecord = { id: "original", generation: 1, incarnation: 1, homeServerId: "home",
      person: { name: "Original", avatarUrl: null }, status: "active", credentialDigest: "a".repeat(64), devices: [], joinedAt: 1, tokenLimit: 20 };
    const record = (id: string, partyId: string, at: number, complete = true) => {
      usage.capture(id, [{ group, partyId, memberKey: "account", nodeId: "node", nodeName: "Computer", partyName: partyId,
        agentKind: "native", backendId: "native", providerId: "account", modelId: id }]);
      usage.finish(id, { inputTokens: 7, outputTokens: 3, cacheReadTokens: 800, cacheWriteTokens: 100, totalTokens: 910,
        costMicros: 0, currencyCode: "USD", tokensComplete: complete, costComplete: false, estimated: false }, at);
    };
    const read = (memberWindow: { start: string; end: string }) => usage.rows({ group, memberWindow });
    const boundary = new Date(2026, 2, 1).getTime(), tomorrow = new Date(2026, 2, 31).getTime();
    record("expired", member.id, boundary - 1, false);
    record("first", member.id, boundary);
    record("last", member.id, tomorrow - 1);
    record("elsewhere", "other", tomorrow - 1, false);
    expect(tokenLimitSnapshot(tomorrow - 1, read)(member)).toMatchObject({ windowStart: "2026-03-01", windowEnd: "2026-03-30",
      nextWindowAtMs: BigInt(tomorrow), usedTokens: 20n, blocked: true });
    expect(budgetSnapshot(tomorrow - 1, read)(member, []).status?.totalTokens).toBe(10n);
    expect(tokenLimitSnapshot(tomorrow, read)(member)).toMatchObject({ windowStart: "2026-03-02", usedTokens: 10n, blocked: false });
    record("unknown", member.id, tomorrow, false);
    expect(tokenLimitSnapshot(tomorrow, read)(member)).toMatchObject({ state: "unavailable", blocked: true });
  } finally { db.close(); }
});

it("counts the owner's local and device caches before a share exists, rejects stale writes and never charges a guest", async () => {
  const f = await fixture();
  try {
    const account = { backendId: "native", providerId: "provider", backendInstanceGeneration: 1n };
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const status = () => rpc.getProviderShareOwnerTokenLimit({ account });
    const request = { account, operationId: "cap-owner", expectedRevision: 0n, change: { case: "maxTokens", value: 32n } } as const;
    expect(await rpc.listProviderShares({})).toMatchObject({ supportsOwnerTokenLimits: true, owned: [] });
    expect(await status()).toMatchObject({ account, revision: 0n, state: "empty", usedTokens: 0n, blocked: false });
    const guestRpc = ownerClient(f, "ProviderShareGuest foreign");
    await expect(guestRpc.getProviderShareOwnerTokenLimit({ account })).rejects.toBeDefined();
    await expect(guestRpc.setProviderShareOwnerTokenLimit(request)).rejects.toBeDefined();
    await expect(rpc.setProviderShareOwnerTokenLimit({ ...request, account: { ...account, backendInstanceGeneration: 2n } }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    for (const change of [undefined, { case: "clear", value: false }, { case: "maxTokens", value: 0n },
      { case: "maxTokens", value: 1_000_000_000_001n }] as const) {
      await expect(rpc.setProviderShareOwnerTokenLimit({ ...request, change })).rejects.toMatchObject({ code: Code.InvalidArgument });
    }
    const saved = await rpc.setProviderShareOwnerTokenLimit(request);
    expect(saved).toMatchObject({ account, limitTokens: 32n, blocked: false });
    expect(saved.revision).toBeGreaterThan(0n);
    expect(await rpc.setProviderShareOwnerTokenLimit(request)).toEqual(saved);
    const clear = { case: "clear", value: true } as const;
    await expect(rpc.setProviderShareOwnerTokenLimit({ ...request, change: clear })).rejects.toBeDefined();
    await expect(rpc.setProviderShareOwnerTokenLimit({ ...request, change: clear, operationId: "stale-owner" }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });

    f.database.upsertTarget({ id: "local", backendId: "native", displayName: "Local", workspaceRoot: f.root, trusted: true, managed: false });
    f.database.createSession({ id: "original", backendId: "native", targetId: "local", title: "Task",
      binding: { opaqueRef: "original", generation: 0 }, pinned: false, archived: false, permissionMode: "ask", planMode: false,
      providerId: "provider", modelId: "model", fastMode: false, createdAt: 1, updatedAt: 1 });
    const local = (measuredAt: number, count: number) => f.database.recordUsageObservation({ ownerId: "node", sessionId: "original",
      sourceId: "local", generation: 0, backendId: "native", providerId: "provider", modelId: "model", measuredAt,
      inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count, totalTokens: 4 * count });
    const day = 86_400_000, now = Date.now();
    local(now - 31 * day, 2);
    local(now - 30 * day, 5);
    expect(await status()).toMatchObject({ state: "recorded", usedTokens: 12n, blocked: false });

    const raw = f.connect({ origin: "http://127.0.0.1:43210", endpointPublicKey: `ed25519:${"a".repeat(64)}`,
      authorization: () => "Bearer private-owner-key", assertCurrent: () => {} });
    const source = sharedModelSource(new HostedAgentConnectClient(raw.native, () => {}));
    const input = { kind: "send", durableFence: false, input: { text: "Work", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
    const complete = async () => {
      await f.captured()!.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 10, cacheWriteTokens: 7,
        totalTokens: 20, cost: 0, nativeAccounting: { sourceId: "one", tokensComplete: true, costComplete: false, costEstimated: true } } });
      await f.captured()!.emit({ type: "done", outcome: "completed" });
    };
    await source.open(f.open("owner"), signal());
    await source.call("owner", "first", input, signal());
    await complete();
    expect(await status()).toMatchObject({ usedTokens: 32n, blocked: true });
    const denial = { publicError: { code: "HOSTED_AGENT_OWNER_TOKEN_LIMIT_PAUSED", retryable: false, stateMayHaveChanged: false } };
    await expect(source.call("owner", "blocked", input, signal())).rejects.toMatchObject(denial);
    await expect(source.open({ ...f.open("denied"), groupMember: true }, signal())).rejects.toMatchObject(denial);
    expect(await source.call("owner", "read", { kind: "state" }, signal())).toMatchObject({ streaming: false });
    await source.call("owner", "change", { kind: "set_model", providerId: "foreign-provider", modelId: "foreign-model" }, signal());
    await source.call("owner", "foreign", input, signal());
    await complete();
    expect((await rpc.getProviderShareOwnerTokenLimit({ account: { ...account, providerId: "foreign-provider" } })).usedTokens).toBe(20n);
    await expect(source.call("owner", "back", { kind: "set_model", providerId: "provider", modelId: "model" }, signal())).rejects.toMatchObject(denial);
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const guest = f.home().captureNative(received, f.home().localSourceDeviceId);
    await guest.client.open(f.open("member"), signal());
    await guest.client.call("member", "member", input, signal());
    await complete();
    expect((await f.home().insights(received.joinId, false, f.authority)).memberTokenLimit).toBeUndefined();
    expect((await rpc.listProviderShares({})).owned[0]!.memberTokenLimits).toMatchObject([
      { memberId: received.memberId, status: { usedTokens: 3n, blocked: false } }
    ]);
    expect((await status()).usedTokens).toBe(32n);
    local(now, 6);
    expect((await status()).usedTokens).toBe(36n);
    const restored = await rpc.setProviderShareOwnerTokenLimit({ account, operationId: "reset-owner", expectedRevision: saved.revision, change: clear });
    expect(restored).toMatchObject({ blocked: false, usedTokens: 36n });
    expect(restored.limitTokens).toBeUndefined();
    expect((await rpc.setProviderShareOwnerTokenLimit(request)).revision).toBe(restored.revision);
    await source.call("owner", "restored", { kind: "set_model", providerId: "provider", modelId: "model" }, signal());
    await source.call("owner", "resume", input, signal());
    await complete();
    expect((await status()).usedTokens).toBe(56n);
  } finally { await f.close(); }
});

it("blocks owner dispatch and rejects replacing an unreadable token policy without affecting sibling Providers", async () => {
  const f = await fixture();
  try {
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const account = { backendId: "native", providerId: "provider", backendInstanceGeneration: 1n };
    await rpc.setProviderShareOwnerTokenLimit({ account, operationId: "original-policy", change: { case: "maxTokens", value: 100n } });
    const scope = "provider-owner-limit.v1";
    const key = f.database.listSettings("service", scope)[0]!.key;
    for (const limit of ["100", 0, 1.5, 1_000_000_000_001]) {
      const damaged = f.database.setSetting("service", scope, key, { format: 1, limit });
      await expect(rpc.getProviderShareOwnerTokenLimit({ account })).rejects.toMatchObject({ code: Code.Unavailable });
      await expect(rpc.setProviderShareOwnerTokenLimit({ account, operationId: "clear-" + damaged.revision,
        expectedRevision: damaged.revision, change: { case: "clear", value: true } })).rejects.toMatchObject({ code: Code.Unavailable });
      expect(() => f.native.ownerLimits.assertAllowed(account)).toThrow(/cannot be read/u);
      expect(f.database.findSetting("service", scope, key)).toEqual(damaged);
      expect(() => f.native.ownerLimits.assertAllowed({ ...account, providerId: "foreign-provider" })).not.toThrow();
    }
  } finally { await f.close(); }
});

it("keeps unavailable usage distinct from zero and clears a paused owner without affecting the Provider grant", async () => {
  const f = await fixture();
  try {
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const account = { backendId: "native", providerId: "provider", backendInstanceGeneration: 1n };
    const limits = f.native.ownerLimits;
    limits.begin("no-receipt", account, "model", undefined);
    limits.finish("no-receipt", undefined, Date.now());
    const unavailable = await rpc.getProviderShareOwnerTokenLimit({ account });
    expect(unavailable).toMatchObject({ state: "unavailable", blocked: false });
    expect(unavailable.usedTokens).toBeUndefined();
    const saved = await rpc.setProviderShareOwnerTokenLimit({ account, operationId: "cap", change: { case: "maxTokens", value: 100n } });
    expect(saved).toMatchObject({ state: "unavailable", blocked: true });
    expect(() => limits.assertAllowed(account)).toThrow(/paused/u);
    expect(() => limits.assertAllowed(account, Date.now() + 32 * 86_400_000)).not.toThrow();
    expect(f.native.settings.providerEnabled("native", "provider")).toBe(true);
    const clear = { expectedRevision: saved.revision, account, operationId: "clear", change: { case: "clear", value: true } } as const;
    expect((await rpc.setProviderShareOwnerTokenLimit(clear)).blocked).toBe(false);
    expect(() => limits.assertAllowed(account)).not.toThrow();
    f.native.settings.update({ kind: "provider", backendId: "native", providerId: "provider", enabled: false }, f.native.settings.snapshot().revision);
    await expect(rpc.getProviderShareOwnerTokenLimit({ account })).rejects.toBeDefined();
    await expect(rpc.setProviderShareOwnerTokenLimit(clear)).rejects.toBeDefined();
  } finally { await f.close(); }
});

it("enforces the owner's 30-day total before model limits and allows only the current owner to clear it", async () => {
  const f = await fixture();
  try {
    f.models.push({ ...f.models[0]!, modelId: "small" });
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const scope = (share: contract.ProviderSharingOwned) => ({ shareId: received.shareId, memberId: received.memberId,
      expectedRevision: share.revision, memberGeneration: share.members[0]!.generation });
    const original = (await rpc.listProviderShares({})).owned[0]!;
    const restricted = (await rpc.setProviderShareModelAccess({ ...scope(original), operationId: "percent",
      access: contract.toRemoteModelAccess(undefined), budget: { basis: "member-input-output-7d", enabled: true,
        rules: [{ id: "original", modelId: "model", maxPercent: 35 }] } })).share!;
    const request = { ...scope(restricted), operationId: "total", change: { case: "maxTokens", value: 10n } } as const;
    await expect(ownerClient(f, "Bearer invalid").setProviderShareMemberTokenLimit(request)).rejects.toBeDefined();
    for (const change of [undefined, { case: "clear", value: false }, { case: "maxTokens", value: 0n },
      { case: "maxTokens", value: 1_000_000_000_001n }] as const) {
      await expect(rpc.setProviderShareMemberTokenLimit({ ...request, change })).rejects.toMatchObject({ code: Code.InvalidArgument });
    }
    const saved = (await rpc.setProviderShareMemberTokenLimit(request)).share!;
    expect(saved.memberTokenLimits).toMatchObject([{ memberId: received.memberId, status: {
      state: "empty", limitTokens: 10n, usedTokens: 0n, blocked: false } }]);
    expect((await rpc.setProviderShareMemberTokenLimit(request)).share).toEqual(saved);
    const clear = { case: "clear", value: true } as const;
    await expect(rpc.setProviderShareMemberTokenLimit({ ...request, change: clear })).rejects.toBeDefined();
    await expect(rpc.setProviderShareMemberTokenLimit({ ...request, operationId: "stale", change: clear })).rejects.toBeDefined();
    await f.home().refresh(f.authority);
    const current = f.home().listReceived()[0]!;
    const { client } = f.home().captureNative(current, f.home().localSourceDeviceId);
    const source = sharedModelSource(client);
    const input = { kind: "send", durableFence: false, input: { text: "Work", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
    await source.open(f.open("total"), signal());
    await source.call("total", "first", input, signal());
    await f.captured()!.emit({ type: "usage", usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 500, cacheWriteTokens: 100,
      totalTokens: 610, cost: 0, nativeAccounting: { sourceId: "one", tokensComplete: true, costComplete: false, costEstimated: true } } });
    await f.captured()!.emit({ type: "done", outcome: "completed" });
    const insights = () => f.home().insights(received.joinId, false, f.authority);
    const status = (await insights()).memberTokenLimit!;
    expect(status).toMatchObject({ state: "recorded", usedTokens: 10n, limitTokens: 10n, blocked: true });
    expect((Date.parse(status.windowEnd) - Date.parse(status.windowStart)) / 86400000).toBe(29);
    expect(await insights()).toMatchObject({ usageStatus: "disabled", days: [], memberBudget: { rules: [{ blocked: true }] } });
    const denial = { publicError: { code: "HOSTED_AGENT_MEMBER_TOKEN_LIMIT_PAUSED", retryable: false, stateMayHaveChanged: false } };
    await expect(source.call("total", "second", input, signal())).rejects.toMatchObject(denial);
    await expect(source.call("total", "switch", { kind: "set_model", providerId: "provider", modelId: "small" }, signal())).rejects.toMatchObject(denial);
    await expect(source.open({ ...f.open("new"), modelId: "small" }, signal())).rejects.toMatchObject(denial);
    expect(await source.call("total", "read", { kind: "state" }, signal())).toMatchObject({ streaming: false });
    expect(f.created()).toBe(1);
    const read = vi.spyOn(f.native, "sharingUsage").mockImplementation(() => { throw new Error("ledger closed"); });
    expect((await insights()).memberTokenLimit).toMatchObject({ state: "unavailable", blocked: true, limitTokens: 10n });
    await expect(source.open({ ...f.open("unknown"), modelId: "small" }, signal())).rejects.toMatchObject(denial);
    read.mockRestore();
    // The first native open enrolled a device and advanced the share revision.
    await expect(rpc.setProviderShareMemberTokenLimit({ ...scope(saved), operationId: "before-device", change: clear }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const enrolled = (await rpc.listProviderShares({})).owned[0]!;
    expect(enrolled.members[0]?.generation).toBe(saved.members[0]?.generation);
    const cleared = (await rpc.setProviderShareMemberTokenLimit({ ...scope(enrolled), operationId: "clear", change: clear })).share!;
    expect(cleared.memberTokenLimits[0]?.status?.limitTokens).toBeUndefined();
    expect(cleared.memberBudgets[0]?.status?.rules[0]?.blocked).toBe(true);
    await f.home().refresh(f.authority);
    expect((await insights()).memberTokenLimit).toBeUndefined();
    const restored = f.home().captureNative(f.home().listReceived()[0]!, f.home().localSourceDeviceId);
    await restored.client.open({ ...f.open("restored"), modelId: "small" }, signal());
  } finally { await f.close(); }
});

it("enforces the original shared member limit on another send, a switch and onward opens while keeping receipts readable", async () => {
  const f = await fixture();
  try {
    f.models.push({ ...f.models[0]!, modelId: "small" });
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const rpc = ownerClient(f, "Bearer private-owner-key");
    const original = (await rpc.listProviderShares({})).owned[0]!;
    const request = { operationId: "budget", shareId: received.shareId, memberId: received.memberId,
      expectedRevision: original.revision, memberGeneration: original.members[0]!.generation, access: contract.toRemoteModelAccess(undefined),
      budget: { basis: "member-input-output-7d", enabled: true, recommendedModel: "small",
        rules: [{ id: "limit", modelId: "model", maxPercent: 50 }] } };
    await expect(ownerClient(f, "Bearer invalid").setProviderShareModelAccess(request)).rejects.toBeDefined();
    const saved = (await rpc.setProviderShareModelAccess(request)).share!;
    expect(saved.memberBudgets[0]?.status).toMatchObject({ state: "empty", totalTokens: 0n, recommendedModel: "small",
      rules: [{ blocked: false, wouldBlock: false, tokens: 0n }] });
    expect((await rpc.setProviderShareModelAccess(request)).share).toEqual(saved);
    await expect(rpc.setProviderShareModelAccess({ ...request, budget: { ...request.budget, enabled: false } })).rejects.toBeDefined();
    await f.home().refresh(f.authority);
    const current = f.home().listReceived()[0]!;
    const recipient = { shareId: "onward", memberId: "onward-member", generation: 1, name: "Third person", avatarUrl: null };
    await f.home().syncReshares(current, [recipient], signal());
    const consent = f.sharing.list()[0]!.reshares[0]!;
    f.sharing.decideReshare(create(contract.DecideProviderReshareRequestSchema, { operationId: "approve-budget-reshare", id: consent.id, approve: true }));
    await f.home().syncReshares(current, [recipient], signal());
    const { client } = f.home().captureNative(current, f.home().localSourceDeviceId);
    const input = { kind: "send", durableFence: false, input: { text: "Work", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
    await client.open(f.open("limited"), signal());
    const settle = async (id: string, count: number) => {
      await client.call("limited", id, input, signal());
      await f.captured()!.emit({ type: "usage", usage: { inputTokens: count - 2, outputTokens: 2, cacheReadTokens: 500, cacheWriteTokens: 100,
        totalTokens: count + 600, cost: 0.0001, nativeAccounting: { sourceId: id, tokensComplete: true, costComplete: true, costEstimated: false } } });
      await f.captured()!.emit({ type: "done", outcome: "completed" });
    };
    await settle("first", 10);
    const details = await f.home().insights(current.joinId, false, f.authority);
    expect(details).toMatchObject({ usageStatus: "disabled", days: [], memberBudget: { state: "recorded", totalTokens: 10n,
      rules: [{ blocked: true, usedPercent: 100 }], recommendedModel: "small" } });
    expect(details.memberBudget).not.toHaveProperty("modelUsage");
    await expect(client.call("limited", "first", input, signal())).resolves.toBeNull();
    expect(await client.call("limited", "after-limit", { kind: "state" }, signal())).toMatchObject({ streaming: false });
    await expect(client.call("limited", "next", input, signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    const source = sharedModelSource(client);
    const rejection = await source.call("limited", "from-source", input, signal()).catch((error: unknown) => error);
    expect(rejection).toMatchObject({ publicError: { code: "HOSTED_AGENT_MEMBER_BUDGET_PAUSED", phase: "dispatch",
      retryable: false, stateMayHaveChanged: false, recovery: expect.stringContaining("another model") } });
    expect(decideProviderGroupFailure(providerGroupFailureSignals(rejection), "run")).toMatchObject({
      action: "switch", cool: false, connection: null
    });
    const onward = f.home().captureNative(current, f.home().localSourceDeviceId, recipient);
    await expect(onward.client.open(f.open("onward"), signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(sharedModelSource(onward.client).open(f.open("source-onward"), signal())).rejects.toMatchObject({
      publicError: { code: "HOSTED_AGENT_MEMBER_BUDGET_PAUSED", phase: "session_start", retryable: false, stateMayHaveChanged: false }
    });
    const target = { id: "original-target", backendId: current.backendId, displayName: "Original Source", workspaceRoot: f.root, trusted: true, managed: true };
    const close = vi.fn((runId: string) => onward.close(runId, signal()));
    const adapter = new HostedAgentSourceAdapter({ id: current.backendId,
      source: { targetDeviceId: current.hostServerId, controllerDeviceId: f.home().localSourceDeviceId, backendId: current.nativeBackendId },
      describe: () => ({ id: current.backendId, adapterKind: "hosted", instanceGeneration: 1, displayName: "Received", health: "healthy",
        version: "1", installationState: "installed", authenticationState: "not_required", capabilities: new Map(), models: current.models, tools: [], diagnostics: [] }),
      assertContext: () => onward.assertCurrent(), readPolicy: () => ({ permissionMode: "ask", fastMode: false }),
      workspace: async () => ({ platform: process.platform as "win32" | "linux" | "darwin", shell: "bash", isGitRepository: false }),
      capture: async runId => ({ client: sharedModelSource(onward.client), assertCurrent: onward.assertCurrent, close: () => close(runId),
        createController: () => { throw new Error("A paused model must not open a controller."); } }) });
    try {
      await expect(adapter.createSession({ target, providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false },
        { sessionId: "paused", target, generation: 1, backendInstanceGeneration: 1, operationId: "create-paused", signal: signal(),
          emit: async () => {}, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1024,
          storeArtifact: async () => { throw new Error("No artifacts."); } })).rejects.toMatchObject({
        publicError: { code: "HOSTED_AGENT_MEMBER_BUDGET_PAUSED", phase: "session_start", retryable: false, stateMayHaveChanged: false }
      });
      expect(close).toHaveBeenCalledTimes(1);
    } finally { await adapter.dispose(); }
    expect(f.created()).toBe(1);
    const switchTo = (id: string, modelId: string) => source.call("limited", id, { kind: "set_model", providerId: "provider", modelId }, signal());
    await switchTo("switch-small", "small");
    await settle("second", 10);
    expect(f.sharing.list()[0]!.memberBudgets[0]!.status).toMatchObject({ totalTokens: 20n, rules: [{ usedPercent: 50, blocked: true }] });
    await expect(client.call("limited", "still-at-limit", { kind: "set_model", providerId: "provider", modelId: "model" }, signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(switchTo("source-still-at-limit", "model")).rejects.toMatchObject({ publicError: { code: "HOSTED_AGENT_MEMBER_BUDGET_PAUSED" } });
    await settle("third", 20);
    await switchTo("restored", "model");
    expect(f.sharing.list()[0]!.memberBudgets[0]!.status).toMatchObject({ totalTokens: 40n, rules: [{ usedPercent: 25, blocked: false }] });
  } finally { await f.close(); }
});

it("does not mistake generic denials, transport errors or quoted limit messages for member policy decisions", async () => {
  for (const error of [new ConnectError("This model is paused by your shared account limit.", Code.PermissionDenied),
    new ConnectError("Disconnected", Code.Unavailable, { "x-joko-share-limit": "member-input-output-7d" }),
    new ConnectError("Access changed", Code.PermissionDenied, { "x-joko-share-limit": "other" })]) {
    const fail = async (): Promise<never> => { throw error; };
    const source = sharedModelSource({ open: fail, call: fail, infer: fail });
    await expect(source.call("original", "read", { kind: "state" }, signal())).rejects.toBe(error);
  }
});

it("keeps unavailable model drafts private and limits only matching models when the ledger cannot be read", async () => {
  const f = await fixture();
  try {
    f.models.push({ ...f.models[0]!, modelId: "small" });
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const change = (modelId: string, enabled: boolean, recommendedModel: string, maxPercent = 30) => {
      const current = f.sharing.list()[0]!;
      return f.sharing.setModelAccess(create(contract.SetProviderShareModelAccessRequestSchema, { operationId: crypto.randomUUID(),
        shareId: received.shareId, memberId: received.memberId, expectedRevision: current.revision, memberGeneration: current.members[0]!.generation,
        access: contract.toRemoteModelAccess(["model", "small"]), budget: { basis: "member-input-output-7d", enabled, recommendedModel,
          rules: [{ id: "rule", modelId, maxPercent }] } }));
    };
    expect(() => change("foreign-model", true, "")).toThrow();
    expect(() => change("model", true, "foreign-model")).toThrow();
    change("small", false, "small");
    await f.home().refresh(f.authority);
    expect((await f.home().insights(received.joinId, false, f.authority)).memberBudget).toBeUndefined();
    f.models.pop();
    expect(change("small", true, "small").memberBudgets[0]?.status?.recommendedModel).toBe("");
    const read = vi.spyOn(f.native, "sharingUsage").mockImplementation(() => { throw new Error("ledger closed"); });
    const unavailable = change("model", true, "model");
    expect(unavailable.memberBudgets[0]?.status).toMatchObject({ state: "unavailable", recommendedModel: "", rules: [{ blocked: true }] });
    f.sharing.setVisibility(create(contract.SetProviderShareVisibilityRequestSchema, { operationId: "read-unavailable", shareId: received.shareId,
      expectedRevision: unavailable.revision, visibility: { usage: true } }));
    await f.home().refresh(f.authority);
    expect(await f.home().insights(received.joinId, true, f.authority)).toMatchObject({ usageStatus: "unavailable", days: [],
      memberBudget: { state: "unavailable", rules: [{ blocked: true }] } });
    await expect(f.home().captureNative(f.home().listReceived()[0]!, f.home().localSourceDeviceId).client.open(f.open("unavailable"), signal()))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(change("model", true, "model", 100).memberBudgets[0]?.status).toMatchObject({ state: "unavailable", recommendedModel: "model", rules: [{ blocked: false }] });
    await f.home().refresh(f.authority);
    await f.home().captureNative(f.home().listReceived()[0]!, f.home().localSourceDeviceId).client.open(f.open("unlimited"), signal());
    read.mockRestore();
    expect(f.sharing.list()[0]!.memberBudgets[0]?.status?.state).toBe("empty");
  } finally { await f.close(); }
});

it("rechecks the original provider when a single-account quota request reaches a newer shared group", async () => {
  let groupModels: readonly ProviderModel[] | undefined;
  const unlimited = create(contract.ProviderSharingQuotaAccountSchema, { state: "unlimited" });
  const readQuota = vi.fn(async () => [unlimited]);
  const f = await fixture({ readQuota, resolveSharedProvider: (backendId, providerId) => {
    if (!groupModels || providerId !== "provider") return undefined;
    return { models: groupModels, assertCurrent() {}, catalog: create(contract.HostedAgentBackendCatalogSchema, {
      backendId, instanceGeneration: 1n, providers: [{ providerId, remoteInvocationEnabled: true, connected: true, group: { memberCount: 1 },
        models: groupModels.map(model => toProtoModelDescriptor(backendId, model)) }]
    }) };
  } });
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const share = f.sharing.list()[0]!;
    f.sharing.setVisibility(create(contract.SetProviderShareVisibilityRequestSchema, { operationId: "allow-quota",
      shareId: share.shareId, expectedRevision: share.revision, visibility: { quota: true } }));
    await f.home().refresh(f.authority);
    const single = () => f.home().insights(received.joinId, false, f.authority, { singleAccountOnly: true });
    expect(await single()).toMatchObject({ quotaStatus: "ready", accounts: [{ state: "unlimited" }] });
    expect(readQuota).toHaveBeenLastCalledWith("native", "provider", expect.anything(), { cachedOnly: false });
    const snapshot = () => f.home().insights(received.joinId, false, f.authority, { singleAccountOnly: true, cachedQuotaOnly: true });
    expect(await snapshot()).toMatchObject({ quotaStatus: "ready", accounts: [{ state: "unlimited" }] });
    expect(readQuota).toHaveBeenLastCalledWith("native", "provider", expect.anything(), { cachedOnly: true });
    const scoped = (modelId: string, cachedQuotaOnly: boolean) => f.home().insights(received.joinId, false, f.authority,
      { singleAccountOnly: true, cachedQuotaOnly, quotaModelId: modelId });
    expect(await scoped("foreign-model", true)).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(await scoped("model", false)).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(readQuota).toHaveBeenCalledTimes(2);
    expect(await scoped("model", true)).toMatchObject({ quotaStatus: "ready", accounts: [{ state: "unlimited" }] });
    expect(readQuota).toHaveBeenLastCalledWith("native", "provider", expect.anything(), { cachedOnly: true, modelId: "model" });
    groupModels = [f.models[0]!];
    expect(await single()).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(await snapshot()).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(readQuota).toHaveBeenCalledTimes(3);
    expect(await f.home().insights(received.joinId, false, f.authority)).toMatchObject({
      quotaStatus: "ready", accounts: [{ state: "unlimited" }]
    });
    groupModels = undefined;
    readQuota.mockImplementationOnce(async () => { groupModels = [f.models[0]!]; return [unlimited]; });
    expect(await single()).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(await single()).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(readQuota).toHaveBeenCalledTimes(5);
    groupModels = undefined;
    const updated = f.sharing.list()[0]!;
    f.sharing.setModelAccess(create(contract.SetProviderShareModelAccessRequestSchema, { operationId: "remove-model",
      shareId: updated.shareId, expectedRevision: updated.revision, memberId: received.memberId,
      memberGeneration: BigInt(received.generation), access: contract.toRemoteModelAccess([]) }));
    await f.home().refresh(f.authority);
    expect(await scoped("model", true)).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    expect(readQuota).toHaveBeenCalledTimes(5);
  } finally { await f.close(); }
});

it("reads quota and only the requesting member's numeric usage on demand and fences a late quota after visibility changes", async () => {
  let release!: () => void, delayed = false;
  const readQuota = vi.fn(async () => {
    if (delayed) await new Promise<void>(resolve => { release = resolve; });
    return [create(contract.ProviderSharingQuotaAccountSchema, { state: "ready", usage: { providerId: "shared-provider", observedAt: { seconds: BigInt(Math.floor(Date.now() / 1000)) }, primaryWindow: { usedPercent: 25 } } })];
  });
  const f = await fixture({ readQuota });
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    let value = await f.home().insights(received.joinId, false, f.authority);
    expect(value.quotaStatus).toBe("disabled"); expect(value.usageStatus).toBe("disabled"); expect(readQuota).not.toHaveBeenCalled();
    let share = f.sharing.list()[0]!;
    f.sharing.setVisibility(create(contract.SetProviderShareVisibilityRequestSchema, { operationId: "share-insights", shareId: share.shareId, expectedRevision: share.revision,
      visibility: { quota: true, usage: true } }));
    await f.home().refresh(f.authority);
    value = await f.home().insights(received.joinId, false, f.authority);
    expect(value).toMatchObject({ quotaStatus: "ready", usageStatus: "not_requested", days: [] }); expect(readQuota).toHaveBeenCalledTimes(1);
    const recipient = { shareId: "onward", memberId: "onward-member", generation: 1, name: "Third person", avatarUrl: null };
    await f.home().syncReshares(received, [recipient], signal());
    const consent = f.sharing.list()[0]!.reshares[0]!;
    f.sharing.decideReshare(create(contract.DecideProviderReshareRequestSchema, { operationId: "approve-usage-reshare", id: consent.id, approve: true }));
    await f.home().syncReshares(received, [recipient], signal());
    for (const [runId, onward] of [["usage-turn", undefined], ["reshare-usage-turn", recipient]] as const) {
      const captured = f.home().captureNative(received, f.home().localSourceDeviceId, onward);
      await captured.client.open(f.open(runId), signal());
      await captured.client.call(runId, "usage-send", { kind: "send", durableFence: false, input: { text: "Work", images: [], files: [], mentions: [], disposition: "prompt" } }, signal());
      await f.captured()!.emit({ type: "usage", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, cost: 0.0001,
        nativeAccounting: { sourceId: runId, tokensComplete: true, costComplete: true, costEstimated: false } } });
      await f.captured()!.emit({ type: "done", outcome: "completed" });
    }
    value = await f.home().insights(received.joinId, true, f.authority);
    expect(value.days).toHaveLength(1); expect(value.days[0]).toMatchObject({ turns: 2n, inputTokens: 20n, outputTokens: 10n, costMicros: 200n });
    expect(JSON.stringify(value, (_key, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain("private-native");
    delayed = true; const reading = f.home().insights(received.joinId, true, f.authority);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    share = f.sharing.list()[0]!;
    f.sharing.setVisibility(create(contract.SetProviderShareVisibilityRequestSchema, { operationId: "stop-insights", shareId: share.shareId,
      expectedRevision: share.revision, visibility: { quota: false, usage: false } }));
    release(); await expect(reading).rejects.toBeDefined(); delayed = false;
    await f.home().refresh(f.authority); value = await f.home().insights(received.joinId, true, f.authority);
    expect(value).toMatchObject({ quotaStatus: "disabled", usageStatus: "disabled", accounts: [], days: [] });
  } finally { release?.(); await f.close(); }
});

it("publishes the current Provider entrance while preserving the recipient's pinned locator after withdrawal", async () => {
  let origin = "http://127.0.0.1:43210";
  const f = await fixture({ origin: () => origin });
  try {
    origin = "https://current.trycloudflare.com";
    const request = create(contract.CreateProviderShareLinkRequestSchema, { operationId: "public-provider", backendId: "native", providerId: "provider", providerName: "My Provider", owner: { name: "Issuer" } });
    const invitation = f.sharing.issue(request), parsed = contract.parseProviderSharingLink(invitation.link);
    expect(parsed.origin).toBe(origin);
    origin = "http://127.0.0.1:43210";
    expect(f.sharing.issue(request).link).toBe(invitation.link);
    const fresh = contract.parseProviderSharingLink(f.sharing.issue(create(contract.CreateProviderShareLinkRequestSchema, { ...request, operationId: "fallback-provider" })).link);
    expect(fresh.origin).toBe(origin);
    const preview = await f.home().preview(invitation.link, f.authority);
    expect(preview.hostOrigin).toBe(parsed.origin);
    const intent = await f.apply(invitation.link), received = await f.approve(intent.request!.requestId);
    expect(f.home().received()[0]?.hostOrigin).toBe(parsed.origin);
    await f.restart(); await f.home().refresh(f.authority);
    expect(f.home().received()[0]).toMatchObject({ joinId: received.joinId, hostOrigin: parsed.origin, state: "active" });
  } finally { await f.close(); }
});

it("restores an unknown submitted application with the sealed original credential and no duplicate submit", async () => {
  const f = await fixture(); try {
    const invitation = f.issue(); f.loseSubmit(); const intent = await f.apply(invitation.link, "original-application");
    expect(intent.status).toBe("unknown"); expect(f.submits()).toBe(1); await f.restart(); await f.home().refresh(f.authority);
    const recovered = f.home().intents()[0]!; expect(recovered.status).toBe("pending"); expect(recovered.request?.pairingCode).toMatch(/^\d{4}$/u); expect(f.submits()).toBe(1);
    expect(f.sharing.list()[0]!.requests[0]!.pairingCode).toBe(recovered.request!.pairingCode);
    const received = await f.approve(recovered.request!.requestId); expect(received.state).toBe("active");
    const disk = await readFile(join(f.root, "received-home", "home.json"), "utf8");
    expect(disk).not.toContain(invitation.link); expect(disk).not.toContain(contract.parseProviderSharingLink(invitation.link).secret); expect(disk).not.toContain("ProviderShareGuest ");
    expect(JSON.stringify(f.database.listSettings().map(row => row.value))).not.toContain(contract.parseProviderSharingLink(invitation.link).secret);
  } finally { await f.close(); }
});
it.each([undefined, Code.Unavailable, Code.PermissionDenied])("discards a late refresh after leaving a Provider (%j)", async errorCode => {
  const f = await fixture(); let release!: () => void, refresh: Promise<void> | undefined;
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    let reading = false;
    f.afterRead(async () => {
      reading = true; await new Promise<void>(resolve => { release = resolve; });
      if (errorCode !== undefined) throw new ConnectError("Delayed response", errorCode);
    });
    refresh = f.home().refresh(f.authority);
    await vi.waitFor(() => expect(reading).toBe(true));
    await f.home().leave("leave-during-refresh", received.joinId, f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("removed");
    release(); await refresh; f.afterRead(undefined);
    await f.home().refresh(f.authority);
    expect(f.home().received()[0]).toMatchObject({ state: "removed", models: [] });
    const disk = JSON.parse(await readFile(join(f.root, "received-home", "home.json"), "utf8"));
    expect(disk.joined[0][1].credential).toBeUndefined(); expect(disk.intents[0].memberCredential).toBeUndefined();
    await f.restart(); expect(f.home().received()[0]).toMatchObject({ state: "removed", models: [] });
    expect(() => f.home().captureNative(received, "source-computer")).toThrow();
  } finally { release?.(); f.afterRead(undefined); await refresh?.catch(() => undefined); await f.close(); }
});
it("confines a real native guest to the issued Provider and leaves only terminal cleanup after revocation", async () => {
  const f = await fixture(); try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId), capture = f.home().captureNative(received, "original-computer");
    const catalog = await capture.client.catalog(signal()); expect(catalog.backends[0]!.providers.map(row => row.providerId)).toEqual(["provider"]);
    const input = f.open("first"); await capture.client.open(input, signal()); await capture.client.call(input.runId, "first-send", { kind: "send", durableFence: false, input: { text: "Work on my Source", images: [], files: [], mentions: [], disposition: "prompt" } }, signal());
    expect(f.captured()?.hostedExecution?.trust).toBe("guest"); expect(f.native.host.activeProviderTurns("native", "provider")).toBe(1);
    await f.captured()!.emit({ type: "run_state", state: "waiting" }); expect(f.native.host.activeProviderTurns("native", "provider")).toBe(1);
    await f.captured()!.emit({ type: "done", outcome: "completed" }); expect(f.native.host.activeProviderTurns("native", "provider")).toBe(0);
    await expect(capture.client.open({ ...input, runId: "foreign", nativeSessionId: "native-foreign", providerId: "foreign-provider", modelId: "foreign-model" }, signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    const guestRaw = f.connect({ origin: "http://127.0.0.1:43210", endpointPublicKey: `ed25519:${"a".repeat(64)}`, authorization: f.secret, sourceDeviceId: "original-computer", assertCurrent: () => {} });
    const ownerTransport = createRouterTransport(router => router.service(contract.ProviderSharingService, createProviderSharingConnectService({ host: f.sharing, home: f.home(), connections: f.connections })),
      { transport: { interceptors: [next => async request => { request.header.set("authorization", f.secret()); return next(request); }] } });
    await expect(createClient(contract.ProviderSharingService, ownerTransport).listProviderShares({})).rejects.toBeDefined();
    const record = new HostedAgentStore(f.database).list()[0]!, privateRoot = join(f.root, "native", record.key);
    f.unknownCleanup(true); f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, { operationId: "remove", shareId: received.shareId, memberId: received.memberId, generation: BigInt(received.generation), action: "remove" }));
    await f.sharing.reconcile(); expect(f.native.slots.summary().total).toBe(1); expect((await stat(privateRoot)).isDirectory()).toBe(true);
    await expect(guestRaw.native.getHostedAgentCatalog({ format: 1 })).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(guestRaw.native.callHostedAgent({ format: 1, runId: input.runId, callId: "after-remove", commandJson: encodeHostedAgentValue({ kind: "state" }) })).rejects.toBeDefined();
    await expect(guestRaw.native.readHostedAgentArtifact({ format: 1, runId: input.runId, artifactId: "artifact", maximumBytes: 10 })).rejects.toBeDefined();
    await expect(capture.close(input.runId, signal())).rejects.toBeDefined(); expect(new HostedAgentStore(f.database).find(record.key)).toBeDefined();
    f.unknownCleanup(false); await capture.close(input.runId, signal()); expect(f.native.slots.summary().total).toBe(0); expect(new HostedAgentStore(f.database).find(record.key)).toBeUndefined();
    await expect(stat(privateRoot)).rejects.toMatchObject({ code: "ENOENT" });
    await f.home().refresh(f.authority); expect(f.home().listReceived()[0]!.state).toBe("removed");
    const disk = JSON.parse(await readFile(join(f.root, "received-home", "home.json"), "utf8")); expect(disk.joined[0][1].credential).toBeUndefined(); expect(disk.intents[0].memberCredential).toBeUndefined();
  } finally { f.unknownCleanup(false); await f.close(); }
});
it("does not revive either end of a relay when a withdrawn recipient is proposed and approved again", async () => {
  const f = await fixture();
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const recipient = { shareId: "onward-share", memberId: "third-person", generation: 1, name: "Third person", avatarUrl: null };
    const sync = () => f.home().syncReshares(received, [recipient], signal());
    const approve = (id: string) => f.sharing.decideReshare(create(contract.DecideProviderReshareRequestSchema, { operationId: crypto.randomUUID(), id, approve: true }));
    await sync();
    const original = f.sharing.list()[0]!.reshares[0]!;
    approve(original.id);
    await sync();
    const source = f.home().captureNative(received, f.home().localSourceDeviceId, recipient);
    const context = createHandlerContext({ service: contract.HostedAgentService, method: contract.HostedAgentService.method.openHostedAgent,
      protocolName: "connect", requestMethod: "POST", url: "http://localhost", contextValues: createContextValues() });
    context.requestHeader.set("authorization", f.secret());
    context.requestHeader.set(PROVIDER_SHARING_SOURCE_DEVICE_HEADER, f.home().localSourceDeviceId);
    context.requestHeader.set(PROVIDER_SHARING_RECIPIENT_HEADER, providerSharingReshareKey(recipient));
    const host = f.sharing.authenticateNative(context);
    await sync();
    source.assertCurrent();
    host.assertCurrent();
    await f.home().syncReshares(received, [], signal());
    await sync();
    expect(() => approve(original.id)).toThrow();
    const replacement = f.sharing.list()[0]!.reshares[0]!;
    expect(replacement.state).toBe("pending");
    approve(replacement.id);
    await sync();
    expect(() => source.assertCurrent()).toThrow();
    expect(() => host.assertCurrent()).toThrow();
    f.home().captureNative(received, f.home().localSourceDeviceId, recipient).assertCurrent();
    f.sharing.authenticateNative(context).assertCurrent();
  } finally { await f.close(); }
});
it("atomically replaces full reshare batches, keeps person consent across pause, and rechecks before native admission", async () => {
  const f = await fixture(); try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId);
    const recipient = { shareId: "onward-share", memberId: "third-person", generation: 1, name: "Third person", avatarUrl: null }, key = providerSharingReshareKey(recipient);
    await f.home().syncReshares(received, [recipient], signal()); expect(f.home().canRelayToRecipient(received, recipient).approved).toBe(false);
    let consent = f.sharing.list()[0]!.reshares[0]!; f.sharing.decideReshare(create(contract.DecideProviderReshareRequestSchema, { operationId: "consent", id: consent.id, approve: true }));
    await f.home().syncReshares(received, [recipient], signal()); const relay = f.home().captureNative(received, f.home().localSourceDeviceId, recipient);
    expect(f.home().canRelayToRecipient(received, recipient).approved).toBe(true);
    let release!: () => void, waiting = false; f.beforeCreate(async () => { waiting = true; await new Promise<void>(ready => { release = ready; }); });
    const opening = relay.client.open(f.open("relay-before-revoke"), signal()); void opening.catch(() => {}); await vi.waitFor(() => expect(waiting).toBe(true));
    f.sharing.decideReshare(create(contract.DecideProviderReshareRequestSchema, { operationId: "revoke-consent", id: consent.id, approve: false })); release();
    await opening;
    await expect(relay.client.call("relay-before-revoke", "after-admission-revoke", { kind: "state" }, signal())).rejects.toBeDefined();
    await f.sharing.reconcile(); expect(f.created()).toBe(0); f.beforeCreate(undefined);
    const guest = f.connect({ origin: "http://127.0.0.1:43210", endpointPublicKey: `ed25519:${"a".repeat(64)}`, authorization: f.secret, sourceDeviceId: f.home().localSourceDeviceId, assertCurrent: () => {} }).guest;
    const batch = { id: "full_batch_identity_1", count: 2 };
    expect((await guest.syncProviderReshares({ entries: [{ key, person: { name: "Third person" } }], batch: { ...batch, index: 0 } })).complete).toBe(false);
    expect(f.sharing.list()[0]!.reshares).toHaveLength(1);
    await expect(guest.syncProviderReshares({ entries: [{ key, person: { name: "Conflicting identity" } }], batch: { ...batch, index: 0 } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect((await guest.syncProviderReshares({ entries: [{ key: "new_recipient_key_2", person: { name: "Other person" } }], batch: { ...batch, index: 1 } })).complete).toBe(true);
    expect(f.sharing.list()[0]!.reshares).toHaveLength(2);
    await guest.syncProviderReshares({ entries: [] }); expect(f.sharing.list()[0]!.reshares).toEqual([]);
  } finally { await f.close(); }
});
it("resumes the same private native binding after a paused membership while the old generation remains denied", async () => {
  const f = await fixture(); try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId), first = f.home().captureNative(received, "source-computer");
    const input = f.open("before-pause"); await first.client.open(input, signal()); await first.client.call(input.runId, "ready", { kind: "state" }, signal());
    const record = new HostedAgentStore(f.database).list()[0]!;
    f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, { operationId: "pause-member", shareId: received.shareId, memberId: received.memberId, generation: BigInt(received.generation), action: "pause" }));
    await f.home().refresh(f.authority); await f.sharing.reconcile(); expect(f.home().listReceived()[0]!.state).toBe("paused");
    await expect(first.client.call(input.runId, "old-paused-generation", { kind: "state" }, signal())).rejects.toBeDefined();
    const paused = f.sharing.list()[0]!.members[0]!;
    f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, { operationId: "resume-member", shareId: received.shareId, memberId: paused.memberId, generation: paused.generation, action: "resume" }));
    await f.home().refresh(f.authority); const current = f.home().captureNative(f.home().listReceived()[0]!, "source-computer");
    await current.client.open({ ...input, start: "resume", runId: "after-pause" }, signal()); await current.client.call("after-pause", "resumed", { kind: "state" }, signal());
    const resumed = new HostedAgentStore(f.database).list()[0]!; expect(resumed.key).toBe(record.key); expect(resumed.binding).toEqual(record.binding); expect(f.created()).toBe(1);
    await expect(first.client.call(input.runId, "still-old-generation", { kind: "state" }, signal())).rejects.toBeDefined();
  } finally { await f.close(); }
});
it("runs the published native SDK through an approved received Provider and reads only the original Source workspace", { timeout: 75_000 }, async () => {
  let requests = 0;
  const modelServer = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString(); expect(request.headers.authorization).toBe("Bearer private-model-key"); requests++;
    if (requests === 2) expect(body).toContain("ORIGINAL_RECEIVED_SOURCE_BYTES");
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: `native-${requests}`, object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0,
      delta: requests === 1 ? { role: "assistant", tool_calls: [{ index: 0, id: "original-source-read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "proof.txt" }) } }] }
        : { role: "assistant", content: "Confirmed ORIGINAL_RECEIVED_SOURCE_BYTES." }, finish_reason: requests === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(ready => modelServer.listen(0, "127.0.0.1", ready)); const address = modelServer.address(); if (!address || typeof address === "string") throw new Error("Missing model listener.");
  const f = await fixture({ backendId: "pi", createNative: async creation => createPiAdapter({ agentHome: creation.home, sessionRoot: creation.home,
    includeManagedSubagentTools: () => false, settings: { compaction: { enabled: false }, retry: { enabled: false } }, environment: { PRIVATE_MODEL_KEY: "private-model-key" },
    providers: [{ id: "provider", api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: "PRIVATE_MODEL_KEY",
      models: [{ id: "model", contextWindow: 32768, maxTokens: 1024, input: ["text"] }] }] }) });
  let adapter: HostedAgentSourceAdapter | undefined, poller: HostedAgentPoller | undefined;
  try {
    const intent = await f.apply(f.issue().link), received = await f.approve(intent.request!.requestId), capture = f.home().captureNative(received, "source-computer");
    const workspace = join(f.root, "source-workspace"); await mkdir(workspace); await writeFile(join(workspace, "proof.txt"), "ORIGINAL_RECEIVED_SOURCE_BYTES");
    const sourceBackendId = received.backendId, events: EventPayload[] = [];
    const target = { id: "source-target", backendId: sourceBackendId, displayName: "Original Source", workspaceRoot: workspace, trusted: true, managed: true };
    const descriptor: BackendDescriptor = { id: sourceBackendId, adapterKind: "hosted", instanceGeneration: 1, displayName: "Received Provider", health: "healthy", version: "1",
      installationState: "installed", authenticationState: "not_required", capabilities: new Map(), models: received.models, tools: [], diagnostics: [] };
    poller = new HostedAgentPoller(capture.client); const activePoller = poller;
    const assertContext = (context: AdapterContext) => { capture.assertCurrent(); if (context.target.id !== target.id || context.target.workspaceRoot !== workspace) throw new Error("Foreign Source."); };
    adapter = new HostedAgentSourceAdapter({ id: sourceBackendId, source: { targetDeviceId: received.hostServerId, controllerDeviceId: "source-computer", backendId: "pi" },
      describe: () => descriptor, assertContext, readPolicy: () => ({ permissionMode: "bypassPermissions", fastMode: false }),
      workspace: async () => ({ platform: process.platform as "win32" | "linux" | "darwin", shell: "bash", isGitRepository: false }), capture: async runId => ({ ...capture,
        close: () => capture.close(runId, signal()), createController: input => createHostedAgentSourceController({ ...input, poller: activePoller, temporaryRoot: join(f.root, "incoming"), assertContext,
          assertCurrent: capture.assertCurrent, readPolicy: () => ({ revision: "source-policy", permissionMode: "bypassPermissions", planMode: false, approvedRoots: [], confirmCredentials: true }) }) }) });
    const context: AdapterContext = { sessionId: "source-task", target, generation: 1, backendInstanceGeneration: 1, operationId: "create-source", signal: signal(),
      modelSelection: { providerId: "provider", modelId: "model" },
      resolveModelWorkingContext: ({ providerId, modelId }) => providerId === "provider" && modelId === "model" ? 49_152 : undefined,
      emit: async event => { events.push(event); }, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1024 * 1024,
      storeArtifact: async () => { throw new Error("This check reads Source bytes only."); } };
    const binding = await adapter.createSession({ target, providerId: "provider", modelId: "model", permissionMode: "bypassPermissions", fastMode: false }, context);
    expect((await adapter.inspectSession(binding, { ...context, binding })).usage?.contextWindow).toBe(49_152);
    const persist = vi.fn(async preparation => { expect(preparation.inputFingerprint).toMatch(/^[a-f0-9]{64}$/u); expect(requests).toBe(0); });
    await adapter.sendWithDurableNativeDispatchFence!({ text: "Read proof.txt", images: [], files: [], mentions: [], disposition: "prompt" }, { ...context, binding, operationId: "source-send" }, persist);
    await vi.waitFor(() => expect(events.some(event => event.type === "done" && event.outcome === "completed")).toBe(true), { timeout: 30_000 });
    expect(requests).toBe(2); expect(persist).toHaveBeenCalledTimes(1); expect(events.filter(event => event.type === "error")).toEqual([]);
    expect(await readFile(join(workspace, "proof.txt"), "utf8")).toBe("ORIGINAL_RECEIVED_SOURCE_BYTES");
    expect(binding.opaqueRef).not.toContain("private-model-key"); expect(binding.opaqueRef).not.toContain(join(f.root, "native"));
    await f.home().leave("leave-native", received.joinId, f.authority); await f.sharing.reconcile();
    expect(f.native.slots.summary().total).toBe(0); expect(new HostedAgentStore(f.database).list()).toEqual([]);
    await expect(adapter.send({ text: "Must stay revoked", images: [], files: [], mentions: [], disposition: "prompt" }, { ...context, binding, operationId: "after-leave" })).rejects.toBeDefined();
    expect(requests).toBe(2);
  } finally { await adapter?.dispose(); await poller?.close(); await f.close(); modelServer.closeAllConnections(); await new Promise<void>(closed => modelServer.close(() => closed())); }
});

it.each(["shutdown", "revoked"] as const)("delivers only authorized provider shutdown across the original Linkspan listener (%s)", async mode => {
  const endpointIdentity = await createIdentity();
  let origin = "";
  const f = await fixture({ origin: () => origin, endpointPublicKey: endpointIdentity.publicKey });
  const server = Fastify({ logger: false });
  const lifecycle = new OrchestratorServiceLifecycle({ providerSharing: { host: f.sharing },
    lanDiscovery: { stop: async () => {} }, close: async () => {} }, () => {});
  lifecycle.registerPublicServer({ close: () => server.close() });
  try {
    await server.register(fastifyConnectPlugin, { routes: router => {
      router.service(contract.ConnectionService, { getServerInfo: () => create(contract.GetServerInfoResponseSchema, { server: { serverId: "issuer-home" } }) });
      router.service(contract.ProviderSharingGuestService, createProviderSharingGuestConnectService(f.sharing));
    } });
    origin = await server.listen({ host: "127.0.0.1", port: 0 });
    lifecycle.registerTransport({ close: attachTestLinkspanTransport(server.server, origin, endpointIdentity) });
    lifecycle.finishStartup();
    const watch = vi.spyOn(f.sharing, "watchShutdown");
    const receipt = vi.spyOn(f.sharing, "acknowledgeShutdown");
    const request = await f.apply(f.issue().link);
    const share = await f.approve(request.request!.requestId);
    await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
    expect(f.home().providerRestarting(share)).toBe(false);
    if (mode === "revoked") {
      f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, { operationId: "remove", shareId: share.shareId,
        memberId: share.memberId, generation: BigInt(share.generation), action: "remove" }));
      await f.home().refresh(f.authority);
      expect(() => f.home().assertReceived(share)).toThrow();
    }
    await lifecycle.requestShutdown("SIGTERM");
    await vi.waitFor(() => expect(f.home().providerRestarting(share)).toBe(mode === "shutdown"));
    expect(receipt.mock.calls.length).toBe(mode === "shutdown" ? 1 : 0);
    expect(f.home().providerRestarting({ ...share, generation: share.generation + 1 })).toBe(false);
  } finally {
    lifecycle.finishStartup();
    await lifecycle.requestShutdown("SIGTERM");
    await f.close();
  }
}, 15_000);

it("rejects a shutdown receipt from another grant and releases an unconfirmed bridge at the deadline", async () => {
  const f = await fixture();
  try {
    const previous = vi.spyOn(f.sharing, "watchShutdown");
    const request = await f.apply(f.issue().link);
    const share = await f.approve(request.request!.requestId);
    await vi.waitFor(() => expect(previous.mock.calls.length).toBe(1));
    const original = previous.mock.results[0]!.value;
    await f.home().close();
    await original.catch(() => {});
    const generation = BigInt(share.generation);
    vi.useFakeTimers();
    const pending = f.sharing.watchShutdown(share.shareId, generation, f.secret(), signal());
    let drained = false;
    const drain = f.sharing.notifyShutdown().then(() => { drained = true; });
    const receipt = (await pending)!;
    const accept = (secret: string | undefined, version: bigint) => f.sharing.acknowledgeShutdown(share.shareId, version, receipt, secret);
    expect(() => accept(f.secret(), generation + 1n)).toThrow();
    expect(() => accept(undefined, generation)).toThrow();
    await vi.advanceTimersByTimeAsync(749);
    expect(drained).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toBe(true);
    await drain;
    expect(() => accept(f.secret(), generation)).toThrow();
  } finally { vi.useRealTimers(); await f.close(); }
});

it("recognizes an authenticated shared provider shutdown only for the confirmed member's remaining grace", async () => {
  let now = 15_000;
  const f = await fixture({ clock: { wall: () => now, mono: () => now } });
  try {
    const watch = vi.spyOn(f.sharing, "watchShutdown");
    const request = await f.apply(f.issue().link);
    const share = await f.approve(request.request!.requestId);
    await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
    expect(f.home().providerRestarting(share)).toBe(false);
    await expect(f.sharing.watchShutdown(share.shareId, BigInt(share.generation + 1), f.secret(), signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(f.sharing.watchShutdown("other-share", BigInt(share.generation), f.secret(), signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    now += 60_000;
    await f.sharing.notifyShutdown();
    await vi.waitFor(() => expect(f.home().providerRestarting(share)).toBe(true));
    expect(f.home().providerRestarting({ ...share, memberId: "replacement" })).toBe(false);
    expect(f.home().providerRestarting({ ...share, generation: share.generation + 1 })).toBe(false);
    await f.home().refresh(f.authority);
    now += 59_999;
    expect(f.home().providerRestarting(share)).toBe(true);
    now++;
    expect(f.home().providerRestarting(share)).toBe(false);
    expect(f.home().received()[0]?.state).toBe("unavailable");
    expect(() => f.home().assertReceived(share)).toThrow();
  } finally { await f.close(); }
});

it.each(["pause", "remove", "cancel"] as const)("discards the original provider shutdown watch on %s", async action => {
  const f = await fixture();
  try {
    const watch = vi.spyOn(f.sharing, "watchShutdown");
    const request = await f.apply(f.issue().link);
    const share = await f.approve(request.request!.requestId);
    await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
    const original = watch.mock.results[0]!.value;
    if (action === "cancel") await f.restart();
    else f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, { operationId: "change-member",
      shareId: share.shareId, memberId: share.memberId, generation: BigInt(share.generation), action }));
    await f.sharing.notifyShutdown();
    if (action !== "cancel") await expect(original).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(f.home().providerRestarting(share)).toBe(false);
  } finally { await f.close(); }
});

it("keeps a received account across actual Mac sleep for only the remaining awake grace and always honors revocation", async () => {
  let wall = 100_000, mono = 1_000, suspended = 0;
  const f = await fixture({ clock: { wall: () => wall, mono: () => mono, suspendedMs: () => suspended } });
  try {
    const request = await f.apply(f.issue().link);
    const share = await f.approve(request.request!.requestId);
    f.afterRead(async () => { throw new ConnectError("Still offline", Code.Unavailable); });
    wall += 720_000; mono += 720_000; suspended += 600_001;
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]?.state).toBe("active");
    expect(() => f.home().assertReceived(share)).not.toThrow();
    mono++;
    expect(f.home().listReceived()[0]?.state).toBe("unavailable");
    expect(() => f.home().assertReceived(share)).toThrow();
    f.afterRead(undefined);
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]?.state).toBe("active");
    wall += 180_000; mono += 180_000; suspended += 180_000;
    f.afterRead(async () => { throw new ConnectError("Revoked during sleep", Code.PermissionDenied); });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]?.state).toBe("removed");
    expect(() => f.home().assertReceived(share)).toThrow();
  } finally { await f.close(); }
});

it("keeps an online-confirmed share usable during transient failures within bounded grace, enforces zero grace on cold start or auth denial, and recovers after mid-flight expiry", async () => {
  let wall = 10_000_000;
  let mono = 100_000;
  const f = await fixture({ clock: { wall: () => wall, mono: () => mono } });
  try {
    const intent = await f.apply(f.issue().link);
    const received = await f.approve(intent.request!.requestId);
    expect(received.state).toBe("active");

    // 1. Slow transient failure at t + 60s must retain "active" within the 120s grace window
    f.afterRead(async () => {
      wall += 60_000;
      mono += 60_000;
      throw new ConnectError("Temporary network blip", Code.Unavailable);
    });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("active");
    expect(() => f.home().assertReceived(received)).not.toThrow();

    // 2. Another transient failure at t + 119_999ms still stays within bounded grace
    f.afterRead(async () => {
      wall += 59_999;
      mono += 59_999;
      throw new TypeError("fetch failed");
    });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("active");

    // 3. Crossing 120s transitions to unavailable even on transient error, and backward wall clock cannot revive it
    f.afterRead(async () => {
      wall += 1;
      mono += 1;
      throw new ConnectError("Still offline", Code.Unavailable);
    });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("unavailable");
    expect(() => f.home().assertReceived(received)).toThrow();
    wall -= 90_000;
    expect(f.home().listReceived()[0]!.state).toBe("unavailable");
    expect(() => f.home().assertReceived(received)).toThrow();

    // 4. Online recovery re-confirms active state, and mid-flight grace expiry still recovers when fresh RPC succeeds
    f.afterRead(undefined);
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("active");

    wall += PROVIDER_SHARE_AUTHORITY_GRACE_MS - 5_000;
    mono += PROVIDER_SHARE_AUTHORITY_GRACE_MS - 5_000;
    f.afterRead(async () => {
      // Advance past previous confirmation window while this fresh RPC is in flight
      wall += 10_000;
      mono += 10_000;
      // Trigger synchronous expiry check mid-flight
      expect(f.home().listReceived()[0]!.state).toBe("unavailable");
    });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("active");

    // 5. Cold start after restart grants ZERO grace before the first online confirmation
    await f.restart();
    expect(f.home().listReceived()[0]!.state).toBe("unavailable");
    f.afterRead(async () => {
      throw new ConnectError("Offline at cold start", Code.Unavailable);
    });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("unavailable");

    // 6. Auth denial grants ZERO grace even right after online confirmation
    f.afterRead(undefined);
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("active");
    f.afterRead(async () => {
      throw new ConnectError("Revoked", Code.PermissionDenied);
    });
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("removed");
  } finally {
    f.afterRead(undefined);
    await f.close();
  }
});

it("reads the revoked member again on explicit refresh even with a pre-removal background response in flight", async () => {
  const f = await fixture({ pluginEngine: true });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const captured = new Promise<void>(resolve => { entered = resolve; });
  try {
    const request = await f.apply(f.issue().link);
    const received = await f.approve(request.request!.requestId);
    expect(received.state).toBe("active");
    expect(received.models.length).toBeGreaterThan(0);
    f.afterRead(async () => { entered(); await gate; });
    const background = f.home().refresh({ ...f.authority, deviceId: "recipient-home", signal: signal() });
    await captured;
    f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, {
      operationId: "revoke-during-refresh", shareId: received.shareId, memberId: received.memberId,
      generation: BigInt(received.generation), action: "remove"
    }));
    const explicit = f.home().refresh(f.authority);
    release();
    await Promise.all([background, explicit]);
    const removed = [{ joinId: received.joinId, state: "removed", models: [], trustedForCredentials: false }];
    expect(f.home().listReceived()).toMatchObject(removed);
    expect(() => f.home().assertReceived(received)).toThrow();
    await f.restart();
    expect(f.home().listReceived()).toMatchObject(removed);
    expect(() => f.home().assertReceived(received)).toThrow();
  } finally { release(); f.afterRead(undefined); await f.close(); }
});

it("persists shared-provider credential trust monotonically across refresh, restart, pause, and revocation", async () => {
  const f = await fixture();
  try {
    const intent = await f.apply(f.issue().link);
    const received = await f.approve(intent.request!.requestId);
    const identity = {
      joinId: received.joinId,
      shareId: received.shareId,
      memberId: received.memberId,
      generation: Number(received.generation),
      hostServerId: received.hostServerId,
      nativeBackendId: received.nativeBackendId,
      providerId: received.providerId
    };
    expect(f.home().isTrustedForCredentials(identity)).toBe(false);

    // 1. Concurrent refresh returning stale snapshot must NOT overwrite trust saved mid-flight
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    let enteredRefresh!: () => void;
    const inRefresh = new Promise<void>(resolve => { enteredRefresh = resolve; });
    f.afterRead(async () => {
      enteredRefresh();
      await refreshGate;
    });
    const pendingRefresh = f.home().refresh(f.authority);
    await inRefresh;
    await f.home().trustForCredentials(identity, signal());
    expect(f.home().isTrustedForCredentials(identity)).toBe(true);
    releaseRefresh();
    await pendingRefresh;
    f.afterRead(undefined);
    expect(f.home().isTrustedForCredentials(identity)).toBe(true);
    expect(f.home().received()[0]!.trustedForCredentials).toBe(true);

    // 2. Restart preserves persisted preference once online confirmed again
    await f.restart();
    expect(f.home().isTrustedForCredentials(identity)).toBe(false); // cold start is unavailable -> fail closed
    await f.home().refresh(f.authority);
    expect(f.home().isTrustedForCredentials(identity)).toBe(true);
    expect(f.home().listReceived()[0]!.trustedForCredentials).toBe(true);

    // 3. Settings toggle off works and immediately disables credential trust
    const untrusted = await f.home().setTrustedForCredentials("op-untrust-1", received.joinId, false, f.authority);
    expect(untrusted.trustedForCredentials).toBe(false);
    expect(f.home().isTrustedForCredentials(identity)).toBe(false);

    // 4. Pausing blocks enabling trust, while leaving clears saved trust permanently
    const trustedAgain = await f.home().setTrustedForCredentials("op-trust-2", received.joinId, true, f.authority);
    expect(trustedAgain.trustedForCredentials).toBe(true);
    const pausedShare = f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, {
      operationId: "pause-member", shareId: received.shareId, memberId: received.memberId, generation: BigInt(received.generation), action: "pause"
    }));
    await f.home().refresh(f.authority);
    expect(f.home().listReceived()[0]!.state).toBe("paused");
    expect(f.home().isTrustedForCredentials(identity)).toBe(false);
    await expect(f.home().trustForCredentials(identity, signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(f.home().setTrustedForCredentials("op-trust-paused", received.joinId, true, f.authority)).rejects.toMatchObject({ code: Code.PermissionDenied });
    // Turning OFF trust while paused is still allowed
    const clearedWhilePaused = await f.home().setTrustedForCredentials("op-untrust-paused", received.joinId, false, f.authority);
    expect(clearedWhilePaused.trustedForCredentials).toBe(false);

    // Resume, trust, then leave -> trust must be cleared
    const pausedMember = pausedShare.members.find(member => member.memberId === received.memberId)!;
    f.sharing.member(create(contract.SetProviderShareMemberRequestSchema, {
      operationId: "resume-member", shareId: received.shareId, memberId: pausedMember.memberId, generation: pausedMember.generation, action: "resume"
    }));
    await f.home().refresh(f.authority);
    await f.home().setTrustedForCredentials("op-trust-before-leave", received.joinId, true, f.authority);
    const left = await f.home().leave("op-leave-trust", received.joinId, f.authority);
    expect(left.state).toBe("removed");
    expect(left.trustedForCredentials).toBe(false);
    expect(f.home().isTrustedForCredentials(identity)).toBe(false);
  } finally {
    f.afterRead(undefined);
    await f.close();
  }
});
