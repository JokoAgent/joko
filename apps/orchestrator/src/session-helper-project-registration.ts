import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { create } from "@bufbuild/protobuf";
import { capabilityNames, projectCreationFolder, supportedExtraDirectoryAccessModes, TaskControlPeerProjectQuerySchema,
  type ProjectRepository } from "@joko/contracts";
import { assertEmptyCloneDirectory, cloneProjectRepository, ProjectCloneError } from "@joko/worktree";
import type { TargetDescriptor } from "@joko/core";
import { operationBodyHash, type OperationalStore, type ConnectionRecord } from "@joko/store";
import type { ExtraDirectoryManager } from "./extra-directory-manager.js";
import { canonicalProjectDirectory, projectRootConflicts } from "./project-directory-review.js";
import { projectProfileMetadata } from "./project-profile.js";
import { describeProjectChange, parseProjectChange } from "./session-helper-project-profile.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
import { projectPage, visibleProject } from "./session-helper-projects.js";
import type { SessionHost } from "./session-host.js";

export interface ProjectRegistration {
  privateRoot: string | undefined;
  validate(target: TargetDescriptor): Promise<void>;
  register(workspace: { id: string; displayName: string; root: string; trusted: false }): Promise<unknown>;
  unregister(id: string): void;
}

interface Request {
  store: OperationalStore;
  connection: ConnectionRecord;
  input: { id: string; runId: string; attemptId: string };
  sessionId: string;
  generation: number;
  id: string;
  effectIdentity: string;
  name: string | undefined;
  path: string | undefined;
  repository?: ProjectRepository;
  profile: Readonly<Record<string, unknown>>;
  directories: ExtraDirectoryManager | undefined;
  check(): void;
  redact(text: string): string;
  approve: SessionHost["requestOwnerToolApproval"];
  signal: AbortSignal;
}

type Receipt = { approved: false } | { approved: true; working_dir: string; project_path: string; project_key: string; device: "local" };
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "Review the local directory and project list again.");
const within = (path: string, root: string) => {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
};

function available(request: Request, path: string, privateRoot: string | undefined) {
  if (!canonicalProjectDirectory(path, request.redact) || process.platform !== "win32" && path.includes("\\")
    || projectRootConflicts(request.store, privateRoot, [path])) throw changed();
  for (const row of request.store.listTargets()) {
    if (row.descriptor.remoteWorkspace) continue;
    const root = row.descriptor.workspaceRoot;
    if (relative(root, path) === "" || !visibleProject(row, true) && within(path, root)) throw changed();
  }
  for (const { descriptor } of request.store.listSessions({ includeArchived: true })) {
    if (descriptor.worktree && !descriptor.worktree.remote && within(path, descriptor.worktree.path)) throw changed();
  }
}

async function identity(path: string) {
  const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw changed();
    return undefined;
  });
  if (!entry) return undefined;
  if (!entry.isDirectory() || !entry.ino || await realpath(path).catch(() => undefined) !== path) throw changed();
  return [entry.dev, entry.ino, entry.birthtimeNs].join(":");
}

async function preview(request: Request, privateRoot: string | undefined) {
  if (request.path !== undefined) {
    available(request, request.path, privateRoot);
    const original = await identity(request.path);
    if (!original) throw changed();
    return { path: request.path, original, parent: undefined };
  }
  const page = await projectPage(request.store, create(TaskControlPeerProjectQuerySchema, { limit: 1 }), request.check);
  const parent = await identity(page.projectsRoot);
  if (!parent && !await identity(dirname(page.projectsRoot))) throw changed();
  const base = projectCreationFolder(request.name || request.repository?.name || "Project");
  for (let suffix = 1; suffix <= 1000; suffix++) {
    request.check();
    const tail = suffix === 1 ? "" : "-" + suffix;
    const path = join(page.projectsRoot, projectCreationFolder(base.slice(0, 80 - tail.length)) + tail);
    const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw changed();
      return false;
    });
    if (exists) continue;
    available(request, path, privateRoot);
    return { path, original: undefined, parent };
  }
  throw changed();
}

async function releaseEmptyDirectory(path: string, original: string | undefined) {
  if (original && await identity(path).catch(() => undefined) === original) await rmdir(path).catch(() => {});
}

/** The owner reviews the exact allocation. Replays never choose another suffix or reissue trust. */
export async function registerProject(service: ProjectRegistration, request: Request) {
  const { store, connection, check, sessionId, generation, id, effectIdentity, input, name, repository } = request;
  const operation = { id, kind: "register_project", body: { sessionId, generation, input, effectIdentity,
    ...(Object.hasOwn(request.profile, "icon") || Object.hasOwn(request.profile, "directories")
      ? { profileHash: operationBodyHash(request.profile) } : {}),
    ...(repository && { repositoryHash: operationBodyHash(repository) }),
    ...(name && { name }), ...(request.path && { path: request.path }) } };
  const result = (value: Receipt, replayed: boolean) => {
    if (!value.approved) throw new SessionHelperError("PERMISSION_DENIED", "The owner declined project registration.");
    return { ...value, operation_id: id, replayed };
  };
  if (store.findOperation(id)) {
    const replay = store.runAuthorizedOperation<Receipt>(connection.id, connection.authKeyDigest, operation, () => { throw changed(); });
    return result(replay.value, true);
  }
  check();
  const { path, original, parent } = await preview(request, service.privateRoot);
  if (repository && original) await assertEmptyCloneDirectory(path).catch(() => {
    throw new SessionHelperError("PRECONDITION_FAILED", "Choose an empty directory for cloning.");
  });
  const backendId = store.getSession(sessionId).descriptor.backendId;
  const displayName = name || basename(path);
  const profile = await parseProjectChange("profile", { name: displayName, ...request.profile }, path, request.redact, true);
  const extras = profile.directories ?? [];
  const checkChoices = () => {
    check();
    if (store.getSession(sessionId).descriptor.backendId !== backendId) throw changed();
    if (!extras.length) return;
    const modes = supportedExtraDirectoryAccessModes(store.getBackend(backendId).descriptor.capabilities.get(capabilityNames.workspaceExtraDirs));
    if (!request.directories || extras.some(row => !modes.includes(row.access))) {
      throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "The Backend cannot grant this type of directory access.");
    }
    if (projectRootConflicts(store, service.privateRoot, extras.map(row => row.path))) throw changed();
  };
  checkChoices();
  const grants = extras.length ? await request.directories!.prepareInitialProjectDirectories(path, extras, checkChoices)
    .catch(() => { checkChoices(); throw changed(); }) : undefined;
  const checkReviewed = () => {
    checkChoices();
    try { grants?.verify(); } catch { throw changed(); }
  };
  const zh = persistedLocale(store) === "zh-CN";
  checkReviewed();
  let approved = await request.approve({
    id: "helper-project-permission-" + randomUUID(), queueId: input.id, connectionId: connection.id, generation,
    tool: "create_project", assertCurrent: checkReviewed,
    ...(repository && { risk: "high" as const }),
    title: repository ? (zh ? "克隆仓库并登记为项目？" : "Clone the repository and register a project?")
      : original ? (zh ? "将已有目录登记为项目？" : "Register the existing directory as a project?")
      : (zh ? "新建项目目录？" : "Create a new project directory?"),
    summary: [describeProjectChange(zh, path, { ...profile, directories: undefined }, [], request.redact), backendId,
      ...(repository ? [repository.url, zh ? "将使用本机 Git 和已配置的仓库凭据下载文件。" :
        "Git will download files using the computer's configured repository credentials."] : []),
      zh ? "运行任务前仍须单独信任。" : "Running a task requires a separate trust decision."].join("\n")
  }, request.signal);
  if (approved && grants) {
    checkReviewed();
    approved = await request.approve({
      id: "helper-project-directories-" + randomUUID(), queueId: input.id, connectionId: connection.id, generation,
      tool: "create_project", risk: "high", assertCurrent: checkReviewed,
      title: zh ? "批准新项目的附加目录？" : "Approve additional directories for the new project?",
      summary: describeProjectChange(zh, path, profile, [], request.redact)
    }, request.signal);
  }
  check();
  if (!approved) {
    return result(store.runAuthorizedOperation<Receipt>(connection.id, connection.authKeyDigest, operation, () => ({ approved: false })).value, false);
  }
  const claim = store.claimAuthorizedDeferredEffectOperation<Receipt>(connection.id, connection.authKeyDigest, operation, checkReviewed);
  if (!claim.claimed) return result(claim.value, true);
  const workspaceId = "workspace-" + randomUUID();
  const target: TargetDescriptor = { id: "target-" + randomUUID(), backendId, displayName,
    workspaceRoot: path, managed: false, trusted: false };
  let owned: string | undefined, ownedParent: string | undefined, registering = false;
  try {
    checkReviewed();
    available(request, path, service.privateRoot);
    if (!original) {
      const root = dirname(path);
      if (await identity(root) !== parent) throw changed();
      if (!parent) {
        check();
        await mkdir(root);
        ownedParent = await identity(root);
        if (!ownedParent) throw changed();
      }
      check();
      await mkdir(path);
      owned = await identity(path);
      if (!owned) throw changed();
    }
    const reviewed = original ?? owned;
    if (await identity(path) !== reviewed) throw changed();
    checkReviewed();
    if (repository) {
      await cloneProjectRepository({ directory: path, url: repository.url, signal: request.signal, assertCurrent: () => {
        checkReviewed();
        available(request, path, service.privateRoot);
      } });
      if (await identity(path) !== reviewed) throw changed();
      checkReviewed();
      available(request, path, service.privateRoot);
    }
    await service.validate(target);
    checkReviewed();
    registering = true;
    await service.register({ id: workspaceId, displayName, root: path, trusted: false });
    if (await identity(path) !== reviewed) throw changed();
    check();
    const saved = store.completeAuthorizedDeferredEffectOperation<Receipt>(connection.id, connection.authKeyDigest,
      id, claim.operation.bodyHash, transaction => {
        checkReviewed();
        available(request, path, service.privateRoot);
        transaction.upsertTarget(target, projectProfileMetadata({ workspaceId }, profile.patch));
        grants?.commit(target.id, workspaceId);
        transaction.recordTargetCatalogChange();
        return { approved: true, working_dir: path, project_path: path, project_key: "local:" + path, device: "local" };
      });
    return result(saved.value, saved.replayed);
  } catch (error) {
    if (registering) service.unregister(workspaceId);
    if (!(error instanceof ProjectCloneError && error.exitUnconfirmed)) {
      await releaseEmptyDirectory(path, owned);
      await releaseEmptyDirectory(dirname(path), ownedParent);
    }
    const failure = error instanceof ProjectCloneError
      ? new SessionHelperError("PRECONDITION_FAILED", error.message, { reason: error.reason, exitUnconfirmed: error.exitUnconfirmed })
      : changed();
    store.failEffectOperation(id, claim.operation.bodyHash, failure);
    if (request.signal.aborted) throw error;
    throw failure;
  }
}
