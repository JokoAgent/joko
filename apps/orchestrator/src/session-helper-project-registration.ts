import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { capabilityNames, supportedExtraDirectoryAccessModes, type ProjectRepository } from "@joko/contracts";
import { ProjectCloneError } from "@joko/worktree";
import { inspectProjectAllocation, withProjectAllocation } from "./project-allocation.js";
import type { TargetDescriptor } from "@joko/core";
import { operationBodyHash, type OperationalStore, type ConnectionRecord } from "@joko/store";
import type { ExtraDirectoryManager } from "./extra-directory-manager.js";
import { projectRootConflicts } from "./project-directory-review.js";
import { projectProfileMetadata } from "./project-profile.js";
import { describeProjectChange, parseProjectChange } from "./session-helper-project-profile.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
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
  const allocation = await inspectProjectAllocation(request, service.privateRoot).catch(error => {
    check();
    if (error instanceof ProjectCloneError && error.reason === "directory_not_empty") {
      throw new SessionHelperError("PRECONDITION_FAILED", "Choose an empty directory for cloning.");
    }
    throw changed();
  });
  const { path, original } = allocation;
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
  let registering = false;
  try {
    return await withProjectAllocation({ ...request, check: checkReviewed }, service.privateRoot, allocation, async verify => {
      await service.validate(target);
      verify();
      registering = true;
      await service.register({ id: workspaceId, displayName, root: path, trusted: false });
      const saved = store.completeAuthorizedDeferredEffectOperation<Receipt>(connection.id, connection.authKeyDigest,
        id, claim.operation.bodyHash, transaction => {
          verify();
          transaction.upsertTarget(target, projectProfileMetadata({ workspaceId }, profile.patch));
          grants?.commit(target.id, workspaceId);
          transaction.recordTargetCatalogChange();
          return { approved: true, working_dir: path, project_path: path, project_key: "local:" + path, device: "local" };
        });
      return result(saved.value, saved.replayed);
    });
  } catch (error) {
    if (registering) service.unregister(workspaceId);
    const failure = error instanceof ProjectCloneError
      ? new SessionHelperError("PRECONDITION_FAILED", error.message, { reason: error.reason, exitUnconfirmed: error.exitUnconfirmed })
      : changed();
    store.failEffectOperation(id, claim.operation.bodyHash, failure);
    if (request.signal.aborted) throw error;
    throw failure;
  }
}
