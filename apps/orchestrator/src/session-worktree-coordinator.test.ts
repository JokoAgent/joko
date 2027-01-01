import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { create } from "@bufbuild/protobuf";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type {
  AdapterContext,
  NativeSessionBinding,
  NativeSessionDerivation,
  NativeSessionState,
  PromptInput,
  SessionDescriptor
} from "@joko/core";
import { OperationalStore, operationBodyHash } from "@joko/store";
import { acquireWorktreeSourceUse, EphemeralWorktreeService } from "@joko/worktree";
import type { RemoteGitCheckoutLease, RemoteGitCheckoutPlan } from "@joko/remote-ssh";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { registerConnectServices } from "./connect-services.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { ExtensionCardsManager } from "./extension-cards/manager.js";
import { prepareCardWorkspaceRestore } from "./extension-cards/workspace-restore.js";
import { IdleTaskWorktreeMaintenance } from "./idle-task-worktrees.js";
import { DEFAULT_TELEGRAM_MESSAGING_CONFIGURATION, MessagingManager } from "./messaging-manager.js";
import { remoteBindingFromLease } from "./remote-claude-worktree-owner.js";
import { ReviewCoordinator } from "./review-coordinator.js";
import { DurableReviewEvidenceProvider } from "./review-evidence-provider.js";
import { SessionHost } from "./session-host.js";
import { fromProtoSession, toProtoSession } from "./proto-mapper.js";
import { ScheduleCoordinator } from "./schedule-coordinator.js";
import { defaultScheduleExtensionSnapshot, withScheduleExtensionSnapshot } from "./schedule-extensions.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import {
  readWorktreeMergedRefreshNotice,
  SCHEDULED_WORKTREE_OWNER_SETTING_KEY,
  SessionWorktreeCoordinator
} from "./session-worktree-coordinator.js";
import type { WorkspaceChangeSetService } from "./workspace-change-set.js";
import { WorkspaceService, type RemoteWorkspaceDelegate, type WorkspaceRegistration } from "./workspace-service.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("SessionWorktreeCoordinator lifecycle", () => {
  test("uses the original project's preferred handoff base only for a new non-explicit lease", { timeout: 45_000 }, async () => {
    const f = await createProjectFixture();
    const targetId = "project", target = f.store.getTarget(targetId).descriptor;
    const client = createClient(contract.WorktreeService, f.transport);
    const cwd = f.repositoryRoot, ref = "refs/heads/remembered";
    const original = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["config", "core.autocrlf", "false"]);
    await git(cwd, ["checkout", "-b", "remembered"]);
    await writeFile(join(cwd, "tracked.txt"), "chosen for handoff\n");
    await git(cwd, ["commit", "-am", "remembered branch"]);
    const commit = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["checkout", "main"]);
    const probe = await client.probeTargetWorktree({ targetId }, f.auth);
    const preference = (await client.setTargetWorktreeSourcePreference({ targetId, sourceRef: ref,
      expectedRevision: probe.sourcePreference!.revision }, f.auth)).preference!;
    const choose = (sessionId: string, sourceRef?: string) =>
      f.worktrees.acquire({ sessionId, target, handoffBase: true, refreshRemote: true, ...(sourceRef && { sourceRef }) });
    const first = await choose("remembered-handoff");
    expect(first).toMatchObject({ sourceRef: ref, sourceCommit: commit, sourceRefreshed: false });
    expect(await readFile(join(first.path, "tracked.txt"), "utf8")).toBe("chosen for handoff\n");
    expect(await choose("explicit-handoff", "main")).toMatchObject({ sourceCommit: original, sourceRef: "refs/heads/main" });
    expect((await f.worktrees.acquire({ sessionId: "ordinary", target })).sourceCommit).toBe(original);
    await client.setTargetWorktreeSourcePreference({ targetId, expectedRevision: preference.revision }, f.auth);
    expect(await choose("remembered-handoff")).toMatchObject({ leaseId: first.leaseId, sourceCommit: commit });
    expect((await choose("next-handoff")).sourceCommit).toBe(original);
  });

  async function createProjectFixture(hasSessionTerminals: (id: string) => boolean = () => false,
    auxiliaryText?: import("./worktree-naming.js").WorktreeNamingRoute) {
    const root = await mkdtemp(join(tmpdir(), "joko-cancel-create-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    const artifactRepository = new OperationalArtifactRepository(store);
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: artifactRepository, ingestRoots: [root] });
    const workspaces = new WorkspaceService(), storageRoot = join(root, "isolated");
    const service = new EphemeralWorktreeService({ storageRoot });
    const worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot, service });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees, hasSessionTerminals });
    worktrees.setSessionActivityProbe(id => host.isSessionActive(id));
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose();
      await workspaces.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await artifacts.initialize();
    await worktrees.initialize();
    await host.initialize();
    await host.registerTarget({ id: "project", backendId: adapter.id, displayName: "Project", workspaceRoot: repositoryRoot, managed: false, trusted: true });
    await workspaces.register({ id: "project", root: repositoryRoot, displayName: "Project", trusted: true });
    const application = {
      config: { publicOrigin: "http://127.0.0.1:4318" }, store, sessionHost: host, sessionWorktrees: worktrees, workspaces,
      connections: new ConnectionManager(store), artifacts, artifactRepository, adapters: [adapter], auxiliaryText,
      scheduler: {}, blobTransfers: {}, workspaceChanges: {}, browserActivity: [],
      registerServiceCleanup: (close: () => void) => { cleanups.push(close); return () => undefined; }
    } as unknown as OrchestratorApplication;
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const client = createClient(contract.OperationService, transport);
    const auth = { headers: { authorization: "Bearer owner-token" } }, foreign = { headers: { authorization: "Bearer foreign-token" } };
    const owner = store.createConnection({ id: "owner", name: "Owner", authKeyDigest: digestAuthKey("owner-token") });
    store.createConnection({ id: "foreign", name: "Foreign", authKeyDigest: digestAuthKey("foreign-token") });
    const request = (operationId: string, displayName = "Review") => create(contract.SubmitOperationRequestSchema, {
      operationId, connectionId: owner.id, mutation: {
        preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: "project" }, expectedRevision: { value: store.getTarget("project").revision } }],
        payload: { case: "createSession", value: { backendId: adapter.id, targetId: "project", displayName,
          nativeStart: { kind: { case: "newSession", value: { parentNativeReference: "" } } },
          permissionMode: contract.PermissionMode.ASK, initialPlacement: contract.NativeSessionPlacement.PROJECT,
          useWorktree: true, worktreeSourceRef: "refs/heads/main" } }
      }
    });
    return { client, request, auth, foreign, adapter, service, repositoryRoot, storageRoot, workspaces, host, worktrees, transport, store,
      activity: application.connections.taskActivity, connections: application.connections, artifacts };
  }

  async function reservedProject() {
    const f = await createProjectFixture();
    const target = f.store.getTarget("project").descriptor, id = "pending-checkout";
    const binding = await f.worktrees.acquire({ sessionId: id, target, onDemand: true, sourceRef: "refs/heads/main" });
    const owner = f.store.createSession({ id, backendId: target.backendId, targetId: target.id, title: "Snapshot",
      binding: { opaqueRef: "native/pending", generation: 1 }, worktree: binding,
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    const registered = () => f.workspaces.listRegistrations().find(r => r.id === binding.workspaceId);
    return { ...f, target, id, owner, binding, registered };
  }

  test("keeps an on-demand task unregistered until the original lease is activated, including archive and restore",
    { timeout: 90_000 }, async () => {
    const { store, service, worktrees, id, owner, target, binding, registered } = await reservedProject();
    expect(toProtoSession(owner).worktree?.checkoutPending).toBe(true);
    expect(fromProtoSession(toProtoSession(owner)).worktree?.checkoutPending).toBe(true);
    expect(registered()).toBeUndefined();
    expect(worktrees.activeWorkspacePath(id, binding)).toBeUndefined();
    expect(worktrees.activeSourceLease(id, binding)).toBeUndefined();
    expect(worktrees.hasReservation(id, binding)).toBe(true);
    expect(worktrees.effectiveTarget(owner).workspaceRoot).toBe(binding.path);
    await expect(worktrees.acquire({ sessionId: "other", target: { ...target, trusted: false }, onDemand: true }))
      .rejects.toMatchObject({ code: "REPOSITORY_UNSAFE" });
    await expect(worktrees.derive({ sessionId: "child", sourceSessionId: id })).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    await worktrees.verifyReservation(owner);
    expect((await worktrees.queryReservation(owner, "snapshot_read", { path: "tracked.txt" })).items)
      .toEqual([{ path: "tracked.txt", line: 1, text: "initial" }]);
    await worktrees.archive(id);
    store.updateSession(id, { archived: true }, store.getSession(id).revision);
    expect(await worktrees.previewRemoval(id)).toEqual({ hasWorktree: true, gitOperation: false, dirty: false });
    expect(registered()).toBeUndefined();
    await expect(worktrees.queryReservation(owner, "snapshot_list", {})).rejects.toThrow();
    await worktrees.restore(id);
    store.updateSession(id, { archived: false }, store.getSession(id).revision);
    const restored = store.getSession(id);
    expect(restored.descriptor.worktree).toMatchObject({ leaseId: binding.leaseId, checkoutPending: true });
    expect(registered()).toBeUndefined();
    await expect(worktrees.activateReservation(restored, "retired", { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(store.findWorktreeActivation(id)).toBeUndefined();
    const activated = await worktrees.activateReservation(restored, "owner-turn", {});
    expect(activated.checkoutPending).toBeUndefined();
    expect(toProtoSession(store.getSession(id)).worktree?.checkoutPending).toBeUndefined();
    expect(worktrees.activeWorkspacePath(id, activated)).toBe(binding.path);
    expect(worktrees.activeWorkspacePath(id, binding)).toBeUndefined();
    expect(registered()?.root).toBe(binding.path);
    expect(store.getSession(id).descriptor.worktree).toEqual(activated);
    expect(store.findWorktreeActivation(id)).toBeUndefined();
    expect((await git(binding.path, ["rev-parse", "HEAD"])).trim()).toBe(binding.sourceCommit);
    await expect(worktrees.queryReservation(restored, "snapshot_list", {})).rejects.toThrow();
    await expect(worktrees.release(id, binding)).rejects.toThrow();
    expect(service.snapshot().active).toHaveLength(1);
    await worktrees.release(id, activated);
    expect(registered()).toBeUndefined();
  });

  test.each(["reserved", "activated", "moved"])("recovers an interrupted on-demand task activation with a %s checkout without replay",
    { timeout: 90_000 }, async phase => {
    const { workspaces, storageRoot, worktrees, id, store, binding, service, registered } = await reservedProject();
    const operation = store.claimWorktreeActivation(id, binding, "original-attempt", 1).operation;
    expect(worktrees.hasReservation(id, binding)).toBe(false);
    const { id: leaseId, ...rest } = service.snapshot().active[0]!;
    if (phase !== "reserved") {
      expect(await service.activateReservation({ ...rest, leaseId })).toMatchObject({ ok: true });
      if (phase === "moved") await git(binding.path, ["commit", "--allow-empty", "-m", "unrelated"]);
    }
    worktrees.dispose();
    store.recoverStartup("interrupted-activation");
    expect(store.getOperation(operation.id).status).toBe("started");
    const replacement = new EphemeralWorktreeService({ storageRoot });
    const restart = new SessionWorktreeCoordinator({ store, workspaces, service: replacement, storageRoot });
    cleanups.push(() => restart.dispose());
    const replay = vi.spyOn(replacement, "activateReservation");
    await restart.initialize();
    expect(replay).not.toHaveBeenCalled();
    const session = store.getSession(id);
    expect(session.descriptor.worktree?.leaseId).toBe(leaseId);
    expect(session.descriptor.worktree?.checkoutPending).toBe(phase === "activated" ? undefined : true);
    expect(registered()?.root).toBe(phase === "activated" ? binding.path : undefined);
    expect(store.getOperation(operation.id).status).toBe(phase === "activated" ? "completed" : phase === "reserved" ? "failed" : "started");
    if (phase === "reserved") await restart.verifyReservation(session);
    if (phase === "moved") {
      await expect(restart.activateReservation(session, "replacement", {})).rejects.toThrow();
      expect((await git(binding.path, ["log", "-1", "--format=%s"])).trim()).toBe("unrelated");
    }
  });

  async function hibernationFixture() {
    const terminals = new Set<string>();
    const f = await createProjectFixture(id => terminals.has(id));
    const { host, store, client, request, auth, service, repositoryRoot } = f;
    await git(repositoryRoot, ["config", "core.autocrlf", "false"]);
    const owner = store.getConnection("owner");
    const { sessionId: caller } = (await host.createSession({ operationId: "create-owner", connection: owner, targetId: "project",
      title: "Owner", fastMode: false, permissionMode: "ask", planMode: false })).value;
    const result = await client.submitOperation(request("create-hibernation", "Idle project"), auth);
    expect(result.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const lease = service.snapshot().active[0]!, { sessionId, path } = lease;
    const helper = new SessionHelperToolBridgeProvider({ store, host: () => host });
    const root = { sessionId: caller, targetId: "project", generation: store.getSession(caller).descriptor.binding.generation,
      localProductScope: true as const, assertCurrent: () => store.authorizeConnection(owner.id, owner.authKeyDigest), assertNativeRoot: () => {} };
    const hibernate = (args: Record<string, unknown> = {}, authority: Partial<typeof root> = {}) =>
      helper.callTool("call_tool", { name: "hibernate_task_worktree", args: { session_id: sessionId, ...args } },
        undefined, { ...root, ...authority });
    const schedule = {
      id: "original-schedule", name: "Resume original", backendId: f.adapter.id, targetId: "project", sessionId, sessionMode: "bound" as const,
      kind: "manual" as const, timezone: "UTC", enabled: true, prompt: { text: "Continue on the original checkout", images: [], files: [], mentions: [], disposition: "prompt" as const },
      executionSnapshot: withScheduleExtensionSnapshot({ permissionMode: "ask", planMode: false, useWorktree: false,
        refreshWorktreeRemote: false, extraDirectoryIds: [] }, defaultScheduleExtensionSnapshot()),
      overlapPolicy: "queue" as const, misfirePolicy: "skip" as const
    };
    return { ...f, hibernate, lease, sessionId, path, owner, root, caller, helper, terminals, schedule };
  }

  function monitorIdleCheckouts(f: Awaited<ReturnType<typeof hibernationFixture>>, idleConversation = (_id: string) => false) {
    let now = Date.now();
    const observer = new IdleTaskWorktreeMaintenance({ store: f.store, host: f.host, activity: f.activity,
      worktrees: f.worktrees, idleConversation, now: () => now });
    cleanups.push(() => observer.close());
    const protect = (viewed = false, draft = false, ready = true) => f.activity.open(f.owner, viewed ? [f.sessionId] : [],
      { ready, draftSessionIds: draft ? [f.sessionId] : [] });
    return { observer, protect, afterDays: (days: number) => { now = Date.now() + days * 86_400_000; } };
  }

  test("idle hibernation protects project history, drafts, attached sessions, schedules, policy changes and late views",
    { timeout: 125_000 }, async () => {
    const f = await hibernationFixture();
    const { store, host, worktrees, activity, sessionId, path, lease, service, schedule, terminals } = f;
    const { observer, protect, afterDays } = monitorIdleCheckouts(f);
    const run = () => observer.sweep();
    afterDays(20);
    const detach = protect();
    expect(await run()).toBe(0);
    worktrees.setAutoCleanupPolicy({ enabled: true, idleDays: 7 });
    detach();
    expect(await run()).toBe(0);
    const client = protect();
    await host.resume(sessionId);
    expect(await run()).toBe(0);
    expect(host.isSessionActive(sessionId)).toBe(true);
    await host.closeIfActive(sessionId);
    afterDays(6);
    expect(await run()).toBe(0);
    afterDays(8);
    expect(store.listLiveTaskWorktreePage("", Date.now() + 86_400_000)).toContain(sessionId);
    expect(store.lastTaskRunActivity(sessionId)).toBeUndefined();
    for (const [viewed, draft, ready] of [[true, false, true], [false, true, true], [false, false, false]]) {
      const other = protect(viewed, draft, ready);
      expect(await run()).toBe(0);
      other();
    }
    store.upsertSchedule({ ...schedule, enabled: false });
    expect(await run()).toBe(0);
    store.deleteSchedule(schedule.id);
    terminals.add(sessionId);
    expect(await run()).toBe(0);
    terminals.clear();
    const pending = join(path, "owner.txt");
    await writeFile(pending, "This checkout is being edited.");
    expect(await run()).toBe(0);
    expect(await readFile(pending, "utf8")).toBe("This checkout is being edited.");
    await rm(pending);
    const close = host.closeIfActive.bind(host);
    const retire = vi.spyOn(host, "closeIfActive").mockImplementationOnce(async id => {
      await close(id);
      worktrees.setAutoCleanupPolicy({ enabled: false });
    });
    expect(await run()).toBe(0);
    expect(retire).toHaveBeenCalledOnce();
    expect(await git(path, ["rev-parse", "HEAD"])).toBe(lease.source.commit + "\n");
    worktrees.setAutoCleanupPolicy({ enabled: true });
    let leave: (() => void) | undefined;
    retire.mockImplementationOnce(async id => { await close(id); leave = protect(true); });
    expect(await run()).toBe(0);
    expect(activity.archiveProtection().viewed.has(sessionId)).toBe(true);
    leave?.();
    const before = store.getSession(sessionId);
    const states: string[] = [];
    const stop = store.subscribe(event => {
      if (event.sessionId === sessionId && event.payload.type === "session_changed") {
        states.push(store.getSession(sessionId).descriptor.worktree!.state);
      }
    });
    const sweep = run();
    expect(run()).toBe(sweep);
    expect(await sweep).toBe(1);
    expect(service.snapshot().active).toEqual([]);
    expect(worktrees.isHibernated(sessionId, store.getSession(sessionId).descriptor.worktree)).toBe(true);
    expect(states).toEqual(["preserved"]);
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await run()).toBe(0);
    await host.wakeHibernatedWorktree(store.getSession(sessionId).descriptor, () => store.authorizeConnection(f.owner.id, f.owner.authKeyDigest));
    expect(states).toEqual(["preserved", "active"]);
    expect(store.getSession(sessionId)).toMatchObject({ revision: before.revision, descriptor: {
      archived: false, updatedAt: before.descriptor.updatedAt, worktree: { state: "active", leaseId: lease.id, branch: lease.branch }
    } });
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("initial\n");
    stop(); client();
    await observer.close();
    expect(await run()).toBe(0);
  });

  test("a declared card button wakes only its original hibernated checkout and preserves private changes",
    { timeout: 125_000 }, async () => {
    const { host, store, worktrees, hibernate, sessionId, path, lease, repositoryRoot, owner, root } = await hibernationFixture();
    const vault = await CredentialVault.open(join(dirname(repositoryRoot), "card-vault.key"));
    const dispatch = vi.fn(async () => {});
    const cards = new ExtensionCardsManager({ store, vault, dispatch, redact: text => text,
      authority: () => ({ key: "original", name: "Project preview", runtime: { html: "ui/index.html", tools: [], card: {} } }),
      prepareWorkspaceRestore: task => prepareCardWorkspaceRestore(task, store, worktrees, host, "en") });
    cleanups.push(() => cards.dispose());
    const cardId = cards.registerCall("preview", "original", sessionId, null);
    const html = '<button data-joko-action="open" data-joko-restore-workspace="another">Open</button>';
    expect(await cards.cards.handleCardUpdate("preview", "original", { type: "card-update", version: 1, callId: cardId, html },
      root.assertCurrent)).toEqual({ accepted: true });
    await writeFile(join(path, "private.txt"), "unsent changes");
    expect((await hibernate()).structuredContent).toMatchObject({ ok: true });
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    const click = await cards.dispatchAction({ sessionId, cardId, actionId: "open", prompt: "", formValues: {}, change: false },
      root.assertCurrent, owner.id);
    expect(click).toMatchObject({ accepted: true, clickId: expect.any(String) });
    expect(cards.pending.view(cardId)).toMatchObject({ clickId: click.clickId, label: "Restoring workspace…" });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce(), { timeout: 90_000 });
    expect(store.getSession(sessionId).descriptor.worktree).toMatchObject({ state: "active", leaseId: lease.id, branch: lease.branch, path });
    expect(await readFile(join(path, "private.txt"), "utf8")).toBe("unsent changes");
    expect(prepareCardWorkspaceRestore(store.getSession(sessionId).descriptor, store, worktrees, host, "en")).toBeUndefined();
  });

  test("idle hibernation requires the original completed IM binding and wakes before an inbound Telegram turn",
    { timeout: 125_000 }, async () => {
    const f = await hibernationFixture();
    const { host, store, worktrees, helper, root, sessionId, path, lease, adapter } = f;
    const vault = await CredentialVault.open(join(dirname(f.repositoryRoot), "vault.key"));
    const credentials = new CredentialManager({ vault, storagePath: join(dirname(f.repositoryRoot), "credentials.json") });
    await credentials.initialize();
    let deliver = false, delivered = false;
    const messaging = new MessagingManager({ store, credentials, contextVault: vault, sessionHost: host, artifacts: f.artifacts,
      pollTimeoutSeconds: 0, retryDelayMs: 5,
      telegramFetch: async (url, init) => {
        const method = String(url).split("/").at(-1);
        const ok = (result: unknown) => Response.json({ ok: true, result });
        if (method === "getMe") return ok({ id: 9001, username: "test_bot", first_name: "Test", is_bot: true });
        if (method === "getUpdates") {
          await new Promise(resolve => setTimeout(resolve, 20));
          init?.signal?.throwIfAborted();
          if (!deliver || delivered) return ok([]);
          delivered = true;
          return ok([{ update_id: 17, message: { date: Math.floor(Date.now() / 1000), message_id: 15,
            from: { id: 42, is_bot: false, first_name: "Owner" }, chat: { id: 42, type: "private" }, text: "Resume original work" } }]);
        }
        if (method === "sendMessage") return ok({ message_id: 123, chat: { id: 42 } });
        return ok(true);
      }
    });
    await messaging.initialize();
    cleanups.push(() => messaging.close());
    messaging.putRoute({ targetId: "project", fastMode: false, permissionMode: "ask", planMode: false });
    const connection = messaging.createTelegramConnection({ ownerProviderUserId: "42",
      configuration: { ...DEFAULT_TELEGRAM_MESSAGING_CONFIGURATION, emojiReactions: "off" } });
    const ticket = messaging.beginCredentialUpload({ clientConnectionId: "desktop-one", messagingConnectionId: connection.id,
      expectedRevision: connection.revision, expectedGeneration: connection.generation });
    credentials.upload(ticket.credentialUploadTicketId, "123456:" + "x".repeat(32), "desktop-one");
    const channel = await messaging.commitCredential({ credentialUploadTicketId: ticket.credentialUploadTicketId,
      clientConnectionId: "desktop-one", enable: true });
    const conversation = store.ensureMessagingConversation({ connectionId: channel.id, expectedChannelGeneration: channel.generation,
      providerConversationId: "42", conversationKind: "direct" });
    const attach = (id: string) => {
      const current = store.getMessagingConversation(conversation.id);
      store.rebindMessagingConversationLocalSession({ conversationId: current.id, expectedRevision: current.revision,
        expectedChannelGeneration: channel.generation, expectedSessionId: current.sessionId, sessionId: id,
        expectedSessionGeneration: store.getSession(id).descriptor.binding.generation, routeScopeKey: store.resolveMessagingRoute(channel.id).scopeKey });
    };
    attach(sessionId);
    await eventually(() => messaging.isIdleWorktreeBinding(sessionId));
    let unavailable = false;
    const { observer, protect, afterDays } = monitorIdleCheckouts(f, id => !unavailable && messaging.isIdleWorktreeBinding(id));
    const detach = protect();
    worktrees.setAutoCleanupPolicy({ enabled: true, idleDays: 7 });
    afterDays(8);
    await host.resume(sessionId);
    expect(await observer.sweep()).toBe(0);
    const complete = async () => {
      const result = await helper.callTool("call_tool", { name: "complete_sessions", args: { session_ids: [sessionId] } }, undefined, root);
      expect(result.structuredContent).toMatchObject({ ok: true, data: { changed: [{ session_id: sessionId, mode: "handled" }] } });
      expect(store.findInboxHandling(sessionId)?.messagingBinding).toBeTruthy();
    };
    await complete();
    attach(f.caller);
    attach(sessionId);
    expect(store.findInboxHandling(sessionId)).toBeUndefined();
    expect(await observer.sweep()).toBe(0);
    await complete();
    unavailable = true;
    expect(await observer.sweep()).toBe(0);
    unavailable = false;
    expect(host.isSessionActive(sessionId)).toBe(true);
    expect(await observer.sweep()).toBe(1);
    expect(host.isSessionActive(sessionId)).toBe(false);
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(store.getMessagingConversation(conversation.id)).toMatchObject({ sessionId, status: "active" });
    const wake = host.prepareMessagingWorktree.bind(host);
    const pending: boolean[] = [];
    vi.spyOn(host, "prepareMessagingWorktree").mockImplementation(async (...args) => {
      pending.push(store.hasUnsettledMessagingActivity(conversation.id) && !messaging.isIdleWorktreeBinding(sessionId));
      await wake(...args);
    });
    deliver = true;
    await eventually(() => adapter.observedTrackedContents.length > 0, 40_000);
    expect(pending).toEqual([true]);
    expect(adapter.sendRoots).toEqual([resolve(path)]);
    expect(adapter.observedTrackedContents).toEqual(["initial\n"]);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false,
      worktree: { leaseId: lease.id, state: "active", branch: lease.branch } });
    expect(store.listQueueItems({ sessionId })).toHaveLength(1);
    expect(store.findInboxHandling(sessionId)).toBeUndefined();
    expect(store.getMessagingConversation(conversation.id)).toMatchObject({ sessionId, status: "active" });
    detach();
  });

  test("completes the Inbox without hibernating an edited checkout and wakes the original reminder on input", { timeout: 60_000 }, async () => {
  const { sessionId, root, helper, store, service, path, lease, schedule, host } = await hibernationFixture();
  const file = join(path, "untracked-note.txt");
  await writeFile(file, "an owner's unfinished edit");
  const complete = () => helper.callTool("call_tool", { name: "complete_sessions", args: { session_ids: [sessionId] } }, undefined, root);
  const closed = vi.spyOn(host, "closeIfActive");
  const result = await complete();
  const mark = store.findInboxHandling(sessionId)!;
  expect(mark.silentLeaseId).toBe(lease.id);
  expect(result.structuredContent).toEqual({ ok: true, data: { count: 1, changed: [{
    session_id: sessionId, title: "Idle project", working_dir: path, mode: "handled", inbox_handled_at: new Date(mark.handledAt).toISOString()
  }] } });
  expect(store.getSession(sessionId).descriptor.archived).toBe(false);
  expect(service.snapshot().active).toContainEqual(lease);
  expect(await readFile(file, "utf8")).toBe("an owner's unfinished edit");
  store.upsertSchedule(schedule);
  expect((await complete()).structuredContent).toMatchObject({ ok: true, data: { changed: [{ mode: "handled" }] } });
  expect(store.findInboxHandling(sessionId)?.silentLeaseId).toBeUndefined();
  expect(store.getSchedule(schedule.id).enabled).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  store.wakeSessionAfterAcceptedInput(sessionId, Date.now());
  expect(store.findInboxHandling(sessionId)).toBeUndefined();
});

test.each(["Connect message", "task helper", "bound schedule"])("wakes a hibernated task for the original %s without changing its branch or task",
    { timeout: 110_000 }, async route => {
    const { hibernate, lease, sessionId, path, store, workspaces, helper, root, host, adapter, client, auth, owner, schedule } = await hibernationFixture();
    const initial = store.getSession(sessionId).descriptor, binding = initial.worktree!;
    if (route === "bound schedule") store.upsertSchedule(schedule);
    await writeFile(join(path, "tracked.txt"), "staged\n");
    await git(path, ["add", "tracked.txt"]);
    await writeFile(join(path, "tracked.txt"), "working\n");
    await writeFile(join(path, "untouched.txt"), "untracked\n");
    const closed = vi.spyOn(adapter, "closeSession");
    await host.resume(sessionId);
    expect((await hibernate({ require_clean: true })).structuredContent).toMatchObject({ ok: false, errorCode: "WORKTREE_DIRTY" });
    expect(closed).not.toHaveBeenCalled();
    const response = await hibernate();
    expect(response.structuredContent).toMatchObject({ ok: true, data: {
      session_id: sessionId, worktree_path: path, base_repo: lease.repositoryRoot, branch: lease.branch, source_branch: lease.source.ref,
      snapshot_head: lease.source.commit, dirty_archived: true, already_hibernated: false, restorable: true
    } });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(host.isSessionActive(sessionId)).toBe(false);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, binding: initial.binding,
      worktree: { state: "preserved", leaseId: lease.id } });
    expect(workspaces.listRegistrations().some(workspace => workspace.id === binding.workspaceId)).toBe(false);
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await hibernate()).structuredContent).toMatchObject({ ok: true, data: { already_hibernated: true, dirty_archived: true } });
    expect((await hibernate({ require_clean: true })).structuredContent).toMatchObject({ ok: false, errorCode: "WORKTREE_DIRTY" });
    expect(store.listQueueItems({ sessionId })).toHaveLength(0);
    expect(adapter.sendRoots).toHaveLength(0);
    let verifySettledReceipt: (() => Promise<void>) | undefined;
    if (route === "Connect message") {
      const request = create(contract.SubmitOperationRequestSchema, {
        operationId: "wake-original-checkout", connectionId: owner.id,
        mutation: { preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: BigInt(initial.binding.generation) }],
          payload: { case: "sendInput", value: { sessionId, deliveryMode: contract.QueueDeliveryMode.PROMPT,
            input: { parts: [{ content: { case: "text", value: "continue here" } }] } } } }
      });
      const first = await client.submitOperation(request, auth);
      expect(first.operation?.state).toBe(contract.OperationState.SUCCEEDED);
      const accepted = first.operation?.result?.payload;
      if (accepted?.case !== "queueItem") throw new Error("Missing the original queue receipt.");
      const { queueItemId, runId, sourceId, acceptedAt, input } = accepted.value;
      expect(accepted.value).toMatchObject({ sessionId, sourceId: request.operationId, queueItemId: expect.any(String),
        runId: expect.any(String), input: { parts: [{ content: { case: "text", value: "continue here" } }] } });
      const stored = store.getOperation(request.operationId);
      const replay = (await client.submitOperation(request, auth)).operation;
      expect(replay).toMatchObject({ operationId: request.operationId, state: contract.OperationState.SUCCEEDED,
        result: { payload: { case: "queueItem", value: { sessionId, queueItemId, runId, sourceId, acceptedAt, input } } } });
      expect(store.getOperation(request.operationId)).toEqual(stored);
      verifySettledReceipt = async () => {
        // Queue results project current dispatch state. Compare the entire
        // read and replay at the same revision and the immutable receipt throughout.
        const current = (await client.getOperation({ operationId: request.operationId }, auth)).operation;
        expect(current?.result?.payload).toMatchObject({ case: "queueItem", value: { sessionId, queueItemId, runId,
          sourceId, acceptedAt, input, state: contract.QueueItemState.COMPLETED } });
        expect((await client.submitOperation(request, auth)).operation).toEqual(current);
        expect(store.getOperation(request.operationId)).toEqual(stored);
      };
    } else if (route === "task helper") {
      expect((await helper.callTool("call_tool", { name: "send_to_session", args: { target_session_id: sessionId, message: "resume" } },
        undefined, root)).structuredContent).toMatchObject({ ok: true, data: { target_session_id: sessionId, worktree_path: path } });
    } else {
      const scheduler = new ScheduleCoordinator(store, host);
      cleanups.push(() => scheduler.stop());
      const result = await scheduler.runNowWithResult(schedule.id, "wake-scheduled-task");
      expect(result, JSON.stringify(store.findScheduleRunByRunId(result.runId)?.detail)).toMatchObject({ status: "queued", sessionId });
    }
    await eventually(() => adapter.observedTrackedContents.length > 0);
    await host.currentQueueDrain(sessionId);
    await eventually(() => store.listQueueItems({ sessionId })[0]?.state === "completed");
    await verifySettledReceipt?.();
    const queued = store.listQueueItems({ sessionId });
    expect(queued).toHaveLength(1);
    const delivered = queued[0]!;
    expect(delivered.state).toBe("completed");
    const attempts = store.listAttempts(delivered.runId);
    const liveGeneration = store.getSession(sessionId).descriptor.binding.generation;
    expect(liveGeneration).toBeGreaterThan(initial.binding.generation);
    expect(attempts.at(-1)?.descriptor).toMatchObject({ id: delivered.attemptId, generation: liveGeneration });
    expect(attempts.every(attempt => attempt.descriptor.endedAt !== undefined)).toBe(true);
    expect(adapter.sendRoots).toEqual([resolve(path)]);
    expect(adapter.observedTrackedContents).toEqual(["working\n"]);
    expect(await git(path, ["show", ":tracked.txt"])).toBe("staged\n");
    expect(await readFile(join(path, "untouched.txt"), "utf8")).toBe("untracked\n");
    expect(workspaces.listRegistrations()).toContainEqual(expect.objectContaining({ id: binding.workspaceId, root: resolve(path) }));
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: { state: "active", leaseId: lease.id, branch: lease.branch } });
    expect(readWorktreeMergedRefreshNotice(store, sessionId)).toBeUndefined();
  });

  test("hibernation protects caller authority, terminals, standalone schedule aliases and writes during runtime retirement",
    { timeout: 95_000 }, async () => {
    const { hibernate, sessionId, path, store, host, root, caller, terminals, schedule, adapter, service, workspaces, lease } = await hibernationFixture();
    const invoke = async (...parameters: Parameters<typeof hibernate>) => (await hibernate(...parameters)).structuredContent;
    expect(await invoke({ session_id: caller })).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(await invoke({ session_id: "peer::" + sessionId })).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(await invoke({ require_clean: "false" })).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(await invoke({}, { assertNativeRoot: undefined })).toMatchObject({ errorCode: "ROOT_REQUIRED" });
    expect(await invoke({}, { localProductScope: undefined })).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    expect(await invoke({}, { generation: root.generation + 1 })).toMatchObject({ errorCode: "STALE_SCOPE" });
    terminals.add(sessionId);
    expect(await invoke()).toMatchObject({ errorCode: "TASK_BUSY" });
    terminals.clear();
    const alias = join(dirname(lease.repositoryRoot), "checkout-alias");
    await symlink(path, alias, process.platform === "win32" ? "junction" : "dir");
    store.upsertTarget({ ...store.getTarget("project").descriptor, id: "borrowed", workspaceRoot: alias });
    store.upsertSchedule({ ...schedule, targetId: "borrowed", sessionMode: "fresh", sessionId: undefined, enabled: false });
    expect(await invoke()).toMatchObject({ errorCode: "WORKTREE_BUSY" });
    store.deleteSchedule(schedule.id);
    await workspaces.register({ id: "borrowed", root: path, trusted: true, displayName: "Other owner" });
    expect(await invoke()).toMatchObject({ errorCode: "WORKTREE_BUSY" });
    workspaces.unregister("borrowed");
    await host.resume(sessionId);
    const close = adapter.closeSession.bind(adapter);
    vi.spyOn(adapter, "closeSession").mockImplementationOnce(async (binding, context) => {
      await close(binding, context);
      await writeFile(join(path, "after.txt"), "late write\n");
    });
    expect(await invoke({ require_clean: true })).toMatchObject({ ok: false });
    expect(await readFile(join(path, "after.txt"), "utf8")).toBe("late write\n");
    expect(service.snapshot().active).toEqual([lease]);
    expect(store.getSession(sessionId).descriptor.worktree?.state).toBe("active");
    expect(workspaces.listRegistrations()).toContainEqual(expect.objectContaining({ root: resolve(path) }));
    expect(service.listRecycleStatus()).toHaveLength(0);
  });

  test("names an isolated Connect task from a transient suggestion and keeps its exact lease on replay",
    { timeout: 60_000 }, async () => {
    const plan = { models: [{ backendId: "local", providerId: "text", modelId: "fast" }], revision: 1n, runtimeRevision: "epoch" };
    const run = vi.fn<import("./worktree-naming.js").WorktreeNamingRoute["run"]>(async (_plan, options) => ({
      status: "ok", text: options.validate("Repair Sync")!
    }));
    const { client, request, auth, foreign, connections, service, transport, store } = await createProjectFixture(undefined, {
      capture: () => plan, isCurrent: current => current === plan, run
    });
    const target = store.getTarget("project");
    const projects = createClient(contract.WorktreeService, transport);
    const input = { targetId: "project", expectedTargetRevision: { value: target.revision }, taskText: "Correct backoff under contention" };
    await expect(projects.suggestWorktreeName(input)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(projects.suggestWorktreeName({ ...input, taskText: "x".repeat(2001) }, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(projects.suggestWorktreeName({ ...input, expectedTargetRevision: { value: target.revision + 1n } }, auth))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(run).not.toHaveBeenCalled();
    const suggestion = await projects.suggestWorktreeName(input, auth);
    expect(suggestion).toMatchObject({ targetId: "project", targetRevision: { value: target.revision }, name: "repair-sync" });
    expect(run.mock.calls[0]![1].user).toContain(input.taskText);
    expect(service.snapshot().active).toHaveLength(0);
    const named = (operation: string, label: string, isolated = true) => {
      const original = request(operation);
      const payload = original.mutation!.payload;
      if (payload.case !== "createSession") throw new Error("expected Session input");
      payload.value.worktreeName = label;
      payload.value.useWorktree = isolated;
      if (!isolated) delete payload.value.worktreeSourceRef;
      return original;
    };
    await expect(client.submitOperation(named("bad-label", "--branch"), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(client.submitOperation(named("no-isolation", "fix", false), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const original = named("create-named", suggestion.name!);
    const result = await client.submitOperation(original, auth);
    expect(result.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const [lease] = service.snapshot().active;
    expect(lease!.branch).toMatch(/^joko\/ephemeral\/repair-sync-[a-f0-9]{12}-[a-f0-9]{8}$/u);
    expect(result.operation?.result?.payload).toMatchObject({ case: "session", value: { worktree: { branch: lease!.branch } } });
    expect((await client.submitOperation(original, auth)).operation?.result).toEqual(result.operation?.result);
    expect(service.snapshot().active).toEqual([lease]);
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.stringify(store.getOperation(original.operationId), (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain(input.taskText);
    run.mockImplementationOnce(async (_plan, options) => {
      connections.revoke("foreign");
      expect(options.signal?.aborted).toBe(true);
      return { status: "ok", text: "retired" };
    });
    await expect(projects.suggestWorktreeName(input, foreign)).rejects.toMatchObject({ code: Code.Unauthenticated });
    run.mockImplementationOnce(async (_plan, options) => {
      store.upsertTarget({ ...target.descriptor, trusted: false });
      expect(options.stillCurrent?.()).toBe(false);
      return { status: "ok", text: "late" };
    });
    await expect(projects.suggestWorktreeName(input, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(projects.suggestWorktreeName({ ...input, expectedTargetRevision: { value: store.getTarget("project").revision } }, auth))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(run).toHaveBeenCalledTimes(3);
  });

  test("binds a trusted sparse profile to the exact Connect task through archive and restore", { timeout: 65_000 }, async () => {
    const { client, request, auth, service, repositoryRoot, host, worktrees, transport, store } = await createProjectFixture();
    const projects = createClient(contract.WorktreeService, transport);
    const sessions = createClient(contract.SessionService, transport);
    const target = store.getTarget("project").descriptor;
    await mkdir(join(repositoryRoot, ".joko"));
    for (const dir of ["src", "private"]) {
      await mkdir(join(repositoryRoot, dir));
      await writeFile(join(repositoryRoot, dir, "file.txt"), dir);
    }
    const configure = (dir: string) => writeFile(join(repositoryRoot, ".joko", "worktree-profiles.json"),
      JSON.stringify({ default_profile: "code", profiles: { code: { label: "Code", sparse_paths: [dir] } } }));
    await configure("src");
    await git(repositoryRoot, ["add", "."]); await git(repositoryRoot, ["commit", "-m", "scopes"]);
    const probe = () => projects.probeTargetWorktree({ targetId: "project", includeSparseProfiles: true }, auth);
    const readProfiles = service.listSparseProfiles.bind(service);
    const list = vi.spyOn(service, "listSparseProfiles");
    expect((await projects.probeTargetWorktree({ targetId: "project" }, auth)).sparseProfiles).toBeUndefined();
    store.upsertTarget({ ...target, trusted: false });
    expect((await probe()).sparseProfiles).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    store.upsertTarget(target);
    list.mockImplementationOnce((root, options) => {
      store.upsertTarget({ ...target, trusted: false });
      return readProfiles(root, options);
    });
    await expect(probe()).rejects.toMatchObject({ code: Code.Aborted });
    store.upsertTarget(target);
    const profiles = (await probe()).sparseProfiles!;
    expect(profiles).toMatchObject({ defaultProfile: "code", unavailable: false, profiles: [
      { selection: { id: "code", revision: expect.any(String) }, pathCount: 1, label: "Code" }
    ] });
    expect(JSON.stringify(profiles)).not.toContain("src");
    const selection = profiles.profiles[0]!.selection!;
    const scoped = (id: string, useWorktree = true, revision = selection.revision) => {
      const original = request(id);
      const payload = original.mutation!.payload;
      if (payload.case !== "createSession") throw new Error("expected Session input");
      payload.value.worktreeSparseProfile = create(contract.WorktreeSparseProfileSelectionSchema, { id: selection.id, revision });
      payload.value.useWorktree = useWorktree;
      if (!useWorktree) delete payload.value.worktreeSourceRef;
      return original;
    };
    await expect(client.submitOperation(scoped("bad-profile", true, "unknown"), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(client.submitOperation(scoped("no-isolation", false), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(service.snapshot().active).toHaveLength(0);
    const original = scoped("create-sparse");
    const result = await client.submitOperation(original, auth);
    expect(result.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(result.operation?.result?.payload).toMatchObject({ case: "session", value: { worktree: { sparseProfile: selection } } });
    expect((await client.submitOperation(original, auth)).operation?.result).toEqual(result.operation?.result);
    const active = service.snapshot().active;
    expect(active).toHaveLength(1);
    const { sessionId, path } = active[0]!;
    expect((await sessions.getSession({ sessionId }, auth)).session?.worktree?.sparseProfile).toEqual(selection);
    expect(await readFile(join(path, "src", "file.txt"), "utf8")).toBe("src");
    await expect(lstat(join(path, "private"))).rejects.toMatchObject({ code: "ENOENT" });
    await host.close(sessionId);
    await worktrees.archive(sessionId);
    store.updateSession(sessionId, { archived: true });
    const retained = store.findSessionWorktree(sessionId)!;
    expect(retained).toMatchObject({ sparseProfile: { id: "code", revision: selection.revision }, state: "preserved" });
    await configure("private");
    await expect(worktrees.restore(sessionId)).rejects.toMatchObject({ code: "SESSION_CONFLICT",
      publicError: { code: "WORKTREE_STATE_CHANGED" } });
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await configure("src");
    await worktrees.restore(sessionId);
    expect(store.findSessionWorktree(sessionId)).toMatchObject({ leaseId: retained.leaseId, state: "active", sparseProfile: retained.sparseProfile });
    await expect(lstat(join(path, "private"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rechecks archive restore references across aliases and returns the original failure through Connect", { timeout: 60_000 }, async () => {
    const { client, request, auth, service, repositoryRoot, host, worktrees, workspaces, store } = await createProjectFixture();
    expect((await client.submitOperation(request("create-restore-check"), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const { sessionId, path, id } = service.snapshot().active[0]!;
    await host.close(sessionId);
    await writeFile(join(path, "tracked.txt"), "Staged archive\n");
    await git(path, ["add", "tracked.txt"]);
    await worktrees.archive(sessionId);
    store.updateSession(sessionId, { archived: true });
    const restore = (operationId: string) => client.submitOperation({ operationId, connectionId: "owner", mutation: {
      payload: { case: "archiveSession", value: { sessionId, archived: false } }
    } }, auth);
    const alias = join(dirname(repositoryRoot), "checkout-alias");
    await symlink(dirname(path), alias, process.platform === "win32" ? "junction" : "dir");
    const backendId = store.getTarget("project").descriptor.backendId;
    const changeRoot = (workspaceRoot: string) => store.upsertTarget({ id: "other-project", backendId,
      displayName: "Other project", workspaceRoot, managed: false, trusted: true });
    changeRoot(join(alias, basename(path), "nested"));
    store.createSession({ id: "other-task", backendId, targetId: "other-project", title: "Other",
      binding: { opaqueRef: "native/other", generation: 0 }, pinned: false, archived: false,
      permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    const first = (await restore("restore-in-use")).operation!;
    expect(first).toMatchObject({ state: contract.OperationState.FAILED, error: {
      code: "WORKTREE_IN_USE", message: expect.stringContaining("Another task")
    } });
    expect(first.error?.message).not.toContain(path);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved", leaseId: id } });
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(workspaces.listRegistrations().some(item => item.root === path)).toBe(false);
    changeRoot(join(repositoryRoot, "tracked.txt", "unknown"));
    const unknown = (await restore("restore-unverified")).operation!;
    expect(unknown).toMatchObject({ state: contract.OperationState.FAILED, error: { code: "WORKTREE_REFERENCES_UNVERIFIED" } });
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    changeRoot(repositoryRoot);
    expect((await restore("restore-in-use")).operation).toEqual(first);
    expect(contract.localizeWorktreeRestoreMessage(first.error!.message, "zh-CN")).toContain("其他任务");
    expect(contract.localizeWorktreeRestoreMessage(unknown.error!.message, "zh-CN")).toContain("无法确认");
    vi.spyOn(service, "acquire").mockResolvedValueOnce({ ok: false, error: {
      code: "GIT_FAILED", message: "private diagnostic from the checkout" } });
    const gitError = (await restore("restore-git-error")).operation!;
    expect(gitError).toMatchObject({ state: contract.OperationState.FAILED, error: { code: "WORKTREE_RESTORE_GIT_FAILED",
      message: contract.worktreeRestoreMessage("WORKTREE_RESTORE_GIT_FAILED") } });
    expect(contract.localizeWorktreeRestoreMessage(gitError.error!.message, "zh-CN")).toContain("磁盘空间");
    expect(contract.localizeWorktreeRestoreMessage("unrelated", "zh-CN")).toBe("unrelated");
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await restore("restore-clear")).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: { state: "active", leaseId: id } });
    expect((await readFile(join(path, "tracked.txt"), "utf8")).trim()).toBe("Staged archive");
    expect((await git(path, ["diff", "--cached", "--name-only"])).trim()).toBe("tracked.txt");
  });

  test("cancels only the original pending project creation before dispatch, after checkout or during native startup", { timeout: 60_000 }, async () => {
    const { adapter, service, request, client, auth, foreign, repositoryRoot, workspaces } = await createProjectFixture();
    const createNative = adapter.createSession.bind(adapter), start = vi.spyOn(adapter, "createSession");
    const close = vi.spyOn(adapter, "closeSession"), acquire = service.acquire.bind(service);
    const checkout = vi.spyOn(service, "acquire");
    const early = request("cancel-before-arrival");
    expect((await client.cancelSessionCreation({ original: early }, auth)).operation?.state).toBe(contract.OperationState.CANCELLED);
    expect((await client.submitOperation(early, auth)).operation?.state).toBe(contract.OperationState.CANCELLED);
    expect(checkout).not.toHaveBeenCalled();
    const initial = await git(repositoryRoot, ["worktree", "list", "--porcelain"]);
    for (const stage of ["checkout", "native"]) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let held = false;
      if (stage === "checkout") checkout.mockImplementationOnce(async (...args) => {
        const acquired = await acquire(...args);
        held = true;
        await gate;
        return acquired;
      });
      else start.mockImplementationOnce(async (...args) => {
        const native = await createNative(...args);
        held = true;
        await gate;
        return native;
      });
      const original = request(`cancel-during-${stage}`);
      const pending = client.submitOperation(original, auth);
      void pending.catch(() => undefined);
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 15_000 });
        const signal = checkout.mock.calls.at(-1)?.[1]?.signal;
        await expect(client.cancelSessionCreation({ original }, foreign)).rejects.toThrow();
        await expect(client.cancelSessionCreation({ original: request(original.operationId, "Changed") }, auth)).rejects.toThrow();
        expect(signal?.aborted).toBe(false);
        expect((await client.cancelSessionCreation({ original }, auth)).operation?.state).toBe(contract.OperationState.RUNNING);
        expect(signal?.aborted).toBe(true);
      } finally { release(); }
      expect((await pending).operation?.state).toBe(contract.OperationState.CANCELLED);
      expect((await client.getOperation({ operationId: original.operationId }, auth)).operation).toMatchObject({
        state: contract.OperationState.CANCELLED, mutation: original.mutation
      });
      expect((await client.cancelSessionCreation({ original }, auth)).operation?.state).toBe(contract.OperationState.CANCELLED);
      expect(await git(repositoryRoot, ["worktree", "list", "--porcelain"])).toBe(initial);
      expect(workspaces.listRegistrations().map(item => item.id)).toEqual(["project"]);
      if (stage === "checkout") expect(start).not.toHaveBeenCalled();
    }
    expect(close).toHaveBeenCalledOnce();
    const adopted = request("cancel-after-adoption");
    const completed = await client.submitOperation(adopted, auth);
    expect(completed.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const kept = await client.cancelSessionCreation({ original: adopted }, auth);
    expect(kept.operation?.result).toEqual(completed.operation?.result);
    expect(await git(repositoryRoot, ["worktree", "list", "--porcelain"])).not.toBe(initial);
    expect(close).toHaveBeenCalledOnce();
  });

  test("reviews a source task's actual checkout and retains its original worktree ownership", { timeout: 40_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-review-worktree-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
    const workspaces = new WorkspaceService();
    const worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot: join(root, "isolated") });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose();
      await workspaces.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await artifacts.initialize();
    await worktrees.initialize();
    await host.initialize();
    await host.registerTarget({ id: "target", backendId: adapter.id, displayName: "Project", workspaceRoot: repositoryRoot, managed: false, trusted: true });
    await workspaces.register({ id: "target", root: repositoryRoot, displayName: "Project", trusted: true });
    const connection = store.createConnection({ id: "owner", name: "Owner", authKeyDigest: "digest" });
    const createNative = vi.spyOn(adapter, "createSession"), closeNative = vi.spyOn(adapter, "closeSession");
    const sourceSessionId = (await host.createSession({ operationId: "create-review-worktree-source", connection, targetId: "target", title: "Checkout task",
      fastMode: false, permissionMode: "ask", planMode: false, worktree: { sourceRef: "refs/heads/main", refreshRemote: false } })).value.sessionId;
    const checkout = store.getSession(sourceSessionId).descriptor.worktree!;
    await writeFile(join(repositoryRoot, "tracked.txt"), "Parent-only change\n");
    await writeFile(join(checkout.path, "tracked.txt"), "Checkout-only change\n");

    const evidence = new DurableReviewEvidenceProvider({ store, workspaces, artifacts,
      workspaceChanges: { listChangeSets: async () => [] } as unknown as WorkspaceChangeSetService });
    const coordinator = new ReviewCoordinator({ store, runtime: host, evidence });
    const sendNative = adapter.send.bind(adapter);
    let allowCompletion!: () => void;
    const completionGate = new Promise<void>(resolve => { allowCompletion = resolve; });
    const send = vi.spyOn(adapter, "send").mockImplementation(async (input, context) => {
      await completionGate;
      await sendNative(input, context);
    });
    const started = coordinator.start({ operationId: "review-worktree-source", connection, request: { sourceSessionId, attachments: [] } });
    void started.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { timeout: 15_000 });
      const [prompt, context] = send.mock.calls[0]!;
      expect(prompt.text).toContain("+Checkout-only change\n");
      expect(prompt.text).not.toContain("Parent-only change");
      expect(context).toMatchObject({ target: { workspaceRoot: checkout.path }, runtimePolicy: "review_read_only" });
      expect(createNative).toHaveBeenLastCalledWith(expect.objectContaining({ target: expect.objectContaining({ workspaceRoot: checkout.path }) }),
        expect.objectContaining({ target: expect.objectContaining({ workspaceRoot: checkout.path }) }));
      await expect(worktrees.archive(sourceSessionId)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    } finally {
      allowCompletion();
    }
    const result = await started;
    await coordinator.waitForFinalizations();
    expect(store.getReviewRun(result.reviewRunId)).toMatchObject({ state: "completed", freshness: "current" });
    expect(store.getSession(result.reviewerSessionId!).descriptor.worktree).toBeUndefined();
    expect(adapter.observedTrackedContents).toEqual(["Checkout-only change\n"]);
    expect(closeNative).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sessionId: result.reviewerSessionId,
      target: expect.objectContaining({ workspaceRoot: checkout.path }) }));
    expect(store.getSession(sourceSessionId).descriptor.worktree).toEqual(checkout);
  });

  test("delivers a one-shot fresh-start notice to the next model turn after refreshing a merged archive", { timeout: 45_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-worktree-refresh-notice-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const remote = join(root, "remote.git");
    await git(root, ["init", "--bare", "--initial-branch=main", remote]);
    await git(repositoryRoot, ["remote", "add", "origin", remote]);
    await git(repositoryRoot, ["push", "origin", "main"]);
    const store = new OperationalStore(join(root, "store.db"));
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
    const workspaces = new WorkspaceService();
    const worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot: join(root, "isolated") });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose();
      await workspaces.close();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await artifacts.initialize();
    await worktrees.initialize();
    await host.initialize();
    await host.registerTarget({ id: "target", backendId: adapter.id, displayName: "Project", workspaceRoot: repositoryRoot, managed: false, trusted: true });
    await workspaces.register({ id: "target", root: repositoryRoot, displayName: "Project", trusted: true });
    const connection = store.createConnection({ id: "owner", name: "Owner", authKeyDigest: "digest" });
    const sessionId = (await host.createSession({
      operationId: "create-merged-refresh-task",
      connection,
      targetId: "target",
      title: "Merged task",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
    })).value.sessionId;
    const checkout = store.getSession(sessionId).descriptor.worktree!;
    await writeFile(join(checkout.path, "task.txt"), "task branch work\n", "utf8");
    await git(checkout.path, ["add", "task.txt"]);
    await git(checkout.path, ["commit", "-m", "task branch work"]);
    const archivedHead = (await git(checkout.path, ["rev-parse", "HEAD"])).trim();

    await host.closeIfActive(sessionId);
    await worktrees.archive(sessionId);
    store.updateSession(sessionId, { archived: true });

    await git(repositoryRoot, ["cherry-pick", "--no-commit", archivedHead]);
    await writeFile(join(repositoryRoot, "tracked.txt"), "merged default content\n", "utf8");
    await git(repositoryRoot, ["add", "tracked.txt"]);
    await git(repositoryRoot, ["commit", "-m", "merge task work"]);
    const expectedHead = (await git(repositoryRoot, ["rev-parse", "HEAD"])).trim();
    await git(repositoryRoot, ["push", "origin", "main"]);

    const notice = await worktrees.restore(sessionId, { startFreshWhenMerged: true });
    expect(notice).toMatchObject({
      worktreePath: checkout.path,
      branch: checkout.branch,
      baseRef: "refs/remotes/origin/main",
      baseLabel: "origin/main",
      head: expectedHead,
      previousHead: archivedHead
    });
    expect(readWorktreeMergedRefreshNotice(store, sessionId)).toMatchObject({
      head: expectedHead,
      previousHead: archivedHead
    });

    const deliveredPrompts: string[] = [];
    const sendNative = adapter.send.bind(adapter);
    vi.spyOn(adapter, "send").mockImplementation(async (input, context) => {
      deliveredPrompts.push(input.text);
      await sendNative(input, context);
    });

    const first = host.enqueueInput({
      operationId: "send-after-refresh-1",
      connection,
      sessionId,
      prompt: { text: "Continue from latest main", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await eventually(() => store.getRun(first.value.runId).descriptor.state === "completed");
    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]).toContain("[Task worktree started fresh]");
    expect(deliveredPrompts[0]).toContain("origin/main");
    expect(deliveredPrompts[0]).toContain(expectedHead.slice(0, 12));
    expect(deliveredPrompts[0]).toContain(archivedHead.slice(0, 12));
    expect(deliveredPrompts[0]).toContain("Continue from latest main");
    expect(store.getQueueItem(first.value.queueItemId).body.text).toBe("Continue from latest main");
    expect(readWorktreeMergedRefreshNotice(store, sessionId)).toBeUndefined();

    const second = host.enqueueInput({
      operationId: "send-after-refresh-2",
      connection,
      sessionId,
      prompt: { text: "Follow-up prompt", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await eventually(() => store.getRun(second.value.runId).descriptor.state === "completed");
    expect(deliveredPrompts).toHaveLength(2);
    expect(deliveredPrompts[1]).toBe("Follow-up prompt");
  });

  test("reuses only an unadopted scheduler checkout across a restart and rejects its retired lease", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-worktree-park-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const storageRoot = join(root, "worktrees");
    const store = new OperationalStore(join(root, "store.db"));
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"),
      repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
    const adapter = new TargetCaptureAdapter();
    let workspaces = new WorkspaceService();
    let worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot, poolOwnerId: "server" });
    let host = new SessionHost(store, artifacts, [adapter], { worktrees });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose(); await workspaces.close(); store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await artifacts.initialize();
    await worktrees.initialize();
    await host.initialize();
    await host.registerTarget({ id: "project", backendId: adapter.id, displayName: "Project",
      workspaceRoot: repositoryRoot, managed: false, trusted: true });
    const target = store.getTarget("project").descriptor;
    const sessionId = "scheduled-before-adoption";
    const original = await worktrees.acquire({ sessionId, target });
    const directory = await lstat(original.path, { bigint: true });
    const marker = { format: 1, scheduleId: "schedule", runId: "scheduled-run", phase: "creating",
      leaseId: original.leaseId, createdAt: 1 };
    store.setSetting("service", sessionId, SCHEDULED_WORKTREE_OWNER_SETTING_KEY, marker);
    const interrupted = { format: 1, sessionId, operationId: "dispatch", operationBodyHash: "body",
      backendId: adapter.id, backendInstanceGeneration: 1, workspaceRoot: original.path,
      targetId: target.id, targetRevision: "1", phase: "unknown" };
    store.setSetting("service", "session.runtime-creations", "dispatch", interrupted);
    await host.reconcileScheduledWorktrees();
    expect(store.findSetting("service", sessionId, SCHEDULED_WORKTREE_OWNER_SETTING_KEY)?.value).toEqual(marker);
    expect(worktrees.activeWorkspacePath(sessionId, original)).toBe(resolve(original.path));
    store.setSetting("service", "session.runtime-creations", "dispatch", { ...interrupted, phase: "closed" });
    await host.reconcileScheduledWorktrees();
    expect(store.findSetting("service", sessionId, SCHEDULED_WORKTREE_OWNER_SETTING_KEY)).toBeUndefined();
    expect(worktrees.activeWorkspacePath(sessionId, original)).toBeUndefined();
    await expect(workspaces.list(original.workspaceId)).rejects.toThrow();
    await host.dispose(); worktrees.dispose(); await workspaces.close();

    // Replay a crash after the pool journal was committed but before the scheduler marker was retired.
    store.setSetting("service", sessionId, SCHEDULED_WORKTREE_OWNER_SETTING_KEY, marker);
    workspaces = new WorkspaceService();
    worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot, poolOwnerId: "server" });
    await worktrees.initialize();
    host = new SessionHost(store, artifacts, [adapter], { worktrees });
    await host.initialize();
    expect(store.findSetting("service", sessionId, SCHEDULED_WORKTREE_OWNER_SETTING_KEY)).toBeUndefined();
    await expect(worktrees.acquire({ sessionId, target })).rejects.toMatchObject({ code: "ABORTED" });
    const next = await worktrees.acquire({ sessionId: "new-task", target });
    expect(next.path).toBe(original.path);
    expect((await lstat(next.path, { bigint: true })).ino).toBe(directory.ino);
    expect(next.leaseId).not.toBe(original.leaseId);
    expect(next.branch).not.toBe(original.branch);
    await expect(worktrees.release(sessionId, original)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(worktrees.activeWorkspacePath("new-task", next)).toBe(resolve(next.path));
    expect((await git(next.path, ["branch", "--show-current"])).trim()).toBe(next.branch);
    store.createSession({ id: "new-task", backendId: target.backendId, targetId: target.id, title: "Adopted",
      binding: { opaqueRef: "native/task", generation: 0 }, worktree: next,
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    store.setSetting("service", "new-task", SCHEDULED_WORKTREE_OWNER_SETTING_KEY, { ...marker, leaseId: next.leaseId });
    await expect(worktrees.release("new-task", next, { parkUnadoptedLeaseId: next.leaseId }))
      .rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(worktrees.activeWorkspacePath("new-task", next)).toBe(resolve(next.path));
  });

  test("adopts a removed checkout when the original archive resumes after restart", { timeout: 40_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-worktree-archive-restart-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const databasePath = join(root, "store.db");
    let store = new OperationalStore(databasePath);
    let workspaces = new WorkspaceService();
    const storageRoot = join(root, "worktrees");
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    let worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot, service });
    cleanups.push(async () => {
      worktrees.dispose(); await workspaces.close(); store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    store.upsertBackend({ id: "archive-restart-backend", adapterKind: "fixture", displayName: "Local", version: "1",
      instanceGeneration: 0, health: "healthy", installationState: "installed", authenticationState: "not_required",
      capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    const target = store.upsertTarget({ id: "archive-restart-target", backendId: "archive-restart-backend", displayName: "Project",
      workspaceRoot: repositoryRoot, managed: false, trusted: true }).descriptor;
    await worktrees.initialize();
    const sessionId = "archive-restart-task";
    const binding = await worktrees.acquire({ sessionId, target });
    store.createSession({ id: sessionId, backendId: target.backendId, targetId: target.id, title: "Archive after restart",
      binding: { opaqueRef: "native/archive-restart", generation: 0 }, worktree: binding,
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    await writeFile(join(binding.path, "tracked.txt"), "Archived bytes survive restart\n", "utf8");
    await git(binding.path, ["add", "tracked.txt"]);
    const operationId = "archive-restart-lifecycle";
    store.prepareSessionLifecycleCleanup({ operationId, sessionId, disposition: "archive", releaseWorktree: true });
    store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });

    expect(await service.release(sessionId, { retainForRestore: true })).toMatchObject({
      ok: true, value: { status: "preserved", reason: "restorable", pathRemoved: true }
    });
    expect(service.listRecycleStatus()).toEqual([]);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: { state: "active" } });
    expect(store.getSessionLifecycleCleanup(operationId)).toMatchObject({ closeCompleted: true, worktreeCompleted: false });
    await expect(lstat(binding.path)).rejects.toMatchObject({ code: "ENOENT" });
    worktrees.dispose();
    await workspaces.close();
    store.close();
    store = new OperationalStore(databasePath);
    workspaces = new WorkspaceService();
    worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot });

    await worktrees.initialize();
    await expect(lstat(binding.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(workspaces.listRegistrations().some(entry => entry.id === binding.workspaceId)).toBe(false);
    await worktrees.archive(sessionId);
    store.advanceSessionLifecycleCleanup({ operationId, phase: "worktree" });
    store.finalizeSessionLifecycleCleanup({ operationId });
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved", leaseId: binding.leaseId } });
    await expect(lstat(binding.path)).rejects.toMatchObject({ code: "ENOENT" });

    await worktrees.restore(sessionId);
    expect((await readFile(join(binding.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("Archived bytes survive restart\n");
    expect((await git(binding.path, ["diff", "--cached", "--name-only"])).trim()).toBe("tracked.txt");
  });

  test.each(["archive", "delete"] as const)("retries only the exact %s lifecycle after native and source writers retire", { timeout: 40_000 }, async disposition => {
    const root = await mkdtemp(join(tmpdir(), "joko-worktree-recycle-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    store.upsertBackend({ id: "local-backend", adapterKind: "fixture", displayName: "Local", version: "1",
      instanceGeneration: 0, health: "healthy", installationState: "installed", authenticationState: "not_required",
      capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    const target = store.upsertTarget({ id: "local-target", backendId: "local-backend", displayName: "Project",
      workspaceRoot: repositoryRoot, managed: false, trusted: true }).descriptor;
    const workspaces = new WorkspaceService();
    const storageRoot = join(root, "worktrees");
    const worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot });
    cleanups.push(async () => {
      worktrees.dispose(); await workspaces.close(); store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await worktrees.initialize();
    const binding = await worktrees.acquire({ sessionId: "recycle-task", target });
    store.createSession({ id: "recycle-task", backendId: target.backendId, targetId: target.id, title: "Retained task",
      binding: { opaqueRef: "native/recycle-task", generation: 0 }, worktree: binding,
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    store.prepareSessionLifecycleCleanup({ operationId: "recycle-lifecycle", sessionId: "recycle-task", disposition, releaseWorktree: true });
    const source = await acquireWorktreeSourceUse(binding.path, "build-owner", new AbortController());
    if (disposition === "archive") await expect(worktrees.archive("recycle-task")).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    else await worktrees.release("recycle-task");
    const pending = worktrees.listRecycleStatus()[0]!;
    expect(pending).toMatchObject({ sessionId: "recycle-task", displayName: "Retained task", state: "waiting", reason: "in_use", failures: 0 });
    const canRecycle = vi.fn(async () => false);
    await worktrees.startRecycleMaintenance(canRecycle);
    expect(canRecycle).not.toHaveBeenCalled();
    store.advanceSessionLifecycleCleanup({ operationId: "recycle-lifecycle", phase: "close" });
    await worktrees.startRecycleMaintenance(canRecycle);
    expect(canRecycle).toHaveBeenCalled();
    expect(worktrees.listRecycleStatus()[0]).toMatchObject({ state: "waiting", failures: 0 });
    const borrowerTarget = store.upsertTarget({ ...target, id: "borrower-target", workspaceRoot: binding.path }).descriptor;
    store.createSession({ id: "borrower-task", backendId: target.backendId, targetId: borrowerTarget.id, title: "Live borrower",
      binding: { opaqueRef: "native/borrower-task", generation: 0 }, pinned: false, archived: false,
      permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    canRecycle.mockResolvedValue(true);
    const checksBeforeReference = canRecycle.mock.calls.length;
    await worktrees.startRecycleMaintenance(canRecycle);
    expect(canRecycle).toHaveBeenCalledTimes(checksBeforeReference);
    expect(worktrees.listRecycleStatus()[0]).toMatchObject({ state: "waiting", failures: 0 });
    store.updateSession("borrower-task", { archived: true });
    await worktrees.controlRecycle({ id: pending.id, generation: pending.generation, action: "keep" });
    await source.release({ writerRetired: true });
    canRecycle.mockResolvedValue(true);
    await worktrees.startRecycleMaintenance(canRecycle);
    expect(worktrees.listRecycleStatus()[0]).toMatchObject({ state: "kept", failures: 0 });
    await expect(lstat(binding.path)).resolves.toBeDefined();
    if (disposition === "archive") {
      await git(repositoryRoot, ["worktree", "lock", binding.path]);
      await worktrees.controlRecycle({ id: pending.id, generation: pending.generation, action: "retry" });
      expect(worktrees.listRecycleStatus()[0]?.failures).toBeGreaterThan(0);
      await unlink(join(binding.path, ".git"));
      await git(repositoryRoot, ["worktree", "unlock", binding.path]);
      await worktrees.startRecycleMaintenance(canRecycle);
      await expect(lstat(binding.path)).resolves.toBeDefined();
      expect(worktrees.listRecycleStatus()[0]?.id).toBe(pending.id);
    }
    await worktrees.controlRecycle({ id: pending.id, generation: pending.generation, action: "retry" });
    expect(worktrees.listRecycleStatus()).toEqual([]);
    await expect(lstat(binding.path)).rejects.toMatchObject({ code: "ENOENT" });
    if (disposition === "archive") expect(store.getSession("recycle-task").descriptor.worktree?.state).toBe("preserved");
    else await expect(worktrees.release("recycle-task")).resolves.toBeUndefined();
    expect(store.getSessionLifecycleCleanup("recycle-lifecycle").worktreeCompleted).toBe(false);
    await expect(worktrees.controlRecycle({ id: pending.id, generation: pending.generation, action: "keep" }))
      .rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });
  });

  test("retains a deleted portable source until native cleanup and replays its exact worktree release", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-portable-worktree-cleanup-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    const artifacts = new ArtifactStore({
      rootDirectory: join(root, "artifacts"),
      repository: new OperationalArtifactRepository(store),
      ingestRoots: [root]
    });
    await artifacts.initialize();
    const workspaces = new WorkspaceService();
    const storageRoot = join(root, "isolated");
    const originalWorktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees: originalWorktrees });
    await originalWorktrees.initialize();
    await host.initialize();
    await host.registerTarget({
      id: "target-one", backendId: adapter.id, displayName: "Project",
      workspaceRoot: repositoryRoot, managed: false, trusted: true
    });
    const connection = store.createConnection({ id: "connection-one", name: "Test device", authKeyDigest: "digest" });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      originalWorktrees.dispose();
      await workspaces.close().catch(() => undefined);
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const oldSessionId = (await host.createSession({
      operationId: "create-portable-old-worktree", connection, targetId: "target-one",
      title: "Old task", fastMode: false, permissionMode: "ask", planMode: false,
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
    })).value.sessionId;
    await host.close(oldSessionId);
    const old = store.getSession(oldSessionId);
    const oldWorktree = old.descriptor.worktree;
    if (oldWorktree === undefined) throw new Error("Expected an isolated old task.");
    const claim = store.claimAuthorizedDeferredEffectOperation(
      connection.id, connection.authKeyDigest,
      { id: "portable-worktree-replacement", kind: "import_portable_session", body: { targetId: "target-one" } }
    );
    if (!claim.claimed) throw new Error("Expected a new import operation.");
    const now = Date.now();
    store.completeAuthorizedDeferredEffectOperation(
      connection.id, connection.authKeyDigest, claim.operation.id, claim.operation.bodyHash,
      (transaction) => {
        const { worktree: _oldWorktree, ...descriptor } = old.descriptor;
        transaction.updateSession(oldSessionId, { archived: true, deletedAt: now }, old.revision, now);
        transaction.createSession({
          ...descriptor, id: "portable-new-session", title: "New task",
          binding: { opaqueRef: "native/new-portable-session", generation: 1 },
          archived: false, deletedAt: undefined, createdAt: now, updatedAt: now
        });
        transaction.preparePortableReplacementCleanup({
          operationId: claim.operation.id,
          importedSessionId: "portable-new-session",
          replacedSessionId: oldSessionId,
          at: now
        });
        return { sessionId: "portable-new-session" };
      }
    );
    originalWorktrees.dispose();
    const restartedWorkspaces = new WorkspaceService();
    const restartedWorktrees = new SessionWorktreeCoordinator({ store, workspaces: restartedWorkspaces, storageRoot });
    cleanups.push(async () => {
      restartedWorktrees.dispose();
      await restartedWorkspaces.close().catch(() => undefined);
    });
    await restartedWorktrees.initialize();
    expect((await lstat(oldWorktree.path)).isDirectory()).toBe(true);
    expect(store.getPortableReplacementCleanup(claim.operation.id))
      .toMatchObject({ nativeState: "pending", worktreeState: "pending" });
    store.claimPortableReplacementNativeCleanup(claim.operation.id);
    store.confirmPortableReplacementNativeCleanup(claim.operation.id);
    await host.dispose();
    const receipt = vi.spyOn(store, "confirmPortableReplacementWorktreeCleanup")
      .mockImplementationOnce(() => { throw new Error("worktree release acknowledgement was lost"); });
    const recoveryHost = new SessionHost(store, artifacts, [new TargetCaptureAdapter()], { worktrees: restartedWorktrees });
    cleanups.push(() => recoveryHost.dispose());
    await recoveryHost.initialize();
    receipt.mockRestore();
    await expect(lstat(oldWorktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(store.getPortableReplacementCleanup(claim.operation.id))
      .toMatchObject({ worktreeState: "pending", failureCode: "worktree_release_pending" });
    await recoveryHost.dispose();
    restartedWorktrees.dispose();
    const finalWorkspaces = new WorkspaceService();
    const finalWorktrees = new SessionWorktreeCoordinator({ store, workspaces: finalWorkspaces, storageRoot });
    cleanups.push(async () => {
      finalWorktrees.dispose();
      await finalWorkspaces.close().catch(() => undefined);
    });
    await finalWorktrees.initialize();
    const finalHost = new SessionHost(store, artifacts, [new TargetCaptureAdapter()], { worktrees: finalWorktrees });
    cleanups.push(() => finalHost.dispose());
    await finalHost.initialize();
    expect(store.listPendingPortableReplacementCleanups()).toEqual([]);
    expect(store.getSession("portable-new-session").descriptor.deletedAt).toBeUndefined();
  });

  test("archives, restores, and dispatches the next prompt from the same isolated checkout", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-session-worktree-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    const artifactRepository = new OperationalArtifactRepository(store);
    const artifacts = new ArtifactStore({
      rootDirectory: join(root, "artifacts"),
      repository: artifactRepository,
      ingestRoots: [root]
    });
    await artifacts.initialize();
    const workspaces = new WorkspaceService();
    const worktrees = new SessionWorktreeCoordinator({
      store,
      workspaces,
      storageRoot: join(root, "isolated")
    });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees });
    await host.initialize();
    await worktrees.initialize();
    await host.registerTarget({
      id: "target-one",
      backendId: adapter.id,
      displayName: "Project",
      workspaceRoot: repositoryRoot,
      managed: false,
      trusted: true
    });
    const connection = store.createConnection({
      id: "connection-one",
      name: "Test device",
      authKeyDigest: "digest"
    });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose();
      await workspaces.close().catch(() => undefined);
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    const sessionId = (await host.createSession({
      operationId: "create-isolated-session",
      connection,
      targetId: "target-one",
      title: "Isolated task",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
    })).value.sessionId;
    const binding = store.getSession(sessionId).descriptor.worktree;
    if (binding === undefined) throw new Error("Expected an isolated workspace binding.");
    await writeFile(join(binding.path, "tracked.txt"), "preserved across archive\n", "utf8");
    await writeFile(join(binding.path, "new-file.txt"), "new content\n", "utf8");
    expect(await worktrees.previewRemoval(sessionId)).toEqual({ hasWorktree: true, gitOperation: false, dirty: true });

    await host.close(sessionId);
    await worktrees.archive(sessionId);
    store.updateSession(sessionId, { archived: true });
    expect(await worktrees.previewRemoval(sessionId)).toEqual({ hasWorktree: true, gitOperation: false, dirty: true });
    expect(store.getSession(sessionId).descriptor.worktree?.state).toBe("preserved");
    expect(workspaces.listRegistrations().some((entry) => entry.id === binding.workspaceId)).toBe(false);

    const retired = store.createConnection({ id: "retiring-restore", name: "Retiring device", authKeyDigest: "retiring-digest" });
    let checks = 0;
    await expect(worktrees.restore(sessionId, { assertCurrent: () => {
      if (++checks === 2) store.revokeConnection(retired.id);
      store.authorizeConnection(retired.id, retired.authKeyDigest);
    } })).rejects.toMatchObject({ name: "AuthorizationError" });
    await expect(lstat(binding.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved" } });
    expect(workspaces.listRegistrations().some(entry => entry.id === binding.workspaceId)).toBe(false);

    await worktrees.restore(sessionId);
    store.updateSession(sessionId, { archived: false });
    const restored = store.getSession(sessionId);
    expect(restored.descriptor.worktree).toMatchObject({
      leaseId: binding.leaseId,
      path: binding.path,
      branch: binding.branch,
      state: "active"
    });
    expect(worktrees.effectiveTarget(restored).workspaceRoot).toBe(resolve(binding.path));
    expect(await worktrees.previewRemoval(sessionId)).toEqual({ hasWorktree: true, gitOperation: false, dirty: true });
    expect(workspaces.listRegistrations()).toContainEqual(expect.objectContaining({
      id: binding.workspaceId,
      root: resolve(binding.path)
    }));

    const dispatched = host.enqueueInput({
      operationId: "send-after-unarchive",
      connection,
      sessionId,
      prompt: { text: "continue", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await eventually(() => adapter.sendRoots.length === 1);
    await eventually(() => ["backend_accepted", "completed"].includes(
      store.getQueueItem(dispatched.value.queueItemId).state
    ));
    expect(adapter.sendRoots).toEqual([resolve(binding.path)]);
    expect(adapter.observedTrackedContents.map((content) => content.replaceAll("\r\n", "\n")))
      .toEqual(["preserved across archive\n"]);
    expect((await readFile(join(binding.path, "new-file.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("new content\n");
  });

  test("isolates an ordinary primary checkout and retains unknown detached cleanup across restart", { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-primary-derived-worktree-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    const artifactRepository = new OperationalArtifactRepository(store);
    const artifacts = new ArtifactStore({
      rootDirectory: join(root, "artifacts"),
      repository: artifactRepository,
      ingestRoots: [root]
    });
    await artifacts.initialize();
    const workspaces = new WorkspaceService();
    const worktrees = new SessionWorktreeCoordinator({
      store,
      workspaces,
      storageRoot: join(root, "isolated")
    });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees });
    await worktrees.initialize();
    await host.initialize();
    await host.registerTarget({
      id: "ordinary-target",
      backendId: adapter.id,
      displayName: "Ordinary project",
      workspaceRoot: repositoryRoot,
      managed: false,
      trusted: true
    });
    const connection = store.createConnection({
      id: "ordinary-connection",
      name: "Test device",
      authKeyDigest: "ordinary-digest"
    });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose();
      await workspaces.close().catch(() => undefined);
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    const sourceId = (await host.createSession({
      operationId: "create-ordinary-derivation-source",
      connection,
      targetId: "ordinary-target",
      title: "Ordinary source task",
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    })).value.sessionId;
    expect(store.getSession(sourceId).descriptor.worktree).toBeUndefined();
    await writeFile(join(repositoryRoot, "tracked.txt"), "staged ordinary state\n", "utf8");
    await git(repositoryRoot, ["add", "tracked.txt"]);
    await writeFile(join(repositoryRoot, "tracked.txt"), "final ordinary state\n", "utf8");
    await writeFile(join(repositoryRoot, "ordinary-untracked.txt"), "ordinary untracked\n", "utf8");
    const sourceHead = (await git(repositoryRoot, ["rev-parse", "HEAD"])).trim();
    const sourceStatus = await git(repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const sourceIndex = await git(repositoryRoot, ["diff", "--cached", "--binary"]);
    const sourceWorktree = await git(repositoryRoot, ["diff", "--binary"]);

    const derivedId = (await host.deriveSession({
      operationId: "clone-ordinary-source",
      connection,
      sourceSessionId: sourceId,
      title: "Ordinary derived task",
      kind: "clone"
    })).value.sessionId;
    const derived = store.getSession(derivedId).descriptor;
    if (derived.worktree === undefined) throw new Error("Expected an independently derived workspace binding.");

    expect(resolve(derived.worktree.path)).not.toBe(resolve(repositoryRoot));
    expect(derived.worktree.sourceCommit).toBe(sourceHead);
    expect(await git(derived.worktree.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .toBe(sourceStatus);
    expect(await git(derived.worktree.path, ["diff", "--cached", "--binary"])).toBe(sourceIndex);
    expect(await git(derived.worktree.path, ["diff", "--binary"])).toBe(sourceWorktree);
    expect((await git(repositoryRoot, ["rev-parse", "HEAD"])).trim()).toBe(sourceHead);
    expect(await git(repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .toBe(sourceStatus);
    expect(adapter.deriveRoots).toEqual([resolve(derived.worktree.path)]);
    expect(workspaces.listRegistrations()).toContainEqual(expect.objectContaining({
      id: derived.worktree.workspaceId,
      root: resolve(derived.worktree.path)
    }));

    await host.resume(derivedId);
    expect(adapter.resumeRoots.at(-1)).toBe(resolve(derived.worktree.path));
    const sent = host.enqueueInput({
      operationId: "send-ordinary-derived-worktree",
      connection,
      sessionId: derivedId,
      prompt: { text: "continue ordinary derived task", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await eventually(() => adapter.sendRoots.includes(resolve(derived.worktree!.path)));
    await eventually(() => ["backend_accepted", "completed"].includes(store.getQueueItem(sent.value.queueItemId).state));
    expect(adapter.observedTrackedContents.at(-1)?.replaceAll("\r\n", "\n")).toBe("final ordinary state\n");

    adapter.failAfterClone = true;
    adapter.failDelete = true;
    await expect(host.deriveSession({
      operationId: "clone-ordinary-source-unknown-cleanup",
      connection,
      sourceSessionId: sourceId,
      title: "Unknown cleanup task",
      kind: "clone"
    })).rejects.toThrow();
    const unknown = store.findNativeSessionDerivation("clone-ordinary-source-unknown-cleanup");
    expect(unknown).toMatchObject({ state: "cleanup_unknown" });
    expect(worktrees.activeWorkspacePath(unknown!.sessionId, unknown!.worktree!))
      .toBe(resolve(unknown!.effectiveWorkspaceRoot));
    expect(adapter.deleteRoots.at(-1)).toBe(resolve(unknown!.effectiveWorkspaceRoot));

    await host.dispose();
    worktrees.dispose();
    await workspaces.close();

    const restartedWorkspaces = new WorkspaceService();
    const restartedWorktrees = new SessionWorktreeCoordinator({
      store,
      workspaces: restartedWorkspaces,
      storageRoot: join(root, "isolated")
    });
    const restartedAdapter = new TargetCaptureAdapter();
    const restartedHost = new SessionHost(store, artifacts, [restartedAdapter], { worktrees: restartedWorktrees });
    cleanups.push(async () => {
      await restartedHost.dispose().catch(() => undefined);
      restartedWorktrees.dispose();
      await restartedWorkspaces.close().catch(() => undefined);
    });
    await restartedWorktrees.initialize();
    expect(restartedWorktrees.activeWorkspacePath(unknown!.sessionId, unknown!.worktree!))
      .toBe(resolve(unknown!.effectiveWorkspaceRoot));
    await restartedHost.initialize();
    expect(store.findNativeSessionDerivation(unknown!.operationId)?.state).toBe("cleanup_unknown");
    expect(restartedAdapter.deleteRoots).toEqual([]);
    expect(restartedWorktrees.activeWorkspacePath(unknown!.sessionId, unknown!.worktree!))
      .toBe(resolve(unknown!.effectiveWorkspaceRoot));
    await restartedHost.resume(derivedId);
    expect(restartedAdapter.resumeRoots.at(-1)).toBe(resolve(derived.worktree.path));
  });

  test("derives an independent checkout and resumes the detached native binding from its copied cwd", { timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-derived-worktree-"));
    const repositoryRoot = await createRepository(join(root, "project"));
    const store = new OperationalStore(join(root, "store.db"));
    const artifactRepository = new OperationalArtifactRepository(store);
    const artifacts = new ArtifactStore({
      rootDirectory: join(root, "artifacts"),
      repository: artifactRepository,
      ingestRoots: [root]
    });
    await artifacts.initialize();
    const workspaces = new WorkspaceService();
    const worktrees = new SessionWorktreeCoordinator({
      store,
      workspaces,
      storageRoot: join(root, "isolated")
    });
    const adapter = new TargetCaptureAdapter();
    const host = new SessionHost(store, artifacts, [adapter], { worktrees });
    await worktrees.initialize();
    await host.initialize();
    await host.registerTarget({
      id: "target-one",
      backendId: adapter.id,
      displayName: "Project",
      workspaceRoot: repositoryRoot,
      managed: false,
      trusted: true
    });
    const connection = store.createConnection({
      id: "connection-one",
      name: "Test device",
      authKeyDigest: "digest"
    });
    cleanups.push(async () => {
      await host.dispose().catch(() => undefined);
      worktrees.dispose();
      await workspaces.close().catch(() => undefined);
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    const sourceId = (await host.createSession({
      operationId: "create-derivation-source",
      connection,
      targetId: "target-one",
      title: "Source task",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
    })).value.sessionId;
    const source = store.getSession(sourceId).descriptor;
    if (source.worktree === undefined) throw new Error("Expected the source worktree binding.");
    await writeFile(join(source.worktree.path, "tracked.txt"), "staged source state\n", "utf8");
    await git(source.worktree.path, ["add", "tracked.txt"]);
    await writeFile(join(source.worktree.path, "tracked.txt"), "final source state\n", "utf8");
    await writeFile(join(source.worktree.path, "untracked.txt"), "new source file\n", "utf8");

    const derivedId = (await host.deriveSession({
      operationId: "clone-isolated-source",
      connection,
      sourceSessionId: sourceId,
      title: "Derived task",
      kind: "clone"
    })).value.sessionId;
    const derived = store.getSession(derivedId).descriptor;
    if (derived.worktree === undefined) throw new Error("Expected the derived worktree binding.");

    expect(derived.worktree.leaseId).not.toBe(source.worktree.leaseId);
    expect(derived.worktree.path).not.toBe(source.worktree.path);
    expect(derived.worktree.sourceCommit).toBe((await git(source.worktree.path, ["rev-parse", "HEAD"])).trim());
    expect(await git(derived.worktree.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .toBe(await git(source.worktree.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
    expect(await git(derived.worktree.path, ["diff", "--cached", "--binary"]))
      .toBe(await git(source.worktree.path, ["diff", "--cached", "--binary"]));
    expect(await git(derived.worktree.path, ["diff", "--binary"]))
      .toBe(await git(source.worktree.path, ["diff", "--binary"]));
    expect(adapter.deriveRoots).toEqual([resolve(derived.worktree.path)]);
    expect(workspaces.listRegistrations()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: source.worktree.workspaceId, root: resolve(source.worktree.path) }),
      expect.objectContaining({ id: derived.worktree.workspaceId, root: resolve(derived.worktree.path) })
    ]));

    for (const staleBinding of [
      { ...derived.worktree, workspaceId: `${derived.worktree.workspaceId}-stale` },
      { ...derived.worktree, acquiredAt: derived.worktree.acquiredAt - 1 },
      { ...derived.worktree, path: `${derived.worktree.path}-stale` },
      { ...derived.worktree, state: "preserved" as const }
    ]) {
      expect(worktrees.activeWorkspacePath(derivedId, staleBinding)).toBeUndefined();
      await expect(worktrees.release(derivedId, staleBinding)).rejects.toMatchObject({
        code: "SESSION_CONFLICT"
      });
      expect(worktrees.activeWorkspacePath(derivedId, derived.worktree)).toBe(resolve(derived.worktree.path));
    }

    await writeFile(join(derived.worktree.path, ".worktree-keep"), "retain exact checkout\n", "utf8");
    await expect(worktrees.release(derivedId, derived.worktree)).rejects.toMatchObject({
      code: "SESSION_CONFLICT"
    });
    expect(worktrees.activeWorkspacePath(derivedId, derived.worktree)).toBe(resolve(derived.worktree.path));
    expect(await readFile(join(derived.worktree.path, ".worktree-keep"), "utf8")).toContain("retain exact checkout");
    expect(store.getSession(derivedId).descriptor.worktree?.state).toBe("active");
    await rm(join(derived.worktree.path, ".worktree-keep"), { force: true });

    await host.resume(derivedId);
    expect(adapter.resumeRoots.at(-1)).toBe(resolve(derived.worktree.path));
    const sent = host.enqueueInput({
      operationId: "send-derived-worktree",
      connection,
      sessionId: derivedId,
      prompt: { text: "continue derived task", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await eventually(() => adapter.sendRoots.includes(resolve(derived.worktree!.path)));
    await eventually(() => ["backend_accepted", "completed"].includes(store.getQueueItem(sent.value.queueItemId).state));
    expect(adapter.observedTrackedContents.at(-1)?.replaceAll("\r\n", "\n")).toBe("final source state\n");

    adapter.failAfterClone = true;
    await expect(host.deriveSession({
      operationId: "clone-isolated-source-failure",
      connection,
      sourceSessionId: sourceId,
      title: "Failed derived task",
      kind: "clone"
    })).rejects.toThrow();
    const failedReceipt = store.findNativeSessionDerivation("clone-isolated-source-failure");
    expect(failedReceipt).toMatchObject({ state: "cleaned" });
    expect(adapter.deleteRoots.at(-1)).toBe(resolve(failedReceipt!.effectiveWorkspaceRoot));
    expect(worktrees.activeWorkspacePath(failedReceipt!.sessionId, failedReceipt!.worktree!)).toBeUndefined();
    expect(workspaces.listRegistrations().some((entry) => entry.id === `worktree-${failedReceipt!.sessionId}`)).toBe(false);

    const releaseFailure = vi.spyOn(worktrees, "release").mockRejectedValueOnce(
      new Error("The worktree release result was unavailable.")
    );
    await expect(host.deriveSession({
      operationId: "clone-isolated-worktree-release-failure",
      connection,
      sourceSessionId: sourceId,
      title: "Release retry task",
      kind: "clone"
    })).rejects.toThrow();
    releaseFailure.mockRestore();
    const releasePending = store.findNativeSessionDerivation("clone-isolated-worktree-release-failure")!;
    expect(releasePending.state).toBe("workspace_cleanup_pending");
    expect(worktrees.activeWorkspacePath(releasePending.sessionId, releasePending.worktree!))
      .toBe(resolve(releasePending.effectiveWorkspaceRoot));

    const finalStoreWrite = vi.spyOn(store, "finishNativeSessionDerivationCleanup")
      .mockImplementationOnce(() => { throw new Error("The final cleanup receipt write was unavailable."); });
    await expect(host.deriveSession({
      operationId: "clone-isolated-final-store-failure",
      connection,
      sourceSessionId: sourceId,
      title: "Final receipt retry task",
      kind: "clone"
    })).rejects.toThrow();
    finalStoreWrite.mockRestore();
    const finalizePending = store.findNativeSessionDerivation("clone-isolated-final-store-failure")!;
    expect(finalizePending.state).toBe("workspace_cleanup_pending");
    expect(worktrees.activeWorkspacePath(finalizePending.sessionId, finalizePending.worktree!)).toBeUndefined();
    await expect(lstat(finalizePending.effectiveWorkspaceRoot)).rejects.toMatchObject({ code: "ENOENT" });
    const nativeDeletesBeforeRestart = adapter.deleteRoots.length;

    const pendingProductSessionId = "pending-derived-product";
    const pendingWorktree = await worktrees.derive({
      sessionId: pendingProductSessionId,
      sourceSessionId: sourceId
    });
    const pendingOperation = store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      {
        id: "pending-derived-restart",
        kind: "clone_session",
        body: { sourceSessionId: sourceId, title: "Pending derived task", kind: "clone" }
      }
    );
    if (!pendingOperation.claimed) throw new Error("Expected a fresh pending derivation operation.");
    const pendingNativeBinding: NativeSessionBinding = {
      opaqueRef: `fake://${adapter.id}/${pendingProductSessionId}/clone/pending-native`,
      nativeSessionId: "pending-native",
      generation: source.binding.generation
    };
    const recorded = store.recordNativeSessionDerivation({
      operationId: pendingOperation.operation.id,
      expectedBodyHash: pendingOperation.operation.bodyHash,
      sourceSessionId: sourceId,
      sourceBinding: source.binding,
      sessionId: pendingProductSessionId,
      backendId: source.backendId,
      backendInstanceGeneration: store.getBackend(source.backendId).descriptor.instanceGeneration,
      targetId: source.targetId,
      effectiveWorkspaceRoot: pendingWorktree.path,
      worktree: pendingWorktree,
      binding: pendingNativeBinding
    });
    await host.dispose();
    worktrees.dispose();
    await workspaces.close();

    const restartedWorkspaces = new WorkspaceService();
    const restartedWorktrees = new SessionWorktreeCoordinator({
      store,
      workspaces: restartedWorkspaces,
      storageRoot: join(root, "isolated")
    });
    const restartedAdapter = new TargetCaptureAdapter();
    const restartedHost = new SessionHost(store, artifacts, [restartedAdapter], { worktrees: restartedWorktrees });
    cleanups.push(async () => {
      await restartedHost.dispose().catch(() => undefined);
      restartedWorktrees.dispose();
      await restartedWorkspaces.close().catch(() => undefined);
    });
    await restartedWorktrees.initialize();
    expect(restartedWorktrees.activeWorkspacePath(recorded.sessionId, recorded.worktree!))
      .toBe(resolve(pendingWorktree.path));
    expect(restartedWorktrees.activeWorkspacePath(releasePending.sessionId, releasePending.worktree!))
      .toBe(resolve(releasePending.effectiveWorkspaceRoot));
    expect(restartedWorktrees.activeWorkspacePath(finalizePending.sessionId, finalizePending.worktree!))
      .toBeUndefined();
    await restartedHost.initialize();
    expect(store.findNativeSessionDerivation(recorded.operationId)?.state).toBe("cleaned");
    expect(store.findNativeSessionDerivation(releasePending.operationId)?.state).toBe("cleaned");
    expect(store.findNativeSessionDerivation(finalizePending.operationId)?.state).toBe("cleaned");
    expect(restartedAdapter.deleteRoots).toEqual([resolve(pendingWorktree.path)]);
    expect(adapter.deleteRoots).toHaveLength(nativeDeletesBeforeRestart);
    expect(restartedWorktrees.activeWorkspacePath(recorded.sessionId, recorded.worktree!)).toBeUndefined();
    expect(restartedWorktrees.activeWorkspacePath(releasePending.sessionId, releasePending.worktree!)).toBeUndefined();
  });
});

describe("remote checkout coordination", () => {
  test("does not inspect or re-register a Device peer checkout owned by a pending archive after restart", async () => {
    const f = await remoteFixture("claude-agent-sdk-stdio", "device_peer");
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    const task = f.session("child", "native://child");
    f.store.createSession({ ...task, worktree: binding });
    await f.worktrees.initialize();
    expect(f.owner.assertExact).toHaveBeenCalledWith(task.id, binding);
    expect(f.workspaces.listRegistrations()).toContainEqual(expect.objectContaining({
      id: binding.workspaceId, root: binding.path,
      remote: { targetId: task.targetId, binding: { ...f.plan.remote.binding, workspaceRoot: binding.path } }
    }));

    const connection = f.store.createConnection({ id: "archive-peer-owner", deviceId: "controller", name: "Owner", authKeyDigest: "peer-digest" });
    const operationId = "archive-peer-checkout";
    const { operation } = f.store.claimAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, {
      id: operationId, kind: "archiveSession", body: { sessionId: task.id, archived: true }
    });
    f.store.prepareSessionLifecycleCleanup({ operationId, sessionId: task.id, disposition: "archive", releaseWorktree: true });
    const pending = f.store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });
    expect(pending).toMatchObject({ state: "pending", closeCompleted: true, nativeCompleted: true, worktreeCompleted: false });
    f.owner.assertExact.mockClear();
    f.registerRemote.mockClear();

    await f.restart();
    expect(f.workspaces.listRegistrations()).toEqual([]);
    await expect(f.worktrees.archive(task.id)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    for (const call of Object.values(f.owner)) expect(call).not.toHaveBeenCalled();
    expect(f.registerRemote).not.toHaveBeenCalled();
    expect(f.store.getOperation(operationId)).toEqual(operation);
    expect(f.store.findPendingSessionLifecycleCleanup(task.id)).toEqual(pending);
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: false, binding: task.binding, worktree: binding });
  });

  test("archives and restores the exact retained SSH checkout without a remote write", async () => {
    const f = await remoteFixture();
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    const task = f.session("child", "native://child");
    f.store.createSession({ ...task, worktree: binding });
    await f.worktrees.initialize();
    expect(f.workspaces.listRegistrations()).toHaveLength(1);
    const operationId = "archive-ssh-checkout";
    f.store.prepareSessionLifecycleCleanup({ operationId, sessionId: task.id, disposition: "archive", releaseWorktree: true });
    await expect(f.worktrees.archive(task.id)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });

    await f.restart();
    expect(f.workspaces.listRegistrations()).toEqual([]);
    await f.worktrees.archive(task.id);
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "worktree" });
    f.store.finalizeSessionLifecycleCleanup({ operationId });
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: true, binding: task.binding,
      worktree: { leaseId: binding.leaseId, remote: binding.remote, state: "preserved" } });
    await expect(f.worktrees.previewRemoval(task.id)).resolves.toEqual({ hasWorktree: true, gitOperation: false, dirty: true });
    expect(f.workspaces.listRegistrations()).toEqual([]);

    const connection = f.store.createConnection({ id: "restore-ssh-owner", name: "Owner", authKeyDigest: "restore-digest" });
    f.owner.assertExact.mockImplementationOnce(async () => {
      f.store.revokeConnection(connection.id);
    });
    await expect(f.worktrees.restore(task.id, { assertCurrent: () => {
      f.store.authorizeConnection(connection.id, connection.authKeyDigest);
    } })).rejects.toThrow();
    expect(f.workspaces.listRegistrations()).toEqual([]);
    expect(f.store.getSession(task.id).descriptor.worktree?.state).toBe("preserved");

    await f.worktrees.restore(task.id);
    f.store.updateSession(task.id, { archived: false });
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: false, binding: task.binding,
      worktree: { ...binding, updatedAt: expect.any(Number) } });
    expect(f.workspaces.listRegistrations()).toContainEqual(expect.objectContaining({ id: binding.workspaceId, root: binding.path }));
    expect(f.owner.derive).not.toHaveBeenCalled();
    expect(f.owner.releaseExact).not.toHaveBeenCalled();
  });

  async function interruptedSshFixture() {
    const f = await remoteFixture();
    const child = f.session("child", "native://child");
    const task = { ...child, binding: { ...child.binding, generation: 1 } };
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    f.store.createSession({ ...task, worktree: binding });
    await f.worktrees.initialize();
    const operationId = "archive-before-interrupted-restore";
    f.store.prepareSessionLifecycleCleanup({ operationId, sessionId: task.id, disposition: "archive", releaseWorktree: true });
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });
    await f.worktrees.archive(task.id);
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "worktree" });
    const archive = f.store.finalizeSessionLifecycleCleanup({ operationId });

    const token = "ssh-restore-owner-key";
    const owner = f.store.createConnection({ id: "ssh-restore-owner", name: "Owner", authKeyDigest: digestAuthKey(token) });
    const request = (id: string, sessionId = task.id) => create(contract.SubmitOperationRequestSchema, {
      operationId: id, connectionId: owner.id,
      mutation: { payload: { case: "archiveSession", value: { sessionId, archived: false } } }
    });
    // Stop between the real restore effect and completion of its authorized Store transaction.
    const original = request("interrupted-ssh-restore");
    f.store.claimAuthorizedDeferredEffectOperation(owner.id, owner.authKeyDigest, {
      id: original.operationId, kind: "archiveSession", body: original.mutation!
    });
    await f.worktrees.restore(task.id, { assertCurrent: () => { f.store.authorizeConnection(owner.id, owner.authKeyDigest); } });
    const active = f.store.getSession(task.id).descriptor.worktree!;
    expect(active).toMatchObject({ state: "active", leaseId: binding.leaseId, remote: binding.remote });
    expect(f.store.getSession(task.id).descriptor.archived).toBe(true);
    f.owner.assertExact.mockClear();
    f.registerRemote.mockClear();
    await f.restart();

    const { host, hooks, client, auth } = await remoteLifecycleClient(f, token);
    const interrupted = f.store.getOperation(original.operationId);
    expect(interrupted).toMatchObject({ status: "failed", error: { code: "EFFECT_OUTCOME_UNKNOWN" } });
    expect((await client.submitOperation(original, auth)).operation?.state).toBe(contract.OperationState.FAILED);
    expect(f.owner.assertExact).not.toHaveBeenCalled();
    return { f, task, active, operationId, archive, original, interrupted, owner, host, client, auth, request, hooks };
  }

  async function remoteLifecycleClient(f: Awaited<ReturnType<typeof remoteFixture>>, token: string, closeTerminal?: (id: string) => Promise<void>) {
    const artifactRepository = new OperationalArtifactRepository(f.store);
    const artifacts = new ArtifactStore({ rootDirectory: join(f.root, "artifacts"), repository: artifactRepository, ingestRoots: [] });
    const host = new SessionHost(f.store, artifacts, [], { worktrees: f.worktrees });
    cleanups.push(() => host.dispose());
    await host.initialize();
    const hooks = { hasMessageHook: vi.fn(() => true), screenMessage: vi.fn(async () => ({ action: "allow" as const })),
      publishSessionLifecycle: vi.fn() } satisfies NonNullable<OrchestratorApplication["extensionMessageHooks"]>;
    const application = {
      config: { publicOrigin: "http://127.0.0.1:4318" }, store: f.store, sessionHost: host, sessionWorktrees: f.worktrees,
      extensionMessageHooks: hooks, ...(closeTerminal === undefined ? {} : { terminals: { closeSession: closeTerminal } }),
      workspaces: f.workspaces, connections: new ConnectionManager(f.store), artifacts, artifactRepository,
      adapters: [], scheduler: {}, blobTransfers: {}, workspaceChanges: {}, browserActivity: [],
      registerServiceCleanup: (close: () => void) => { cleanups.push(close); return () => undefined; }
    } as unknown as OrchestratorApplication;
    const client = createClient(contract.OperationService, createRouterTransport(router => registerConnectServices(router, application)));
    const auth = { headers: { authorization: `Bearer ${token}` } };
    return { host, hooks, client, auth };
  }

  async function remoteArchiveFixture(kind: "device_peer" | "ssh") {
    const f = await remoteFixture(kind === "device_peer" ? "claude-agent-sdk-stdio" : "fixture", kind);
    const task = f.session("child", "native://child");
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    f.store.createSession({ ...task, worktree: binding });
    const token = "remote-archive-owner-key";
    const owner = f.store.createConnection({ id: "remote-archive-owner", name: "Owner", authKeyDigest: digestAuthKey(token),
      ...(kind === "device_peer" ? { deviceId: "controller" } : {}) });
    const request = (operationId: string, sessionId = task.id, archived = true) => create(contract.SubmitOperationRequestSchema, {
      operationId, connectionId: owner.id, mutation: { payload: { case: "archiveSession", value: { sessionId, archived } } }
    });
    await f.worktrees.initialize();
    const closeTerminal = vi.fn(async (_sessionId: string) => undefined);
    const services = await remoteLifecycleClient(f, token, closeTerminal);
    expect(f.workspaces.listRegistrations()).toContainEqual(expect.objectContaining({ id: binding.workspaceId, root: binding.path }));
    for (const call of Object.values(f.owner)) call.mockClear();
    f.registerRemote.mockClear();
    return { f, task, binding, owner, request, closeTerminal, ...services };
  }

  test("rejects a new Device peer worktree archive before cleanup and replays the original failed and pending Operations", async () => {
    const { f, task, owner, request, client, auth, host, hooks, closeTerminal } = await remoteArchiveFixture("device_peer");
    const before = f.store.getSession(task.id);
    const registrations = f.workspaces.listRegistrations();
    const prepare = vi.spyOn(f.store, "prepareSessionLifecycleCleanup");
    const retiring = vi.spyOn(host, "prepareSessionLifecycleClose");
    const close = vi.spyOn(host, "closeIfActive");
    const archive = vi.spyOn(f.worktrees, "archive");
    const denied = request("denied-peer-archive");
    const reason = { code: "PEER_WORKTREE_ARCHIVE_UNAVAILABLE", phase: "admission", retryable: false,
      message: "Archiving an active worktree on a paired device is not supported." };
    await expect(client.submitOperation(denied, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: reason.message });
    const failure = f.store.getOperation(denied.operationId);
    expect(failure).toMatchObject({ status: "failed", kind: "archiveSession", connectionId: owner.id,
      bodyHash: operationBodyHash(denied.mutation!), error: { ...reason, stateMayHaveChanged: false } });
    const replay = (await client.submitOperation(denied, auth)).operation;
    expect(replay).toMatchObject({ operationId: denied.operationId, connectionId: owner.id, state: contract.OperationState.FAILED,
      requestSha256Hex: failure.bodyHash.replace(/^sha256:/u, ""),
      error: { ...reason, queueImpact: contract.StateImpact.UNCHANGED, workspaceImpact: contract.StateImpact.UNCHANGED,
        nativeSessionImpact: contract.StateImpact.UNCHANGED } });
    expect((await client.getOperation({ operationId: denied.operationId }, auth)).operation).toEqual(replay);
    await expect(client.submitOperation(request(denied.operationId, task.id, false), auth)).rejects.toMatchObject({ code: Code.AlreadyExists });
    const other = f.store.createConnection({ id: "other-peer-connection", name: "Other", authKeyDigest: digestAuthKey("other-peer-key") });
    await expect(client.submitOperation({ ...denied, connectionId: other.id }, { headers: { authorization: "Bearer other-peer-key" } }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(f.store.getOperation(denied.operationId)).toEqual(failure);
    expect(prepare).not.toHaveBeenCalled();
    expect(f.store.findSessionLifecycleCleanup(denied.operationId)).toBeUndefined();
    expect(f.store.getSession(task.id)).toEqual(before);

    // An older version may already have handed this checkout to its own cleanup.
    const original = request("existing-peer-archive");
    const { operation } = f.store.claimAuthorizedDeferredEffectOperation(owner.id, owner.authKeyDigest, {
      id: original.operationId, kind: "archiveSession", body: original.mutation!
    });
    const pending = f.store.prepareSessionLifecycleCleanup({
      operationId: original.operationId, sessionId: task.id, disposition: "archive", releaseWorktree: true
    });
    expect((await client.submitOperation(original, auth)).operation?.state).toBe(contract.OperationState.RUNNING);
    expect(f.store.getOperation(original.operationId)).toEqual(operation);
    expect(f.store.findPendingSessionLifecycleCleanup(task.id)).toEqual(pending);
    expect(prepare).toHaveBeenCalledOnce();
    for (const call of [retiring, close, closeTerminal, archive, f.registerRemote, hooks.publishSessionLifecycle, ...Object.values(f.owner)]) {
      expect(call).not.toHaveBeenCalled();
    }
    expect(f.workspaces.listRegistrations()).toEqual(registrations);
  });

  test("keeps Device peer metadata-only archive, success replay and unarchive available", async () => {
    const { f, task, binding, request, client, auth, closeTerminal } = await remoteArchiveFixture("device_peer");
    const ordinary = request("peer-without-checkout", "source");
    expect((await client.submitOperation(ordinary, auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    const success = f.store.getOperation(ordinary.operationId);
    expect(f.store.getSessionLifecycleCleanup(ordinary.operationId)).toMatchObject({ state: "completed", releaseWorktree: false });
    expect(f.store.getSession("source").descriptor.archived).toBe(true);
    expect((await client.submitOperation(request("restore-peer-source", "source", false), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect((await client.submitOperation(ordinary, auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(f.store.getOperation(ordinary.operationId)).toEqual(success);
    expect(f.store.getSession("source").descriptor.archived).toBe(false);
    expect(closeTerminal).toHaveBeenCalledExactlyOnceWith("source");

    f.store.updateSession(task.id, { archived: true });
    expect((await client.submitOperation(request("restore-peer-metadata", task.id, false), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: false, worktree: binding });
    for (const call of Object.values(f.owner)) expect(call).not.toHaveBeenCalled();
    expect(f.registerRemote).not.toHaveBeenCalled();
  });

  test("still archives an active SSH checkout through its own verification and cleanup", async () => {
    const { f, task, binding, request, client, auth, closeTerminal } = await remoteArchiveFixture("ssh");
    const original = request("ordinary-ssh-archive");
    expect((await client.submitOperation(original, auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(closeTerminal).toHaveBeenCalledExactlyOnceWith(task.id);
    expect(f.owner.assertExact).toHaveBeenCalledExactlyOnceWith(task.id, binding);
    expect(f.owner.releaseExact).not.toHaveBeenCalled();
    expect(f.store.getSessionLifecycleCleanup(original.operationId)).toMatchObject({ state: "completed", releaseWorktree: true });
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: true, worktree: { leaseId: binding.leaseId, state: "preserved" } });
  });

  test("rechecks the original SSH lease on explicit unarchive after the workspace activation outlives its Operation", async () => {
    const { f, task, active, operationId, archive, original, interrupted, request, client, auth } = await interruptedSshFixture();
    f.owner.assertExact.mockRejectedValueOnce(new Error("The original SSH lease no longer matches."));
    const denied = request("recheck-mismatched-ssh-lease");
    expect((await client.submitOperation(denied, auth)).operation?.state).toBe(contract.OperationState.FAILED);
    expect(f.owner.assertExact).toHaveBeenCalledWith(task.id, active, undefined);
    expect(f.registerRemote).not.toHaveBeenCalled();
    expect(f.workspaces.listRegistrations()).toEqual([]);
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: true, binding: task.binding, worktree: active });
    expect(f.store.listRuns({ sessionId: task.id })).toHaveLength(0);

    expect((await client.submitOperation(request("recheck-confirmed-ssh-lease"), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: false, binding: task.binding, worktree: active });
    expect(f.registerRemote).toHaveBeenCalledOnce();
    expect(f.store.getOperation(original.operationId)).toEqual(interrupted);
    expect(f.store.getSessionLifecycleCleanup(operationId)).toEqual(archive);
    f.store.updateSession("source", { archived: true });
    expect((await client.submitOperation(request("restore-without-worktree", "source"), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(f.owner.assertExact).toHaveBeenCalledTimes(2);
    expect(f.owner.derive).not.toHaveBeenCalled();
    expect(f.owner.releaseExact).not.toHaveBeenCalled();
  });

  test.each(["exact", "mismatch", "binding changed", "revoked", "invalid before hook", "invalid after hook"] as const)(
    "guards sendInput after an interrupted SSH unarchive without registering the checkout: %s", async boundary => {
      const { f, task, active, operationId, archive, original, interrupted, owner, host, client, auth, hooks } = await interruptedSshFixture();
      f.store.upsertBackend({ ...f.store.getBackend(task.backendId).descriptor,
        capabilities: new Map([["input.text", { key: "input.text", supported: true }]]) });
      const drain = vi.spyOn(host, "drainQueuedInput").mockImplementation(() => undefined);
      // Real SSH tasks are ineligible for local hooks. Exercise the ordering
      // defensively in two cases without changing the product's eligibility.
      const withHook = boundary === "invalid before hook" || boundary === "invalid after hook";
      if (withHook) vi.spyOn(host, "extensionMessageHookTarget").mockReturnValue(task.targetId);
      const send = create(contract.SubmitOperationRequestSchema, {
        operationId: "send-after-interrupted-ssh-restore", connectionId: owner.id,
        mutation: { preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: task.id }, expectedGeneration: 1n }],
          payload: { case: "sendInput", value: { sessionId: task.id, deliveryMode: contract.QueueDeliveryMode.PROMPT,
            input: { parts: [{ content: { case: "text", value: "Continue once" } }] } } } }
      });
      let claimed: unknown;
      let current = active;
      f.owner.assertExact.mockImplementationOnce(async () => {
        claimed = f.store.getOperation(send.operationId);
        if (boundary === "mismatch" || boundary === "invalid before hook") throw new Error("The SSH lease no longer matches.");
        // A worktree receipt can change independently of the Session generation.
        if (boundary === "binding changed") current = f.store.updateSessionWorktreeState(task.id, "active", active.updatedAt + 1);
        if (boundary === "revoked") f.store.revokeConnection(owner.id);
        return undefined;
      });
      if (boundary === "invalid after hook") f.owner.assertExact.mockRejectedValueOnce(new Error("The SSH lease changed during the hook."));
      const result = await client.submitOperation(send, auth);
      const accepted = boundary === "exact";
      expect(claimed).toMatchObject({ id: send.operationId, kind: "sendInput", connectionId: owner.id, status: "started" });
      expect(result.operation?.state).toBe(accepted ? contract.OperationState.SUCCEEDED : contract.OperationState.FAILED);
      if (boundary === "revoked") {
        await expect(client.submitOperation(send, auth)).rejects.toMatchObject({ code: Code.Unauthenticated });
      } else {
        expect(await client.submitOperation(send, auth)).toEqual(result);
      }
      expect(hooks.hasMessageHook).toHaveBeenCalledTimes(withHook ? 1 : 0);
      expect(hooks.screenMessage).toHaveBeenCalledTimes(boundary === "invalid after hook" ? 1 : 0);
      expect(f.owner.assertExact).toHaveBeenCalledTimes(boundary === "invalid after hook" ? 2 : 1);
      expect(f.owner.assertExact).toHaveBeenNthCalledWith(1, task.id, active);
      if (boundary === "invalid after hook") {
        const hookCall = hooks.screenMessage.mock.invocationCallOrder[0]!;
        expect(f.owner.assertExact.mock.invocationCallOrder[0]).toBeLessThan(hookCall);
        expect(f.owner.assertExact.mock.invocationCallOrder[1]).toBeGreaterThan(hookCall);
        expect(f.owner.assertExact).toHaveBeenNthCalledWith(2, task.id, active);
      }
      expect(f.registerRemote).not.toHaveBeenCalled();
      expect(f.workspaces.listRegistrations()).toEqual([]);
      expect(f.owner.derive).not.toHaveBeenCalled();
      expect(f.owner.releaseExact).not.toHaveBeenCalled();
      expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: !accepted, binding: task.binding, worktree: current });
      expect(f.store.listQueueItems({ sessionId: task.id }).map(item => item.operationId)).toEqual(accepted ? [send.operationId] : []);
      expect(f.store.listRuns({ sessionId: task.id })).toHaveLength(accepted ? 1 : 0);
      expect(drain).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(f.store.getOperation(original.operationId)).toEqual(interrupted);
      expect(f.store.getSessionLifecycleCleanup(operationId)).toEqual(archive);
    });

  test("settles only the original SSH deletion after the released binding survives a restart", async () => {
    const f = await remoteFixture();
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    const task = f.session("child", "native://child");
    f.store.createSession({ ...task, worktree: binding });
    await f.worktrees.initialize();
    const operationId = "delete-ssh-checkout";
    f.store.prepareSessionLifecycleCleanup({ operationId, sessionId: task.id, disposition: "delete", releaseWorktree: true });
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });
    await f.worktrees.release(task.id);
    expect(f.store.getSession(task.id).descriptor.worktree?.state).toBe("preserved");
    expect(f.store.getSessionLifecycleCleanup(operationId)).toMatchObject({ state: "pending", worktreeCompleted: false });

    await f.restart();
    expect(f.workspaces.listRegistrations()).toEqual([]);
    const preserved = f.store.getSession(task.id).descriptor.worktree!;
    await expect(f.worktrees.release(task.id, preserved)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(f.owner.assertReleased).not.toHaveBeenCalled();
    f.owner.assertReleased.mockRejectedValueOnce(new Error("The original released manifest is unavailable."));
    await expect(f.worktrees.release(task.id)).rejects.toThrow("The original released manifest is unavailable.");
    expect(f.store.getSession(task.id).descriptor.deletedAt).toBeUndefined();
    await f.worktrees.release(task.id);
    expect(f.owner.assertReleased).toHaveBeenLastCalledWith(task.id, { ...preserved, state: "active" });
    expect(f.owner.releaseExact).toHaveBeenCalledOnce();
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "worktree" });
    expect(f.store.finalizeSessionLifecycleCleanup({ operationId })).toMatchObject({ state: "completed" });
    expect(f.store.getSession(task.id).descriptor).toMatchObject({ archived: true, deletedAt: expect.any(Number), binding: task.binding });
  });

  test("requires a closed delete to release the SSH checkout retained by archive", async () => {
    const f = await remoteFixture();
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    const task = f.session("child", "native://child");
    f.store.createSession({ ...task, archived: true, worktree: { ...binding, state: "preserved" } });
    await f.worktrees.initialize();
    const operationId = "delete-archived-ssh-checkout";
    f.store.prepareSessionLifecycleCleanup({ operationId, sessionId: task.id, disposition: "delete", releaseWorktree: true });
    await expect(f.worktrees.release(task.id)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(f.owner.releaseExact).not.toHaveBeenCalled();
    f.store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });
    f.owner.releaseExact.mockResolvedValueOnce("preserved");
    await expect(f.worktrees.release(task.id)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(f.store.getSession(task.id).descriptor.worktree?.state).toBe("preserved");
    expect(f.store.getSessionLifecycleCleanup(operationId).worktreeCompleted).toBe(false);
    await expect(f.worktrees.release(task.id)).resolves.toBeUndefined();
    expect(f.owner.releaseExact).toHaveBeenLastCalledWith(task.id, binding);
    expect(f.owner.assertReleased).not.toHaveBeenCalled();
  });

  test("fences renamed-project reclamation to the same unadopted durable cleanup claim", async () => {
    const f = await remoteFixture("claude-agent-sdk-stdio");
    await f.worktrees.initialize();
    const connection = f.store.createConnection({ id: "reclaim-owner", name: "Owner", authKeyDigest: "reclaim-digest" });
    const claim = f.store.claimAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, {
      id: "reclaim-remote-checkout", kind: "clone_session", body: { sourceSessionId: "source" }
    });
    const source = f.store.getSession("source"), target = f.store.getTarget("remote-target");
    const prepared = f.store.prepareNativeSessionDerivation({ operationId: claim.operation.id, expectedBodyHash: claim.operation.bodyHash,
      sourceSessionId: "source", sourceBinding: source.descriptor.binding, sourceSessionRevision: source.revision, sessionId: "child",
      backendId: "remote-backend", backendInstanceGeneration: 0, targetId: "remote-target", targetRevision: target.revision,
      effectiveWorkspaceRoot: f.plan.path, remoteWorkspace: target.descriptor.remoteWorkspace, remoteWorktreePlan: f.plan });
    f.store.failEffectOperation(claim.operation.id, claim.operation.bodyHash, new Error("The original checkout reply was unavailable."));
    const pending = f.store.confirmUnstartedRemoteDerivationCleanup({ operationId: claim.operation.id, expectedRevision: prepared.revision });
    f.store.upsertTarget({ ...target.descriptor, displayName: "Renamed project" });
    expect(await f.worktrees.inspectPlannedRemoteDerivation(f.plan)).toEqual({ status: "active", lease: f.lease });
    const guard = f.owner.inspectExact.mock.calls.at(-1)?.[2];
    expect(guard).toEqual(expect.any(Function));
    expect(() => guard!()).not.toThrow();
    f.store.upsertBackend({ ...f.store.getBackend("remote-backend").descriptor, id: "other-backend", adapterKind: "fixture" });
    f.store.upsertTarget({ ...target.descriptor, backendId: "other-backend" });
    expect(() => guard!()).toThrow();
    f.store.upsertTarget(target.descriptor);
    expect(() => guard!()).not.toThrow();
    f.store.finishNativeSessionDerivationCleanup({ operationId: claim.operation.id, token: pending.cleanupToken!, outcome: "cleaned" });
    expect(() => guard!()).toThrow();
    await expect(f.worktrees.releasePlannedRemoteDerivation(f.plan, f.lease)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(f.owner.releaseExact).not.toHaveBeenCalled();
  });

  test("keeps a remote lease active in Store when startup inspection is unavailable and releases only exact ownership", async () => {
    const f = await remoteFixture();
    const binding = remoteBindingFromLease(f.plan.workspaceId, f.lease);
    f.store.createSession({ ...f.session("child", "native://child"), worktree: binding });
    f.owner.assertExact.mockRejectedValueOnce(new Error("Remote inspection is temporarily unavailable."));
    await f.worktrees.initialize();

    expect(f.store.getSession("child").descriptor.worktree?.state).toBe("active");
    expect(f.workspaces.listRegistrations()).toEqual([]);
    expect(f.worktrees.activeWorkspacePath("child", binding)).toBeUndefined();
    expect(await f.worktrees.assertActiveRemoteWorktree("child", binding)).toBe(f.plan.path);
    expect(f.workspaces.listRegistrations()).toContainEqual(expect.objectContaining({
      id: f.plan.workspaceId,
      root: f.plan.path,
      remote: {
        targetId: "remote-target",
        binding: { ...f.plan.remote.binding, workspaceRoot: f.plan.path }
      }
    }));
    expect(f.worktrees.effectiveTarget(f.store.getSession("child")).remoteWorkspace?.workspaceRoot)
      .toBe(f.plan.path);
    expect(await f.worktrees.previewRemoval("child")).toEqual({ hasWorktree: true, gitOperation: false, dirty: true });

    f.owner.releaseExact.mockResolvedValueOnce("preserved");
    await expect(f.worktrees.release("child", binding)).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(f.store.getSession("child").descriptor.worktree?.state).toBe("active");
    expect(f.workspaces.listRegistrations()).toHaveLength(1);
    await f.worktrees.release("child", binding);
    expect(f.store.getSession("child").descriptor.worktree?.state).toBe("preserved");
    expect(f.workspaces.listRegistrations()).toEqual([]);
  });

  test("requires a durable plan before remote checkout mutation and retains an exact unadopted lease", async () => {
    const f = await remoteFixture();
    await f.worktrees.initialize();
    expect(await f.worktrees.planRemoteDerivation({ sessionId: "child", sourceSessionId: "source" }))
      .toEqual(f.plan);
    await expect(f.worktrees.acquirePlannedRemoteDerivation(f.plan))
      .rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    expect(f.owner.derive).not.toHaveBeenCalled();

    const connection = f.store.createConnection({ id: "remote-device", name: "Remote device",
      authKeyDigest: "remote-digest" });
    const claim = f.store.claimAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, {
      id: "remote-derive", kind: "clone_session", body: { sourceSessionId: "source" }
    });
    if (!claim.claimed) throw new Error("Expected a fresh remote derivation claim.");
    f.store.prepareNativeSessionDerivation({
      operationId: claim.operation.id,
      expectedBodyHash: claim.operation.bodyHash,
      sourceSessionId: "source",
      sourceBinding: f.store.getSession("source").descriptor.binding,
      sourceSessionRevision: f.store.getSession("source").revision,
      sessionId: "child",
      backendId: "remote-backend",
      backendInstanceGeneration: 0,
      targetId: "remote-target",
      targetRevision: f.store.getTarget("remote-target").revision,
      effectiveWorkspaceRoot: f.plan.path,
      remoteWorkspace: f.store.getTarget("remote-target").descriptor.remoteWorkspace,
      remoteWorktreePlan: f.plan
    });

    const stopped = new AbortController();
    stopped.abort(new Error("Revoked checkout"));
    await expect(f.worktrees.acquirePlannedRemoteDerivation(f.plan, undefined, stopped.signal)).rejects.toThrow("Revoked checkout");
    expect(f.owner.derive).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    const binding = await f.worktrees.acquirePlannedRemoteDerivation(f.plan, undefined, signal);
    expect(f.owner.derive).toHaveBeenCalledWith(f.plan, signal, undefined);
    expect(binding).toEqual({
      ...remoteBindingFromLease(f.plan.workspaceId, f.lease),
      updatedAt: binding.updatedAt
    });
    expect(binding.updatedAt).toEqual(expect.any(Number));
    expect(f.workspaces.listRegistrations()).toContainEqual(expect.objectContaining({
      id: f.plan.workspaceId, root: f.plan.path,
      remote: {
        targetId: "remote-target",
        binding: { ...f.plan.remote.binding, workspaceRoot: f.plan.path }
      }
    }));
    expect(await f.worktrees.inspectPlannedRemoteDerivation(f.plan)).toEqual({ status: "active", lease: f.lease });
    f.owner.releaseExact.mockResolvedValueOnce("preserved");
    expect(await f.worktrees.releasePlannedRemoteDerivation(f.plan, f.lease)).toBe("preserved");
    expect(f.workspaces.listRegistrations()).toHaveLength(1);
    expect(await f.worktrees.releasePlannedRemoteDerivation(f.plan, f.lease)).toBe("released");
    expect(f.workspaces.listRegistrations()).toEqual([]);
    expect(f.store.findNativeSessionDerivation("remote-derive")?.remoteWorktreePlan).toEqual(f.plan);
  });
});

async function remoteFixture(adapterKind = "fixture", kind: "ssh" | "device_peer" = "ssh") {
  const root = await mkdtemp(join(tmpdir(), "joko-remote-worktree-coordinator-"));
  const databasePath = join(root, "store.db");
  const storageRoot = join(root, "local-checkouts");
  let store = new OperationalStore(databasePath);
  store.upsertBackend({ id: "remote-backend", adapterKind, displayName: "Remote",
    version: "1", instanceGeneration: 0, health: "healthy", installationState: "installed",
    authenticationState: "not_required", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  const endpoint = kind === "device_peer"
    ? { kind, controllerDeviceId: "controller", targetDeviceId: "peer" } as const
    : { kind, hostTargetId: "remote-target", hostId: "ssh" } as const;
  if (endpoint.kind === "device_peer") {
    store.createDevice({ id: endpoint.controllerDeviceId, defaultName: "Controller", kind: "desktop" });
    store.createDevice({ id: endpoint.targetDeviceId, defaultName: "Peer", kind: "desktop" });
    store.setDeviceRemoteControlEnabled(endpoint.targetDeviceId, true);
    store.setDeviceControlRelation({ controllerDeviceId: endpoint.controllerDeviceId,
      targetDeviceId: endpoint.targetDeviceId, outboundEnabled: true, inboundAllowed: true });
  }
  const remoteWorkspace = { ...endpoint, workspaceRoot: "/srv/project" };
  store.upsertTarget({ id: "remote-target", backendId: "remote-backend", displayName: "Remote project",
    workspaceRoot: join(root, "placeholder"), managed: true, trusted: true, remoteWorkspace });
  let executionIdentity = JSON.stringify(endpoint);
  if (endpoint.kind === "ssh") {
    let host = store.createRemoteHost({ ownerId: "owner", targetId: endpoint.hostTargetId, id: endpoint.hostId,
      hostname: "host.example.test", user: "builder", source: "manual" });
    host = store.pinRemoteHostTrust({ ownerId: host.ownerId, targetId: host.targetId, id: host.id,
      expectedRevision: host.revision, algorithm: "ssh-ed25519", fingerprint: `SHA256:${"A".repeat(43)}` });
    for (const state of ["connecting", "authenticating", "ready"] as const) {
      host = store.updateRemoteHostStatus({ ownerId: host.ownerId, targetId: host.targetId,
        id: host.id, expectedRevision: host.revision, state });
    }
    executionIdentity = JSON.stringify({
      ...endpoint, ownerId: host.ownerId, hostname: host.hostname, port: host.port, user: host.user,
      algorithm: host.trust!.algorithm, fingerprint: host.trust!.fingerprint
    });
  }
  const session = (id: string, opaqueRef: string): SessionDescriptor => ({
    id, backendId: "remote-backend", targetId: "remote-target", title: id,
    binding: { opaqueRef, nativeSessionId: id, generation: 0 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false,
    fastMode: false, remoteWorkspace, createdAt: 1, updatedAt: 1
  });
  store.createSession(session("source", "native://source"));
  const leaseId = "99999999-9999-4999-8999-999999999999";
  const manifestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const sourceCommit = "c".repeat(40);
  const authority = {
    targetId: "remote-target",
    binding: remoteWorkspace,
    executionIdentity,
    targetRevision: store.getTarget("remote-target").revision.toString(),
  };
  const plan: RemoteGitCheckoutPlan = {
    format: 1, leaseId, manifestId, sessionId: "child", sourceSessionId: "source",
    workspaceId: "worktree-child", sourceCwd: remoteWorkspace.workspaceRoot,
    sourceSnapshot: `sha256:${"f".repeat(64)}`,
    path: `/srv/joko/checkouts/${leaseId}`, repositoryRoot: "/srv/repository",
    branch: `joko/remote-${createHash("sha256").update("child").digest("hex").slice(0, 12)}-${leaseId.slice(0, 8)}`,
    sourceRef: sourceCommit, sourceCommit, sourceStrategy: "explicit", sourceRefreshed: false,
    storageRoot: "/srv/joko", authority, remote: { ...authority, manifestId }
  };
  const lease: RemoteGitCheckoutLease = {
    id: leaseId, sessionId: "child", path: plan.path, repositoryRoot: plan.repositoryRoot,
    branch: plan.branch, source: { ref: sourceCommit, commit: sourceCommit,
      strategy: "explicit", refreshed: false }, acquiredAt: 10, remote: plan.remote
  };
  const owner = {
    plan: vi.fn(async () => plan),
    derive: vi.fn(async () => lease),
    inspectExact: vi.fn(async (_plan: RemoteGitCheckoutPlan, _signal?: AbortSignal, _assertReclamationCurrent?: () => void) => ({ status: "active" as const, lease })),
    cleanupPending: vi.fn(async () => "released" as const),
    assertExact: vi.fn(async () => undefined),
    assertReleased: vi.fn(async () => undefined),
    releaseExact: vi.fn(async (): Promise<"released" | "preserved"> => "released")
  };
  const registerRemote = vi.fn(async (registration: WorkspaceRegistration) => registration);
  const delegate = {
    register: registerRemote,
    unregister: vi.fn(),
    close: async () => undefined
  } as unknown as RemoteWorkspaceDelegate;
  let workspaces = new WorkspaceService({ remoteDelegate: delegate });
  let worktrees = new SessionWorktreeCoordinator({ store, workspaces, remoteOwner: owner, storageRoot });
  const close = async () => {
    worktrees.dispose();
    await workspaces.close();
    store.close();
  };
  cleanups.push(async () => {
    await close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    get store() { return store; },
    get workspaces() { return workspaces; },
    get worktrees() { return worktrees; },
    root, owner, plan, lease, session, registerRemote,
    async restart() {
      await close();
      store = new OperationalStore(databasePath);
      workspaces = new WorkspaceService({ remoteDelegate: delegate });
      worktrees = new SessionWorktreeCoordinator({ store, workspaces, remoteOwner: owner, storageRoot });
      await worktrees.initialize();
    }
  };
}

class TargetCaptureAdapter extends FakeBackendAdapter {
  readonly sendRoots: string[] = [];
  readonly observedTrackedContents: string[] = [];
  readonly deriveRoots: string[] = [];
  readonly resumeRoots: string[] = [];
  readonly deleteRoots: string[] = [];
  failAfterClone = false;
  failDelete = false;

  constructor() {
    super({
      ...PI_LIKE_PROFILE,
      id: "worktree-lifecycle-adapter",
      capabilities: [
        ...PI_LIKE_PROFILE.capabilities,
        { key: "session.clone", supported: true },
        { key: "workspace.derive", supported: true }
      ]
    });
  }

  override async clone(context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionBinding> {
    this.deriveRoots.push(resolve(derivation.target.workspaceRoot));
    const binding = await super.clone(context, derivation);
    if (this.failAfterClone) throw new Error("The derived native binding failed validation.");
    return binding;
  }

  override async deleteSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    this.deleteRoots.push(resolve(context.target.workspaceRoot));
    await super.deleteSession(binding, context);
    if (this.failDelete) throw new Error("The detached native deletion outcome is unknown.");
  }

  override async resumeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    this.resumeRoots.push(resolve(context.target.workspaceRoot));
    return super.resumeSession(binding, context);
  }

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.sendRoots.push(resolve(context.target.workspaceRoot));
    this.observedTrackedContents.push(await readFile(join(context.target.workspaceRoot, "tracked.txt"), "utf8"));
    await super.send(input, context);
  }
}

async function createRepository(repositoryRoot: string): Promise<string> {
  await mkdir(repositoryRoot, { recursive: true });
  await git(repositoryRoot, ["init", "--initial-branch=main"]);
  await git(repositoryRoot, ["config", "user.name", "Joko Test"]);
  await git(repositoryRoot, ["config", "user.email", "test@invalid.example"]);
  await writeFile(join(repositoryRoot, "tracked.txt"), "initial\n", "utf8");
  await git(repositoryRoot, ["add", "."]);
  await git(repositoryRoot, ["commit", "-m", "initial"]);
  return resolve(repositoryRoot);
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of ["GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete environment[key];
  return new Promise<string>((resolveResult, reject) => {
    execFile("git", [...args], {
      cwd,
      encoding: "utf8",
      env: environment,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`Git fixture command failed: ${stderr.trim()}`, { cause: error }));
        return;
      }
      resolveResult(stdout);
    });
  });
}

async function eventually(assertion: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!assertion()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the lifecycle assertion.");
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}
