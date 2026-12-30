import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AdapterContext, CreateNativeSessionInput } from "@joko/core";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { WorktreeService, CollaborationService, CollaborationWorkerSourceKind as Kind } from "@joko/contracts";
import { createWorktreeConnectService } from "./worktree-connect-service.js";
import { createCollaborationConnectService } from "./collaboration-connect-service.js";
import { OperationalStore } from "@joko/store";
import { createSideChatWorkspaceReference, workerWorkspaceTarget } from "./collaboration-worker-workspace.js";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, expect, it } from "vitest";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { SessionHost } from "./session-host.js";
import { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { projectNativeHistory } from "./native-history.js";
import { WorkspaceService } from "./workspace-service.js";
import { mkdtemp } from "./test-paths.js";
import { assertWorkerSourcePreference, planWorkerWorkspace, prepareWorkerRuntimeWorkspace, readWorkerWorkspaceBinding, WORKER_WORKSPACE_PLAN_KEY } from "./collaboration-worker-workspace.js";

const execute = promisify(execFile), cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execute("git", ["-c", "commit.gpgSign=false", ...args], { cwd, windowsHide: true, encoding: "utf8" })).stdout.trim();
}
class WorkspaceAdapter extends FakeBackendAdapter {
  readonly directories: string[] = [];
  beforeCreate?: (context: AdapterContext) => void;
  override async createSession(input: CreateNativeSessionInput, context: AdapterContext) {
    this.directories.push(context.target.workspaceRoot); this.beforeCreate?.(context);
    return super.createSession(input, context);
  }
}
async function fixture(isolateLead = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-worker-project-"))), project = join(root, "project"), subproject = join(project, "packages", "app");
  await mkdir(subproject, { recursive: true });
  await git(project, "init", "-b", "main");
  await git(project, "config", "user.email", "worker@example.test"); await git(project, "config", "user.name", "Worker test");
  await git(project, "config", "core.autocrlf", "false");
  await writeFile(join(project, "root.txt"), "committed root\n"); await writeFile(join(subproject, "app.txt"), "committed app\n");
  await git(project, "add", "."); await git(project, "commit", "-m", "Initial project");
  const sourceCommit = await git(project, "rev-parse", "HEAD");
  const store = new OperationalStore(join(root, "store.db")), artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize();
  const workspaces = new WorkspaceService(), worktrees = new SessionWorktreeCoordinator({ store, workspaces, storageRoot: join(root, "worktrees") });
  const adapter = new WorkspaceAdapter(PI_LIKE_PROFILE), host = new SessionHost(store, artifacts, [adapter], { worktrees });
  await worktrees.initialize(); await host.initialize();
  await host.registerTarget({ id: "project", backendId: adapter.id, displayName: "Project", workspaceRoot: project, managed: false, trusted: true });
  await workspaces.register({ id: "project", root: project, displayName: "Project", trusted: true });
  const connection = store.createConnection({ id: "owner", name: "Owner", authKeyDigest: createHash("sha256").update("owner").digest("hex") });
  const leadId = (await host.createSession({ operationId: "lead", connection, targetId: "project", title: "Lead", permissionMode: "ask", planMode: false, fastMode: false,
    ...(isolateLead ? { worktree: { sourceRef: "refs/heads/main", refreshRemote: false } } : {}) })).value.sessionId;
  const manager = new CollaborationGoalManager({ store, sessionHost: host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
  await manager.initialize();
  const goal = manager.createGoal({ operationId: "goal", leadSessionId: leadId, expectedSessionGeneration: store.getSession(leadId).descriptor.binding.generation,
    title: "Project workers", objective: "Use the exact selected project." }).goal;
  const input = (operationId: string) => ({ operationId, goalId: goal.id, callerLeadSessionId: leadId,
    expectedGoalRevision: manager.getTree(goal.id).goal.revision, label: operationId, role: "developer", assignment: "",
    route: { targetId: "project", permissionMode: "ask" as const, planMode: false, fastMode: false } });
  cleanups.push(async () => { await manager.close(); await host.dispose().catch(() => {}); worktrees.dispose(); await workspaces.close();
    store.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, project, subproject, sourceCommit, store, adapter, host, manager, workspaces, worktrees, leadId, input };
}

it("keeps the original checkout alive through an exact side chat read-only workspace reference", async () => {
  const f = await fixture(true), source = f.store.getSession(f.leadId).descriptor;
  const projection = projectNativeHistory(source.id, source.binding.opaqueRef, { events: [{
    nativeEntryId: "completed-native", projectionKind: "message", contentIndex: 0,
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Completed reference" }] }
  }], activeEntryId: "completed-native" })[0]!;
  const event = f.store.appendEvent({ backendId: source.backendId, targetId: source.targetId, sessionId: source.id,
    generation: source.binding.generation, traceId: "completed-side-chat-anchor", ...projection });
  const origin = f.store.findVisibleSessionMessageOrigin({ sessionId: source.id, eventId: event.id, completedAssistantOnly: true });
  expect(origin).toBeDefined();
  const binding = createSideChatWorkspaceReference(f.store, source, "side-chat-child")!;
  const child = f.store.createSession({ ...source, id: "side-chat-child", worktree: undefined,
    binding: { opaqueRef: "readonly-side-chat-native", generation: 1 }, derivationOrigin: { kind: "fork", sideChat: true,
      sourceSessionId: source.id, sourceMessageId: origin!.messageId, sourceEventId: event.id } }).descriptor;
  await f.worktrees.registerWorkerWorkspace(binding, "Side chat", true);
  expect(workerWorkspaceTarget(f.store, child, f.store.getTarget("project").descriptor).workspaceRoot).toBe(source.worktree!.path);
  expect(child.worktree).toBeUndefined();
  await f.worktrees.release(source.id);
  expect(f.store.getSession(source.id).descriptor.worktree?.state).toBe("preserved");
  expect((await stat(binding.path)).isDirectory()).toBe(true);
  expect(readWorkerWorkspaceBinding(f.store, child.id)?.inheritedWorktreeLeaseId).toBe(source.worktree!.leaseId);
});

it("creates a worker in its approved subproject and replays only the original directory operation", async () => {
  const f = await fixture(), request = { ...f.input("subproject-worker"), workspace: { workingDirectory: f.subproject, createWorktree: false } };
  const result = await f.manager.createWorker(request), sessionId = result.worker.sessionId!;
  expect(f.adapter.directories.at(-1)).toBe(await realpath(f.subproject));
  const binding = readWorkerWorkspaceBinding(f.store, sessionId)!;
  expect(f.host.captureToolWorkspace({ sessionId, targetId: "project", generation: result.worker.sessionGeneration! }).root).toBe(binding.path);
  expect(result.tree.workers[0]?.workspace?.workingDirectory).toBe(binding.path);
  expect(f.workspaces.listRegistrations().find(row => row.id === binding.workspaceId)?.root).toBe(binding.path);
  expect((await f.manager.createWorker(request)).worker.sessionId).toBe(sessionId);
  expect(f.adapter.directories).toHaveLength(2);
  await expect(f.manager.createWorker({ ...request, workspace: { workingDirectory: f.project, createWorktree: false } })).rejects.toThrow("different collaboration input");
  const outside = join(f.root, "outside"); await mkdir(outside);
  await expect(f.manager.createWorker({ ...f.input("outside-worker"), workspace: { workingDirectory: outside, createWorktree: false } })).rejects.toThrow("trust this directory");
  expect(f.store.findOperation("outside-worker")).toBeUndefined();
});

it("projects its exact approved directory twice while rejecting a fresh project trust or root change", async () => {
  const f = await fixture(), result = await f.manager.createWorker({ ...f.input("projected-worker"),
    workspace: { workingDirectory: f.subproject, createWorktree: false } });
  const session = f.store.getSession(result.worker.sessionId!).descriptor, project = f.store.getTarget("project").descriptor;
  const projected = workerWorkspaceTarget(f.store, session, project);
  expect(workerWorkspaceTarget(f.store, session, projected)).toEqual(projected);
  expect(() => workerWorkspaceTarget(f.store, session, { ...projected, workspaceRoot: f.root })).toThrow("project is unavailable");
  try {
    f.store.upsertTarget({ ...project, trusted: false });
    expect(() => workerWorkspaceTarget(f.store, session, projected)).toThrow("project is unavailable");
    const replacement = join(f.root, "replacement"); await mkdir(replacement);
    f.store.upsertTarget({ ...project, workspaceRoot: replacement });
    expect(() => workerWorkspaceTarget(f.store, session, projected)).toThrow("project is unavailable");
  } finally { f.store.upsertTarget(project); }
});

it("keeps a Worker's selected project directory pinned when a directory link changes across restart", async () => {
  const f = await fixture(), target = f.store.getTarget("project").descriptor;
  const choice = join(f.project, "selected"), elsewhere = join(f.root, "elsewhere");
  await mkdir(elsewhere);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(f.subproject, choice, linkType);
  const plan = await planWorkerWorkspace({ store: f.store, target, request: { workingDirectory: choice, createWorktree: false } });
  if (!plan) throw new Error("Missing execution directory plan.");
  const opened = await f.host.createServiceSession({ operationId: "paired-directory", serviceKind: "collaboration", targetId: target.id,
    title: "Selected directory", permissionMode: "ask", fastMode: false, planMode: false, assertServiceScope: () => {},
    workerWorkspace: plan });
  const session = f.store.getSession(opened.value.sessionId);
  const binding = readWorkerWorkspaceBinding(f.store, session.descriptor.id)!;
  expect(f.adapter.directories.at(-1)).toBe(f.subproject);
  expect(binding).toMatchObject({ selectedDirectory: choice, path: f.subproject });
  await rename(choice, join(f.project, "original-link"));
  await symlink(elsewhere, choice, linkType);
  expect(() => f.worktrees.effectiveTarget(session)).toThrow("worker project is unavailable");
  expect(() => createSideChatWorkspaceReference(f.store, session.descriptor, "child")).toThrow("source changed");
  const reopened = new WorkspaceService(), coordinator = new SessionWorktreeCoordinator({ store: f.store, workspaces: reopened, storageRoot: join(f.root, "worktrees") });
  try {
    await coordinator.initialize();
    expect(reopened.listRegistrations().some(entry => entry.id === binding.workspaceId)).toBe(false);
    await expect(reopened.list(binding.workspaceId)).rejects.toThrow("workspace directory changed");
    await expect(planWorkerWorkspace({ store: f.store, target, request: { workingDirectory: choice, createWorktree: false } })).rejects.toThrow("trust this directory");
    await rename(choice, join(f.project, "foreign-link"));
    await rename(join(f.project, "original-link"), choice);
    expect(reopened.listRegistrations().find(entry => entry.id === binding.workspaceId)?.root).toBe(f.subproject);
    expect((await reopened.list(binding.workspaceId)).map(entry => entry.name)).toContain("app.txt");
  } finally { coordinator.dispose(); await reopened.close(); }
});

it("retains an explicit execution root when a side chat shares the paired Worker's directory", async () => {
  const f = await fixture(), target = f.store.getTarget("project").descriptor;
  const plan = await planWorkerWorkspace({ store: f.store, target, request: { workingDirectory: f.project, createWorktree: false } });
  if (!plan) throw new Error("Missing execution directory plan.");
  const opened = await f.host.createServiceSession({ operationId: "paired-root", serviceKind: "collaboration", targetId: target.id,
    title: "Selected root", permissionMode: "ask", fastMode: false, planMode: false, assertServiceScope: () => {},
    workerWorkspace: { ...plan, pinProjectDirectory: true } });
  const source = f.store.getSession(opened.value.sessionId).descriptor;
  expect(createSideChatWorkspaceReference(f.store, source, "root-side-chat")).toMatchObject({
    path: f.project, selectedDirectory: f.project, inheritedSessionId: source.id, owner: "side_chat"
  });
});

it("pins an isolated worker's chosen revision, preserves the subproject and leaves dirty source files behind", { timeout: 30_000 }, async () => {
  const f = await fixture(); await writeFile(join(f.subproject, "uncommitted.txt"), "local changes");
  const result = await f.manager.createWorker({ ...f.input("isolated-worker"), workspace: { workingDirectory: f.subproject, createWorktree: true, sourceRef: "main" } });
  const worker = result.tree.workers[0]!, session = f.store.getSession(worker.sessionId!).descriptor;
  expect(session.worktree?.sourceCommit).toBe(f.sourceCommit);
  expect(worker.workspace?.workingDirectory).toBe(join(session.worktree!.path, "packages", "app"));
  expect(await readFile(join(worker.workspace!.workingDirectory, "app.txt"), "utf8")).toBe("committed app\n");
  await expect(stat(join(worker.workspace!.workingDirectory, "uncommitted.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(f.subproject, "uncommitted.txt"), "utf8")).toBe("local changes");
  const plan = f.store.findSetting("service", worker.id, WORKER_WORKSPACE_PLAN_KEY)?.value;
  expect(plan).toMatchObject({ sourceRef: "main", sourceCommit: f.sourceCommit, createWorktree: true });
  expect(f.host.captureToolWorkspace({ sessionId: session.id, targetId: "project", generation: session.binding.generation }).root).toBe(worker.workspace?.workingDirectory);
  await expect(f.manager.createWorker({ ...f.input("invalid-source"), workspace: { createWorktree: true, sourceRef: "missing-branch" } })).rejects.toThrow("source revision");
  expect(f.store.findOperation("invalid-source")).toBeUndefined();
});

it("inherits the lead's real checkout and retains its lease while a worker still owns that directory", { timeout: 30_000 }, async () => {
  const f = await fixture(true), source = f.store.getSession(f.leadId).descriptor.worktree!;
  const result = await f.manager.createWorker(f.input("inherited-worker")), worker = result.tree.workers[0]!;
  expect(worker.workspace?.workingDirectory).toBe(source.path);
  expect(f.store.getSession(worker.sessionId!).descriptor.worktree).toBeUndefined();
  await f.host.closeIfActive(f.leadId); await f.worktrees.release(f.leadId);
  expect(f.store.getSession(f.leadId).descriptor.worktree?.state).toBe("preserved");
  expect((await stat(source.path)).isDirectory()).toBe(true);
  expect(f.host.captureToolWorkspace({ sessionId: worker.sessionId!, targetId: "project", generation: worker.sessionGeneration! }).root).toBe(source.path);
  await f.host.closeIfActive(worker.sessionId!);
  f.worktrees.dispose();
  const restarted = new SessionWorktreeCoordinator({ store: f.store, workspaces: f.workspaces, storageRoot: join(f.root, "worktrees") });
  try {
    await restarted.initialize();
    expect((await stat(source.path)).isDirectory()).toBe(true);
    expect(restarted.effectiveTarget(f.store.getSession(worker.sessionId!)).workspaceRoot).toBe(source.path);
    f.store.updateSession(worker.sessionId!, { archived: true, deletedAt: Date.now() });
    restarted.unregisterWorkerWorkspace(worker.sessionId!);
    await restarted.release(f.leadId);
    await expect(stat(source.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { restarted.dispose(); }
});

it("keeps native creation with an unknown outcome fenced to the same worker and original project", async () => {
  const f = await fixture(); f.adapter.beforeCreate = () => { throw new Error("Native create reply lost."); };
  const request = { ...f.input("unknown-worker"), workspace: { workingDirectory: f.subproject, createWorktree: false } };
  await expect(f.manager.createWorker(request)).rejects.toBeDefined();
  const worker = f.store.listCollaborationWorkers()[0]!;
  expect(worker.status).toBe("dispatch_unknown");
  expect(f.store.getOperation(`session:${createHash("sha256").update(request.operationId).digest("hex")}`).status).toBe("started");
  expect((await f.manager.createWorker(request)).worker).toMatchObject({ id: worker.id, status: "dispatch_unknown" });
  expect(f.adapter.directories).toHaveLength(2);
});

it("does not widen a trusted subproject to its repository root when the chosen revision lacks that directory", async () => {
  const f = await fixture(), lead = f.store.getSession(f.leadId).descriptor;
  const target = f.store.upsertTarget({ ...f.store.getTarget("project").descriptor, id: "subproject", workspaceRoot: f.subproject }).descriptor;
  const plan = (await planWorkerWorkspace({ store: f.store, lead, target, request: { createWorktree: true } }))!;
  expect(plan.allowRootFallback).toBe(false);
  const emptyCheckout = join(f.root, "empty-checkout"); await mkdir(emptyCheckout);
  await expect(prepareWorkerRuntimeWorkspace(f.store, plan, "unadmitted", { path: emptyCheckout, workspaceId: "worker" })).rejects.toThrow("approved worker subproject");
});

it("rejects stale project authority and resolves a linked checkout's own HEAD before worktree allocation", { timeout: 30_000 }, async () => {
  const f = await fixture(), linked = join(f.root, "linked");
  await git(f.project, "worktree", "add", "-b", "linked-branch", linked, "main");
  await writeFile(join(linked, "branch.txt"), "linked checkout"); await git(linked, "add", "."); await git(linked, "commit", "-m", "Linked branch");
  const lead = f.store.getSession(f.leadId).descriptor, target = f.store.getTarget("project").descriptor;
  const plan = (await planWorkerWorkspace({ store: f.store, lead, target, request: { createWorktree: true },
    captureLead: () => ({ root: linked, remote: false, assertCurrent: () => {} }) }))!;
  expect(plan).toMatchObject({ directory: linked, worktreeRoot: await realpath(f.project), sourceCommit: await git(linked, "rev-parse", "HEAD") });
  f.store.upsertTarget({ ...target, trusted: false });
  await expect(prepareWorkerRuntimeWorkspace(f.store, plan, "not-admitted", { path: linked, workspaceId: "workspace" })).rejects.toThrow("project changed");
});

it("reviews and pins only the other repository’s remembered Worker source and rechecks it before admission", { timeout: 60_000 }, async () => {
  const f = await fixture(), { store } = f;
  const targetId = "other", other = join(f.root, targetId), sourceRef = "refs/heads/topic";
  await git(f.root, "clone", "--no-local", f.project, other);
  await git(other, "checkout", "-b", "topic");
  await writeFile(join(other, "topic.txt"), "remembered source");
  await git(other, "add", "topic.txt");
  await git(other, "-c", "user.name=Worker", "-c", "user.email=worker@example.test", "commit", "-m", "Worker topic");
  const sourceCommit = await git(other, "rev-parse", "HEAD");
  await git(other, "checkout", "main");
  await f.host.registerTarget({ id: targetId, backendId: f.adapter.id, displayName: "Other", workspaceRoot: other, managed: false, trusted: true });
  await f.workspaces.register({ id: targetId, root: other, displayName: "Other", trusted: true });
  const actor = { connectionId: "owner", authKeyDigest: createHash("sha256").update("owner").digest("hex") };
  const rpc = createRouterTransport(router => {
    router.service(WorktreeService, createWorktreeConnectService(f.worktrees, store, () => actor));
    router.service(CollaborationService, createCollaborationConnectService(f.manager, () => actor));
  });
  const prefs = createClient(WorktreeService, rpc), review = createClient(CollaborationService, rpc);
  const target = store.getTarget("project");
  const lead = { targetId: "project", backendId: f.adapter.id, expectedTargetRevision: { value: target.revision },
    expectedBackendGeneration: BigInt(store.getBackend(f.adapter.id).descriptor.instanceGeneration) };
  const workspace = { createWorktree: true };
  const preview = (ref?: string) => review.previewCollaborationWorkerProject({ lead, targetId, workspace: { ...workspace, sourceRef: ref } });
  const remember = async (id: string, ref?: string) => {
    const current = (await prefs.probeTargetWorktree({ targetId: id })).sourcePreference!;
    await prefs.setTargetWorktreeSourcePreference({ targetId: id, expectedRevision: current.revision, sourceRef: ref });
  };
  expect(await preview()).toMatchObject({ sourceKind: Kind.NO_PREFERENCE, sourceCommit: f.sourceCommit });
  await remember(targetId, sourceRef);
  const first = await preview();
  expect(first).toMatchObject({ sourceCommit, sourceRef, sourceKind: Kind.REMEMBERED });
  expect(await preview("main")).toMatchObject({ sourceCommit: f.sourceCommit, sourceRef: "main", sourceKind: Kind.EXPLICIT });
  await expect(preview("missing")).rejects.toBeDefined();
  const createWorker = (id: string, expectedProjectFingerprint = first.projectFingerprint) => {
    const input = f.input(id);
    return f.manager.createWorker({ ...input, route: { ...input.route, targetId }, workspace, expectedProjectFingerprint });
  };
  const candidate = (await planWorkerWorkspace({ store, lead: store.getSession(f.leadId).descriptor,
    target: store.getTarget(targetId).descriptor, request: workspace }))!;
  assertWorkerSourcePreference(store, candidate);
  await remember(targetId);
  expect(() => assertWorkerSourcePreference(store, candidate)).toThrow("Review the member again");
  await expect(createWorker("changed-source")).rejects.toThrow("Review the member again");
  expect(store.findOperation("changed-source")).toBeUndefined();
  await remember(targetId, sourceRef);
  const selected = (await preview()).projectFingerprint;
  expect(selected).not.toBe(first.projectFingerprint);
  const result = await createWorker("remembered-source", selected);
  const worker = result.tree.workers[0]!;
  expect(worker.workspace).toMatchObject({ sourceRef, sourceKind: "remembered" });
  expect(store.getSession(worker.sessionId!).descriptor.worktree?.sourceCommit).toBe(sourceCommit);
  expect(await readFile(join(worker.workspace!.workingDirectory, "topic.txt"), "utf8")).toBe("remembered source");
  await git(other, "branch", "-D", "topic");
  expect(await preview()).toMatchObject({ sourceRef: "refs/heads/main", sourceCommit: f.sourceCommit, sourceKind: Kind.UNAVAILABLE_PREFERENCE });
  expect(await git(other, "branch", "--show-current")).toBe("main");
  await git(other, "checkout", "--detach");
  expect(await preview()).toMatchObject({ sourceRef: f.sourceCommit, sourceCommit: f.sourceCommit, sourceKind: Kind.UNAVAILABLE_PREFERENCE });
  expect(store.getSession(worker.sessionId!).descriptor.worktree?.sourceCommit).toBe(sourceCommit);
  await git(f.project, "branch", "topic");
  await remember("project", sourceRef);
  const alias = store.upsertTarget({ ...target.descriptor, id: "alias", workspaceRoot: f.subproject }).descriptor;
  const same = await planWorkerWorkspace({ store, lead: store.getSession(f.leadId).descriptor, target: alias, request: workspace });
  expect(same).toMatchObject({ sourceRef: "refs/heads/main", sourceCommit: f.sourceCommit, sourceKind: "current" });
});
