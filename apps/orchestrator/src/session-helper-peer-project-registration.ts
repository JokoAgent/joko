import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  parseProjectRepository, TaskControlPeerProjectDraftSchema, TaskControlPeerRegistrationSchema,
  TaskControlPeerRegistrationReviewSchema, TaskControlPeerRegisteredProjectSchema,
  type ProjectRepository, type TaskControlPeerProjectDraft, type TaskControlPeerRegistration
} from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import { historyScopeDigest, type PeerHistoryAuthority } from "./history-operation-authority.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
import { reviewPeerProjectOperation, unpackProjectPatch, type PeerProjectSender } from "./session-helper-peer-project-edits.js";
import { peerReviews } from "./session-helper-peer-review.js";
import type { HelperProjectServices } from "./session-helper-project-changes.js";
import {
  captureProjectProfile, describeProjectChange, parseProjectChange, resumeProjectRefresh, reviewProjectProfile,
  saveProjectProfile, type SavedProjectProfile
} from "./session-helper-project-profile.js";
import { persistProjectRegistration, reviewProjectRegistration } from "./session-helper-project-registration.js";
import { localProjectKey, projectAddress, visibleProject } from "./session-helper-projects.js";
import { TaskControlError, type TaskChangeResult } from "./task-control-peer.js";
import { projectDraftDigest } from "./task-control-projects.js";

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "Review the original computer, project folder and Backend again.");
const invalid = () => new SessionHelperError("INVALID_ARGS", "Choose a project directory or a repository URL without credentials.");
const unknown = () => new TaskControlError("REMOTE_RESULT_UNKNOWN");
type Registered = { targetId: string; refresh?: string };
type Proof = { services: HelperProjectServices } & (
  { restore: true; review: Awaited<ReturnType<typeof reviewProjectProfile>> } |
  { restore: false; review: Awaited<ReturnType<typeof reviewProjectRegistration>>; repository?: ProjectRepository }
);
const reviews = peerReviews<Proof>(stale);

function destinationBackend(store: OperationalStore, draft: TaskControlPeerProjectDraft) {
  const available = store.listBackends().map(row => row.descriptor)
    .filter(row => row.adapterKind === draft.adapterKind && row.health !== "unavailable");
  const backend = available.find(row => row.id === draft.backendId) ?? (available.length === 1 ? available[0] : undefined);
  if (!backend) throw stale();
  return backend.id;
}

async function prepare(services: HelperProjectServices, draft: TaskControlPeerProjectDraft, check: () => void): Promise<Proof> {
  const { store, redact, registration } = services;
  const { workingDirectory: path, repositoryUrl, profile } = draft;
  if (!profile || profile.notificationsMuted !== undefined) throw invalid();
  const patch = unpackProjectPatch(profile);
  if (typeof patch.value !== "object") throw invalid();
  if (path !== undefined && store.listTargets().some(row => visibleProject(row, true)
    && localProjectKey(row.descriptor.workspaceRoot) === localProjectKey(path))) {
    if (repositoryUrl) throw stale();
    const project = captureProjectProfile(services, "local:" + path, true);
    const review = await reviewProjectProfile(services, project, patch, true);
    check();
    return { services, restore: true, review };
  }
  if (!registration) throw new SessionHelperError("HOST_NOT_READY", "Project registration is unavailable.");
  const repository = repositoryUrl ? parseProjectRepository(repositoryUrl) : undefined;
  if (repositoryUrl && (!repository || redact(repositoryUrl) !== repositoryUrl || containsRecognizedCredential(repositoryUrl))) throw invalid();
  const review = await reviewProjectRegistration(registration, {
    store, path, repository, profile: patch.value, name: profile.name, directories: services.directories?.manager, redact, check
  }, destinationBackend(store, draft));
  check();
  return { services, restore: false, review, ...(repository && { repository }) };
}

export async function receivePeerRegistration(services: HelperProjectServices, input: TaskControlPeerRegistration,
  authority: PeerHistoryAuthority, route: AbortSignal, active: AbortSignal): Promise<TaskChangeResult> {
  const { store } = services;
  const { phase, operationId, inputDigest } = input;
  const check = authority.assertCurrent;
  const id = "peer-project-register-" + historyScopeDigest([authority.id, operationId]);
  const operation = { id, kind: "peer_project_register", body: { owner: authority.id, inputDigest } };
  const existing = store.findOperation<Registered>(id);
  if (existing && (existing.kind !== operation.kind || existing.bodyHash !== operationBodyHash(operation.body))) {
    throw new SessionHelperError("REQUEST_CONFLICT", "The project registration has different inputs.");
  }
  const request = historyScopeDigest([id, inputDigest]);
  if (phase.case === "preview") {
    if (existing) throw stale();
    const proof = await prepare(services, phase.value, check);
    const workingDirectory = proof.restore ? proof.review.project.path : proof.review.path;
    const backendId = proof.restore ? proof.review.project.target.backendId : proof.review.backendId;
    const previous = proof.restore && proof.review.change.directories
      ? proof.review.rows.map(row => ({ path: services.redact(row.path), writable: row.access === "read_write" })) : [];
    check();
    const token = reviews.remember(route, request, proof);
    return { case: "registrationReview", value: create(TaskControlPeerRegistrationReviewSchema, {
      token, workingDirectory, backendId, previous, restore: proof.restore
    }) };
  }
  const present = async ({ targetId, refresh }: Registered): Promise<TaskChangeResult> => {
    check();
    const target = store.findTarget(targetId);
    if (!target || !visibleProject(target, true)) throw stale();
    const pending = refresh && await resumeProjectRefresh(services, refresh, id, check);
    check();
    return { case: "registeredProject", value: create(TaskControlPeerRegisteredProjectSchema, {
      workingDirectory: target.descriptor.workspaceRoot, runtimeRefreshPending: !!pending
    }) };
  };
  if (phase.case === "status") {
    if (existing?.status === "failed") throw stale();
    if (existing?.status !== "completed" || !existing.response) throw unknown();
    return present(existing.response);
  }
  if (phase.case !== "confirm" || existing) throw stale();
  const proof = reviews.consume(route, request, phase.value);
  if (proof.services !== services) throw stale();
  if (proof.restore) {
    const targetId = proof.review.project.target.id;
    return saveProjectProfile(services, proof.review, {
      id, active, check,
      execute: write => store.runOperation<SavedProjectProfile & Registered>(operation, () => ({ ...write(), targetId })),
      present: async ({ value }) => {
        if (!value.approved) throw stale();
        return present({ targetId, ...(value.refresh && { refresh: value.refresh }) });
      }
    });
  }
  const { registration, redact } = services;
  if (!registration) throw stale();
  const checkReviewed = () => { check(); proof.review.verify(); };
  checkReviewed();
  const claim = store.claimDeferredEffectOperation<Registered>(operation, checkReviewed);
  if (!claim.claimed) return present(claim.value);
  const completed = await persistProjectRegistration(registration, {
    store, redact, ...(proof.repository && { repository: proof.repository })
  }, proof.review, active, checkReviewed, write => store.completeDeferredEffectOperation<Registered>(
    id, claim.operation.bodyHash, transaction => ({ targetId: write(transaction) })
  ), error => store.failEffectOperation(id, claim.operation.bodyHash, error));
  return present(completed.value);
}

export async function sendPeerRegistration(sender: PeerProjectSender) {
  const { services, context, args, device, connection, active, check, invoke } = sender;
  const { store, approve, redact } = services;
  const { working_dir: path, repository_url: source, name, icon, directories } = args;
  if (path !== undefined) {
    if (typeof path !== "string" || path.length > 4090) throw invalid();
    projectAddress("local:" + path, redact, true);
  }
  const repository = typeof source === "string" ? parseProjectRepository(source) : undefined;
  if (source !== undefined && (typeof source !== "string" || !repository || containsRecognizedCredential(source)
    || containsRecognizedCredential(repository.url) || redact(repository.url) !== repository.url)) throw invalid();
  const profile = { ...(name !== undefined && { name }), ...(icon !== undefined && { icon }), ...(directories !== undefined && { directories }) };
  const change = Object.keys(profile).length
    ? await parseProjectChange("profile", profile, path ?? "", redact, true, false, true) : undefined;
  const backend = store.getBackend(store.getSession(context.sessionId).descriptor.backendId).descriptor;
  const publicIcon = change?.patch.projectIcon;
  const draft = create(TaskControlPeerProjectDraftSchema, {
    backendId: backend.id, adapterKind: backend.adapterKind,
    ...(path && { workingDirectory: path }), ...(repository && { repositoryUrl: repository.url }),
    profile: {
      ...(change?.name !== undefined && { name: change.name }), ...(publicIcon !== undefined && { icon: publicIcon }),
      ...(change?.directories && { directories: { entries: change.directories.map(row => ({ path: row.path, writable: row.access === "read_write" })) } })
    }
  });
  const inputDigest = projectDraftDigest(draft);
  const register = (operationId: string, phase: TaskControlPeerRegistration["phase"]) =>
    invoke({ case: "registration", value: create(TaskControlPeerRegistrationSchema, { operationId, inputDigest, phase }) });
  return reviewPeerProjectOperation(sender, "create_project", async operationId => {
    const reply = await register(operationId, { case: "preview", value: draft });
    if (reply.case !== "registrationReview") throw unknown();
    const { workingDirectory, token, restore, previous, backendId } = reply.value;
    if (redact(workingDirectory) !== workingDirectory || redact(backendId) !== backendId) throw invalid();
    const zh = persistedLocale(store) === "zh-CN";
    const location = [device, workingDirectory, backendId].join("\n");
    const ask = (title: string, summary: string, high: boolean) => approve({
      id: "helper-peer-project-create-" + randomUUID(), queueId: context.inputQueueItem!.id, connectionId: connection.id,
      generation: context.generation, tool: "create_project", assertCurrent: check, ...(high && { risk: "high" as const }), title, summary
    }, active);
    const title = repository ? zh ? "在配对电脑上克隆仓库？" : "Clone the repository on the paired computer?"
      : restore ? zh ? "恢复配对电脑上的项目？" : "Restore the project on the paired computer?"
      : path ? zh ? "在配对电脑上登记已有目录？" : "Register the existing directory on the paired computer?"
      : zh ? "在配对电脑上新建项目？" : "Create a project on the paired computer?";
    const summary = [
      change ? describeProjectChange(zh, location, { ...change, directories: undefined }, [], redact) : location,
      ...(repository ? [repository.url, zh ? "将使用配对电脑上的 Git 和已配置的仓库凭据下载文件。"
        : "Git will download files using that computer's configured repository credentials."] : []),
      restore ? zh ? "保留原信任设置。" : "Keep the existing trust setting."
        : zh ? "运行任务前仍须单独信任。" : "Running a task requires a separate trust decision."
    ].join("\n");
    if (!await ask(title, summary, !!repository)) return;
    check();
    if (change?.directories && (restore || change.directories.length)) {
      const detail = describeProjectChange(zh, location, change, previous.map(row => ({
        path: row.path, access: row.writable ? "read_write" : "read_only"
      })), redact);
      if (!await ask(zh ? "批准配对项目的附加目录？" : "Approve directories for the paired project?", detail, true)) return;
    }
    return { token, pathHash: operationBodyHash(workingDirectory) };
  }, async (operationId, id, token, pathHash) => {
    const reply = await register(operationId, token ? { case: "confirm", value: token } : { case: "status", value: true });
    if (reply.case !== "registeredProject" || operationBodyHash(reply.value.workingDirectory) !== pathHash) throw unknown();
    const working = reply.value.workingDirectory;
    return { approved: true, device, working_dir: working, project_path: working, project_key: "local:" + working,
      operation_id: id, replayed: !token, ...(reply.value.runtimeRefreshPending && { runtime_refresh_pending: true }) };
  });
}
