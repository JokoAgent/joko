import { isAbsolute } from "node:path";
import { toBinary } from "@bufbuild/protobuf";
import { TaskControlPeerNewTaskSchema, type TaskControlPeerNewTask } from "@joko/contracts";
import { isTargetDeleted, type OperationalStore } from "@joko/store";
import { historyScopeDigest } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import type { HelperModelCatalog } from "./session-helper-models.js";
import type { HelperModelFacts } from "./session-helper-model-directory.js";
import { provisionPeerDialogue, type PeerDialogues } from "./session-helper-peer-dialogue.js";
import { serviceSessionIdForOperation, type CreateServiceSessionInput, type SessionHost } from "./session-host.js";
import { validNewTask } from "./task-control-models.js";

export interface PeerCreationServices {
  readonly catalog: () => HelperModelCatalog | undefined;
  readonly facts?: HelperModelFacts;
  readonly host: Pick<SessionHost, "createServiceSession"> & Partial<Pick<SessionHost, "validateTarget">>;
  readonly dialogues?: PeerDialogues;
}

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "The task computer's project or model changed.");
const unavailable = () => new SessionHelperError("MODEL_UNAVAILABLE", "Choose an enabled model or group on the task computer.");

export function peerCreationIdentity(ownerScope: string, task: TaskControlPeerNewTask) {
  const operationId = "peer-create-" + historyScopeDigest([ownerScope, task.nonce]);
  return { operationId, sessionId: serviceSessionIdForOperation(operationId),
    fingerprint: historyScopeDigest([operationId, Buffer.from(toBinary(TaskControlPeerNewTaskSchema, task)).toString("base64")]) };
}

function project(store: OperationalStore, root: string, backendId?: string) {
  if (!isAbsolute(root)) throw new SessionHelperError("INVALID_ARGS", "Choose an absolute project path on the task computer.");
  // Exact registered paths only. Never resolve a relative path against the
  // service process or enter a managed, remote, archived or ambiguous project.
  const matches = store.listTargets().filter(row => row.descriptor.workspaceRoot === root && !row.descriptor.remoteWorkspace
    && !row.descriptor.managed && !isTargetDeleted(row)
    && !(row.metadata && typeof row.metadata === "object" && ("state" in row.metadata && row.metadata.state === "archived"
      || "kind" in row.metadata && typeof row.metadata.kind === "string" && row.metadata.kind.startsWith("partner_"))));
  // The configured project can have one target per Backend. Only coalesce
  // records that share a registered workspace identity, never just a path.
  const workspaces = new Set(matches.map(row => row.metadata && typeof row.metadata === "object" && "workspaceId" in row.metadata
    && typeof row.metadata.workspaceId === "string" && row.metadata.workspaceId ? row.metadata.workspaceId : row.descriptor.id));
  const exact = matches.filter(row => row.descriptor.backendId === backendId);
  const candidates = matches.length === 1 ? matches : exact.length ? exact : matches.filter(row => workspaces.has(row.descriptor.id));
  const target = candidates[0];
  if (workspaces.size !== 1 || candidates.length !== 1 || !target?.descriptor.trusted) throw new SessionHelperError("PERMISSION_DENIED",
    "Choose one trusted local project registered on the task computer.");
  return target;
}

// Capture the original target and model generations before releasing any
// message text. A reconnect or a changed selection requires a new review.
export function reviewPeerCreation(store: OperationalStore, services: PeerCreationServices, sessionId: string,
  ownerScope: string, task: TaskControlPeerNewTask) {
  if (!validNewTask(task)) throw new SessionHelperError("INVALID_ARGS", "Invalid remote task selection.");
  const { operationId, sessionId: expected } = peerCreationIdentity(ownerScope, task);
  if (sessionId !== expected || store.findSession(sessionId) || store.findOperation(operationId)) throw stale();
  const catalog = services.catalog();
  if (!catalog || catalog.paired) throw unavailable();
  let assertModel: (() => void) | undefined;
  let model: Pick<CreateServiceSessionInput, "savedModelGroupId" | "runtimeBackendId" | "providerId" | "modelId" | "explicitModelSourceKey" | "effort" | "fastMode">;
  if (task.selection.case === "groupId") {
    const savedModelGroupId = task.selection.value;
    if (!catalog.choices.some(({ select }) => "model_group" in select && select.model_group === savedModelGroupId)) throw unavailable();
    assertModel = catalog.captureGroup?.(savedModelGroupId);
    model = { savedModelGroupId, fastMode: false };
  } else {
    const defaults = task.selection.case === undefined ? services.facts?.defaultModel() : undefined;
    const route = task.selection.case === "direct" ? task.selection.value : defaults;
    if (!route) throw unavailable();
    const { backendId, providerId, modelId } = route;
    if (!catalog.choices.some(({ select }) => "model" in select && select.agent_kind === backendId && select.provider_id === providerId
      && select.model === modelId && select.provider_device_id === "local")) throw unavailable();
    const direct = catalog.captureDirect(backendId, providerId, modelId);
    const effort = task.effort ?? (defaults?.effort || undefined);
    const speed = task.speed.case === "ultrafast" ? "ultrafast" : task.speed.value ?? defaults?.fastMode ?? false;
    const stamp = () => {
      const current = services.facts?.defaultModel();
      return current && JSON.stringify([current.backendId, current.providerId, current.modelId, current.fastMode, current.effort]);
    };
    const original = defaults && stamp();
    assertModel = () => {
      if (defaults && stamp() !== original) throw stale();
      direct();
    };
    model = { runtimeBackendId: backendId, providerId, modelId, fastMode: speed, ...(effort ? { effort } : {}),
      explicitModelSourceKey: historyScopeDigest(["peer-create.v1", ownerScope, backendId, providerId, modelId]) };
  }
  if (!assertModel) throw unavailable();
  const projectTarget = task.workingDirectory ? project(store, task.workingDirectory, model.runtimeBackendId) : undefined;
  const dialogueBackend = model.runtimeBackendId ?? (model.savedModelGroupId && catalog.groups?.get(model.savedModelGroupId)?.routes[0]?.backendId);
  const { dialogues, host } = services;
  const provision = !projectTarget && dialogues && dialogueBackend && host.validateTarget
    ? (guard: () => void) => provisionPeerDialogue(store, dialogues, dialogueBackend, operationId, host.validateTarget!.bind(host), guard)
    : undefined;
  if (!projectTarget && !provision) throw new SessionHelperError("CAPABILITY_NOT_AVAILABLE", "This computer cannot create a managed dialogue.");
  const checkSelection = () => {
    if (projectTarget) {
      const current = project(store, task.workingDirectory, model.runtimeBackendId);
      if (current.descriptor.id !== projectTarget.descriptor.id || current.revision !== projectTarget.revision) throw stale();
    }
    try { assertModel(); } catch { throw stale(); }
  };
  checkSelection();
  return async (message: string, guard: () => void) => {
    const checkPending = () => {
      guard(); checkSelection();
      if (store.findSession(sessionId) || store.findOperation(operationId)) throw stale();
    };
    checkPending();
    const dialogue = await provision?.(checkPending);
    const target = projectTarget ?? dialogue!.target;
    const targetId = target.descriptor.id;
    const assertServiceScope = () => {
      guard(); checkSelection();
      if (dialogue && store.findTarget(targetId)?.revision !== target.revision) throw stale();
    };
    const first = message.split(/\r?\n/u).find(line => line.trim())?.trim() || "New task";
    const title = Array.from((task.title || first).replace(/\s+/gu, " ")).slice(0, 120).join("");
    let created;
    try {
      checkPending();
      assertServiceScope();
      created = await host.createServiceSession({
        operationId, serviceKind: "session_handoff", targetId, title, permissionMode: "ask", planMode: false, ...model,
        ...(task.useWorktree && { worktree: { refreshRemote: !!task.worktreeSource.case,
          ...(task.worktreeSource.case === "baseRef" && { sourceRef: task.worktreeSource.value }) } }), assertServiceScope
      });
    } catch (error) {
      await dialogue?.discard();
      throw error;
    }
    const check = () => {
      assertServiceScope();
      const session = store.getSession(sessionId).descriptor;
      if (created.replayed || created.value.sessionId !== sessionId || session.targetId !== targetId
        || session.archived || session.deletedAt !== undefined || session.permissionMode !== "ask" || session.planMode
        || !!session.worktree !== task.useWorktree || model.runtimeBackendId && (session.backendId !== model.runtimeBackendId
          || session.providerId !== model.providerId || session.modelId !== model.modelId)) throw stale();
    };
    check();
    return check;
  };
}
