import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { SessionDescriptor, TargetDescriptor } from "@joko/core";
import { AuthorizationError, StoreError, WORKER_WORKSPACE_BINDING_KEY, isTargetDeleted, operationBodyHash, readWorkerWorkspaceBinding,
  type WorkerWorkspaceBinding, type OperationalStore } from "@joko/store";
import { canRememberSource, repositoryPreference } from "./worktree-source-preference.js";
import { assertCanonicalDirectory, sameDirectory } from "./managed-workspace-trash.js";
import type { PairedWorkerProject } from "./paired-worker-execution.js";

export { WORKER_WORKSPACE_BINDING_KEY, readWorkerWorkspaceBinding, type WorkerWorkspaceBinding } from "@joko/store";

const execute = promisify(execFile);
export const WORKER_WORKSPACE_PLAN_KEY = "collaboration.worker-workspace-plan";

export interface WorkerWorkspaceRequest {
  readonly workingDirectory?: string;
  readonly createWorktree: boolean;
  readonly sourceRef?: string;
}
export type WorkerSourceKind = "explicit" | "current" | "remembered" | "noPreference" | "unavailablePreference";

export interface WorkerWorkspacePlan {
  readonly format: 1;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly projectRoot: string;
  readonly directory: string;
  readonly realDirectory: string;
  readonly reviewedDirectory?: Awaited<ReturnType<typeof assertCanonicalDirectory>>;
  readonly pinProjectDirectory?: true;
  readonly createWorktree: boolean;
  readonly worktreeRoot?: string;
  readonly relativeDirectory?: string;
  readonly allowRootFallback?: boolean;
  readonly sourceRef?: string;
  readonly sourceCommit?: string;
  readonly sourceKind?: WorkerSourceKind;
  readonly preferenceRevision?: string;
  readonly inherited?: { readonly sessionId: string; readonly generation: number; readonly worktreeLeaseId?: string };
}
export interface WorkerWorkspaceView {
  readonly workingDirectory: string;
  readonly worktreePath?: string;
  readonly sourceKind?: WorkerSourceKind;
  readonly sourceRef?: string;
}

/** Recheck the execution computer's own trusted project, never a Lead-side
 * approximation. Nothing outside the original root is a directory lookup. */
export async function reviewPairedWorkerDirectory(store: OperationalStore, project: PairedWorkerProject,
  workingDirectory: string, assertCurrent: () => void) {
  const unavailable = () => new AuthorizationError("The Worker directory is unavailable in this project.");
  const check = () => {
    assertCurrent();
    const target = store.getTarget(project.targetId);
    const backend = store.getBackend(project.backendId).descriptor;
    if (!target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)
      || target.revision.toString() !== project.targetRevision || target.descriptor.backendId !== project.backendId
      || backend.health === "unavailable" || backend.instanceGeneration !== project.backendGeneration) throw unavailable();
    return target.descriptor;
  };
  const target = check();
  if (!isAbsolute(workingDirectory) || workingDirectory.length > 4096 || /[\p{Cc}]/u.test(workingDirectory)
    || workingDirectory.split(/[\\/]/u).includes("..")) throw unavailable();
  const root = await realpath(target.workspaceRoot);
  const base = workerPathWithin(root, workingDirectory) ? root
    : workerPathWithin(target.workspaceRoot, workingDirectory) ? target.workspaceRoot : undefined;
  if (!base) throw unavailable();
  const components = relative(base, workingDirectory).split(sep).filter(Boolean);
  let directory = root;
  check();
  let identity = await assertCanonicalDirectory(root, "Worker project");
  for (const component of components) {
    check();
    directory = join(directory, component);
    identity = await assertCanonicalDirectory(directory, "Worker directory");
  }
  check();
  const plan = await planWorkerWorkspace({ store, target, request: { workingDirectory, createWorktree: false } });
  if (!plan || plan.projectRoot !== root || relative(directory, plan.realDirectory) !== ""
    || !sameDirectory(identity, await assertCanonicalDirectory(plan.realDirectory, "Worker directory"))) throw unavailable();
  check();
  const fingerprint = operationBodyHash({ version: 1, serverId: project.serverId, targetId: project.targetId,
    targetRevision: project.targetRevision, backendId: project.backendId, backendGeneration: project.backendGeneration,
    providerId: project.providerId, modelId: project.modelId, root, workingDirectory, canonical: plan.realDirectory, identity });
  return { fingerprint, plan: { ...plan, reviewedDirectory: identity } };
}

/** A project choice never grants execution outside an already trusted root.
 * Resolve the actual lead checkout before choosing the default Git revision. */
export async function planWorkerWorkspace(options: {
  readonly store: OperationalStore;
  readonly lead?: SessionDescriptor;
  readonly draftLeadTargetId?: string;
  readonly target: TargetDescriptor;
  readonly request?: WorkerWorkspaceRequest;
  readonly captureLead?: () => { readonly root: string; readonly remote: boolean; readonly assertCurrent: () => void };
  readonly signal?: AbortSignal;
}): Promise<WorkerWorkspacePlan | undefined> {
  const { store, lead, target, request } = options;
  options.signal?.throwIfAborted();
  if (lead?.remoteWorkspace !== undefined && request !== undefined) throw new StoreError("Worker project options require a local lead.");
  if (request === undefined && options.captureLead === undefined) return undefined;
  if (target.remoteWorkspace !== undefined) {
    if (request !== undefined) throw new StoreError("Worker project options require a local project.");
    return undefined;
  }
  if (!target.trusted) throw new AuthorizationError("The worker project must be trusted.");
  const revision = store.getTarget(target.id).revision.toString();
  const inherited = target.id === lead?.targetId ? options.captureLead?.() : undefined;
  if (inherited?.remote) throw new StoreError("A remote lead cannot select a local worker directory.");
  inherited?.assertCurrent();
  const projectRoot = await realpath(target.workspaceRoot);
  const directory = request?.workingDirectory ?? inherited?.root ?? target.workspaceRoot;
  if (!isAbsolute(directory) || directory.length > 32768 || /[\0\r\n]/u.test(directory)) {
    throw new StoreError("An absolute worker project directory is required.");
  }
  const realDirectory = await realpath(directory);
  if (!(await stat(realDirectory)).isDirectory()) throw new StoreError("The worker project is not a directory.");
  const inheritedRoot = inherited ? await realpath(inherited.root) : undefined;
  if (!workerPathWithin(projectRoot, realDirectory) && !(inheritedRoot && workerPathWithin(inheritedRoot, realDirectory))) {
    throw new AuthorizationError("Select and trust this directory as a project before creating a worker there.");
  }
  if (request?.sourceRef !== undefined && !request.createWorktree) throw new StoreError("A source revision requires a new worker worktree.");
  let worktree: Pick<WorkerWorkspacePlan, "worktreeRoot" | "relativeDirectory" | "allowRootFallback" | "sourceRef" | "sourceCommit" | "sourceKind" | "preferenceRevision"> = {};
  if (request?.createWorktree) {
    if (request.sourceRef !== undefined && (!request.sourceRef || request.sourceRef.length > 1024
      || request.sourceRef.startsWith("-") || /[\0-\x1f\x7f]/u.test(request.sourceRef))) {
      throw new StoreError("The worker worktree source must name an existing branch or commit.");
    }
    const checkoutRoot = await realpath(await git(realDirectory, ["rev-parse", "--show-toplevel"], true, options.signal));
    const listed = await git(realDirectory, ["worktree", "list", "--porcelain", "-z"], false, options.signal);
    const mainRoot = listed.split("\0").find(line => line.startsWith("worktree "))?.slice(9);
    if (!mainRoot || !workerPathWithin(checkoutRoot, realDirectory)) throw new StoreError("The worker checkout is unavailable.");
    const worktreeRoot = await realpath(mainRoot);
    const leadTargetId = lead?.targetId ?? options.draftLeadTargetId;
    const source = await workerSource(store, target.id, realDirectory, worktreeRoot, request.sourceRef, leadTargetId, options.signal);
    worktree = { worktreeRoot, relativeDirectory: relative(checkoutRoot, realDirectory),
      allowRootFallback: workerPathWithin(projectRoot, worktreeRoot), ...source };
  }
  inherited?.assertCurrent();
  options.signal?.throwIfAborted();
  const plan: WorkerWorkspacePlan = { format: 1, targetId: target.id, targetRevision: revision, projectRoot,
    directory, realDirectory, createWorktree: request?.createWorktree === true, ...worktree,
    ...(request?.createWorktree === true ? {} : { pinProjectDirectory: true as const }),
    ...(inherited === undefined || !lead ? {} : { inherited: { sessionId: lead.id, generation: lead.binding.generation,
      ...(lead.worktree === undefined ? {} : { worktreeLeaseId: lead.worktree.leaseId }) } }) };
  assertWorkerWorkspacePlan(store, plan);
  assertWorkerSourcePreference(store, plan);
  return plan;
}

// Determine the repository from Git, including linked checkouts and registered
// subdirectories. Project ids alone cannot distinguish another checkout from
// another repository. Never run Git in a remote or untrusted Lead directory.
async function sameLeadRepository(store: OperationalStore, leadTargetId: string, root: string, signal?: AbortSignal) {
  const lead = store.getTarget(leadTargetId);
  if (!lead.descriptor.trusted || lead.descriptor.remoteWorkspace || isTargetDeleted(lead)) {
    throw new AuthorizationError("The Lead project is unavailable.");
  }
  const cwd = await realpath(lead.descriptor.workspaceRoot);
  if (relative(cwd, root) === "") return true;
  const list = await git(cwd, ["worktree", "list", "--porcelain", "-z"], false, signal, 128);
  const primary = list.split("\0").find(line => line.startsWith("worktree "))?.slice(9);
  return !!primary && relative(await realpath(primary), root) === "";
}

async function workerSource(store: OperationalStore, targetId: string, directory: string, root: string,
  explicit: string | undefined, leadTargetId?: string, signal?: AbortSignal) {
  const pin = (ref: string, optional = false) => git(directory,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"], true, signal, optional ? 1 : undefined);
  const target = store.getTarget(targetId);
  let sourceKind: WorkerSourceKind = explicit ? "explicit" : "current";
  let sourceRef = explicit, sourceCommit: string | undefined, preferenceRevision: string | undefined;
  if (!explicit && leadTargetId && canRememberSource(target) && !await sameLeadRepository(store, leadTargetId, root, signal)) {
    const { preference } = repositoryPreference(store, target, root);
    preferenceRevision = preference.revision;
    sourceKind = "noPreference";
    if (preference.sourceRef) {
      sourceCommit = await pin(preference.sourceRef, true);
      sourceKind = sourceCommit ? "remembered" : "unavailablePreference";
      if (sourceCommit) sourceRef = preference.sourceRef;
    }
  }
  if (!sourceRef) {
    const branch = await git(directory, ["symbolic-ref", "--quiet", "HEAD"], true, signal, 1);
    sourceRef = branch || await pin("HEAD");
  }
  if (!sourceCommit) sourceCommit = await pin(sourceRef);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sourceCommit)) throw new StoreError("The worker worktree source is unavailable.");
  return { sourceRef, sourceCommit, sourceKind, ...(preferenceRevision && { preferenceRevision }) };
}

// Check this at admission only. A reserved worker owns its pinned commit,
// including on crash recovery after a later preference change.
export function assertWorkerSourcePreference(store: OperationalStore, plan: WorkerWorkspacePlan): void {
  if (!plan.preferenceRevision) return;
  const target = store.getTarget(plan.targetId);
  if (!plan.worktreeRoot || !canRememberSource(target)
    || repositoryPreference(store, target, plan.worktreeRoot).preference.revision !== plan.preferenceRevision) {
    throw new AuthorizationError("The Worker project source changed. Review the member again.");
  }
}

export function assertWorkerWorkspacePlan(store: OperationalStore, plan: WorkerWorkspacePlan): void {
  const target = store.getTarget(plan.targetId);
  if (plan.format !== 1 || !target.descriptor.trusted || target.descriptor.remoteWorkspace !== undefined
    || target.revision.toString() !== plan.targetRevision || !isAbsolute(plan.projectRoot) || !isAbsolute(plan.realDirectory)) {
    throw new AuthorizationError("The selected worker project changed.");
  }
  if (plan.inherited) {
    const source = store.getSession(plan.inherited.sessionId).descriptor;
    if (source.targetId !== plan.targetId || source.binding.generation !== plan.inherited.generation || source.archived || source.deletedAt !== undefined
      || source.worktree?.leaseId !== plan.inherited.worktreeLeaseId) throw new AuthorizationError("The lead workspace changed.");
  }
}

export async function prepareWorkerRuntimeWorkspace(store: OperationalStore, plan: WorkerWorkspacePlan, sessionId: string, worktree?: { readonly path: string; readonly workspaceId: string }): Promise<WorkerWorkspaceBinding> {
  assertWorkerWorkspacePlan(store, plan);
  if (await realpath(plan.directory) !== plan.realDirectory || await realpath(store.getTarget(plan.targetId).descriptor.workspaceRoot) !== plan.projectRoot
    || plan.reviewedDirectory && !sameDirectory(plan.reviewedDirectory, await assertCanonicalDirectory(plan.realDirectory, "Worker directory"))) {
    throw new AuthorizationError("The worker project directory changed.");
  }
  let path = plan.realDirectory;
  if (plan.createWorktree) {
    if (!worktree) throw new StoreError("The worker worktree was not created.");
    const root = await realpath(worktree.path);
    path = root;
    if (plan.relativeDirectory) {
      let selected = false;
      try {
        const directory = resolve(root, plan.relativeDirectory), subproject = await realpath(directory);
        if (workerPathWithin(root, subproject) && (plan.allowRootFallback || subproject === directory)
          && (await stat(subproject)).isDirectory()) { path = subproject; selected = true; }
      } catch { /* The selected revision may not contain this subproject. */ }
      if (!selected && !plan.allowRootFallback) throw new AuthorizationError("This source revision does not contain the approved worker subproject.");
    }
  }
  assertWorkerWorkspacePlan(store, plan);
  return { format: 1, targetId: plan.targetId, workspaceId: worktree?.workspaceId ?? `workspace-worker-${sessionId}`, path, projectRoot: plan.projectRoot,
    targetRoot: store.getTarget(plan.targetId).descriptor.workspaceRoot,
    ...(plan.pinProjectDirectory && { selectedDirectory: plan.directory }),
    ...(!plan.createWorktree && plan.inherited ? { inheritedSessionId: plan.inherited.sessionId,
      ...(plan.inherited.worktreeLeaseId === undefined ? {} : { inheritedWorktreeLeaseId: plan.inherited.worktreeLeaseId }) } : {}) };
}


/** Call inside the original deferred Product adoption transaction. This is a
 * read-only reference to an existing checkout, never another writable lease. */
export function createSideChatWorkspaceReference(store: OperationalStore, source: SessionDescriptor,
  childSessionId: string): WorkerWorkspaceBinding | undefined {
  const current = store.getSession(source.id).descriptor;
  const target = store.getTarget(current.targetId).descriptor;
  if (current.archived || current.deletedAt !== undefined || !target.trusted || target.remoteWorkspace !== undefined
    || current.binding.opaqueRef !== source.binding.opaqueRef || current.binding.generation !== source.binding.generation
    || current.binding.nativeSessionId !== source.binding.nativeSessionId) throw new AuthorizationError("The side chat workspace source changed.");
  const inherited = readWorkerWorkspaceBinding(store, current.id);
  if (inherited && !workerDirectoryCurrent(inherited)) throw new AuthorizationError("The side chat workspace source changed.");
  const worktree = current.worktree;
  if (worktree?.remote !== undefined || worktree !== undefined && worktree.state !== "active") {
    throw new AuthorizationError("The side chat checkout is unavailable.");
  }
  const path = inherited?.path ?? worktree?.path;
  if (path === undefined || path === target.workspaceRoot && inherited?.selectedDirectory === undefined) return undefined;
  const binding: WorkerWorkspaceBinding = { format: 1, owner: "side_chat", targetId: target.id,
    workspaceId: `side-chat-${childSessionId}`, path, projectRoot: inherited?.projectRoot ?? target.workspaceRoot, targetRoot: target.workspaceRoot,
    ...(inherited?.selectedDirectory && { selectedDirectory: inherited.selectedDirectory }),
    inheritedSessionId: source.id,
    ...(worktree === undefined ? inherited?.inheritedWorktreeLeaseId === undefined ? {}
      : { inheritedWorktreeLeaseId: inherited.inheritedWorktreeLeaseId } : { inheritedWorktreeLeaseId: worktree.leaseId }) };
  store.setSetting("service", childSessionId, WORKER_WORKSPACE_BINDING_KEY, binding);
  return binding;
}


export function workerWorkspaceTarget(store: Pick<OperationalStore, "findSetting" | "findSession" | "getTarget">,
  session: SessionDescriptor, target: TargetDescriptor): TargetDescriptor {
  const binding = readWorkerWorkspaceBinding(store, session.id);
  if (!binding) return target;
  const project = store.getTarget(session.targetId).descriptor;
  if (!workerDirectoryCurrent(binding) || binding.targetId !== session.targetId || target.id !== project.id || !target.trusted || !project.trusted
    || target.remoteWorkspace !== undefined || project.remoteWorkspace !== undefined || project.workspaceRoot !== binding.targetRoot
    || target.workspaceRoot !== binding.targetRoot && target.workspaceRoot !== binding.path && target.workspaceRoot !== session.worktree?.path) {
    throw new AuthorizationError("The worker project is unavailable.");
  }
  if (binding.inheritedWorktreeLeaseId) {
    const checkout = binding.inheritedSessionId ? store.findSession(binding.inheritedSessionId)?.descriptor.worktree : undefined;
    if (!checkout || checkout.leaseId !== binding.inheritedWorktreeLeaseId || !workerPathWithin(checkout.path, binding.path)) {
      throw new AuthorizationError("The inherited worker checkout is unavailable.");
    }
  }
  return { ...target, workspaceRoot: binding.path };
}

export function workerDirectoryCurrent(binding: WorkerWorkspaceBinding): boolean {
  try {
    if (realpathSync.native(binding.path) !== binding.path || !statSync(binding.path).isDirectory()) return false;
    return binding.selectedDirectory === undefined || realpathSync.native(binding.targetRoot) === binding.projectRoot
      && realpathSync.native(binding.selectedDirectory) === binding.path
      && (binding.inheritedWorktreeLeaseId !== undefined || workerPathWithin(binding.projectRoot, binding.path));
  } catch { return false; }
}

export function workerPathWithin(root: string, path: string): boolean {
  const key = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
  const offset = relative(key(root), key(path));
  return offset === "" || offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

async function git(cwd: string, args: readonly string[], trim = true, signal?: AbortSignal, missingExit?: number): Promise<string> {
  try {
    const { stdout } = await execute("git", [...args], { cwd, timeout: 5_000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8", ...(signal ? { signal } : {}) });
    return trim ? stdout.replace(/[\r\n]+$/u, "") : stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (missingExit !== undefined && (error as { code?: number }).code === missingExit) return "";
    throw new StoreError("The worker Git project or source revision is unavailable.");
  }
}
