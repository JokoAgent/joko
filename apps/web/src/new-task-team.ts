import type { AppController } from "./controller.js";
import { selectableTaskModelGroupConfig } from "@joko/contracts";
import type {
  AppSnapshot, CollaborationDraftLeadView, CollaborationWorkerDraftView, ConnectionProfile,
  DevicePeerRouteIdentityView, PairedWorkerActionView, PermissionMode
} from "./model.js";
import type { WorkerDestination } from "./components/CollaborationExecutionTargets.js";
import { advertisedPermissionModes, planModeSupported } from "./components/backend-control-capabilities.js";
import { isRoutableConversationModel } from "./model-capabilities.js";
import { randomUuid, sha256HexSync } from "./web-crypto.js";

interface TeamComputer {
  readonly device: { readonly [K in keyof DevicePeerRouteIdentityView]: string };
  readonly serverId: string;
  readonly projectName: string;
  readonly projectRevision: string;
  readonly backendId: string;
  readonly backendGeneration: string;
  readonly partner?: { readonly id: string; readonly version: string };
}
export interface TeamReview {
  readonly scope: string;
  readonly directory: string;
  readonly commit?: string;
  readonly sourceRef?: string;
  readonly sourceKind?: import("./model.js").WorkerSourceKind;
  readonly fingerprint?: string;
  readonly modelGroupRevision?: string;
}
export interface TeamMember {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly assignment: string;
  readonly targetId: string;
  readonly projectMode: "lead" | "project" | "dialogue" | "paired";
  readonly dialogueBackendId?: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly taskModelGroupId?: string;
  readonly effort: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: PermissionMode;
  readonly followDefault?: boolean;
  readonly planMode: boolean;
  readonly directory: string;
  readonly createWorktree: boolean;
  readonly sourceRef: string;
  readonly partner?: { readonly id: string; readonly version: string; readonly name: string };
  readonly computer?: TeamComputer;
  readonly review?: TeamReview;
}
export interface NewTaskTeamDraft {
  readonly version: 1;
  readonly members: readonly TeamMember[];
}
export interface TeamTemplates {
  readonly kind: "templates";
  readonly revision: number;
  readonly entries: readonly { readonly name: string; readonly team: NewTaskTeamDraft }[];
}
export interface TeamProgress {
  readonly form: TeamMember;
  readonly createId: string;
  readonly assignmentId: string;
  readonly expectedGoalRevision?: string;
  readonly rejectedWorkerId?: string;
  readonly localOnly?: true;
  readonly workerId?: string;
  readonly workerRevision?: string;
  readonly workerGeneration?: string;
  readonly assignmentStarted?: true;
  readonly sent?: true;
}
export interface TeamRun {
  readonly kind: "run";
  readonly revision: number;
  readonly sessionId: string;
  readonly generation: string;
  readonly targetId: string;
  readonly title: string;
  readonly objective: string;
  readonly goalOperationId: string;
  readonly goalStarted?: true;
  readonly goalId?: string;
  readonly members: readonly TeamProgress[];
  readonly accepted?: true;
  readonly leadInput?: { readonly operationId: string; readonly mutationDigest: string };
}
export type TeamRecord = TeamTemplates | TeamRun;
export interface TeamStorage {
  read(sessionId?: string): Promise<TeamRecord | undefined>;
  save(value: TeamRecord): Promise<void>;
  remove(value: TeamRecord): Promise<void>;
  observe(listener: () => void): () => void;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, limit: number): v is string => typeof v === "string" && v.length <= limit && !v.includes("\0");
const id = (v: unknown): v is string => text(v, 512) && !!v.trim() && !/[\u0000-\u001f\u007f]/u.test(v);
const version = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9]\d{0,19})$/u.test(v);
const optional = (v: unknown, check: (val: unknown) => boolean) => v === undefined || check(v);
const permissions: readonly PermissionMode[] = ["ask", "auto", "acceptEdits", "bypassPermissions"];

function validComputer(value: unknown): value is TeamComputer {
  if (!record(value) || !record(value["device"])) return false;
  const device = value["device"], partner = value["partner"];
  return id(value["serverId"]) && id(value["backendId"]) && text(value["projectName"], 1024)
    && version(value["projectRevision"]) && version(value["backendGeneration"])
    && id(device["targetDeviceId"]) && id(device["relationId"]) && version(device["targetDeviceRevision"])
    && version(device["relationRevision"]) && version(device["routeGeneration"])
    && (!partner || record(partner) && id(partner["id"]) && version(partner["version"]));
}

function validMember(item: unknown): item is TeamMember {
  if (!record(item)) return false;
  const review = item["review"];
  const mode = item["projectMode"];
  if ((mode === "paired") !== (item["computer"] !== undefined)) return false;
  if (mode === "dialogue") {
    if (!id(item["dialogueBackendId"]) || item["directory"] || item["createWorktree"] || item["sourceRef"]) return false;
  } else if (item["dialogueBackendId"] !== undefined
    || mode !== "paired" && mode !== "project" && (mode !== "lead" || item["directory"])) return false;
  return id(item["id"]) && text(item["label"], 64) && text(item["role"], 128) && text(item["assignment"], 32_768)
    && text(item["targetId"], 512) && text(item["providerId"], 512) && text(item["modelId"], 512)
    && optional(item["taskModelGroupId"], id) && text(item["effort"], 128)
    && (typeof item["fastMode"] === "boolean" || item["fastMode"] === "ultrafast")
    && typeof item["planMode"] === "boolean" && permissions.some(mode => item["permissionMode"] === mode)
    && optional(item["followDefault"], value => typeof value === "boolean")
    && text(item["directory"], 32_768) && typeof item["createWorktree"] === "boolean" && text(item["sourceRef"], 1024)
    && optional(item["computer"], validComputer)
    && optional(item["partner"], value => !item["computer"] && record(value) && id(value["id"]) && version(value["version"])
      && value["version"] !== "0" && id(value["name"]))
    && (review === undefined || record(review) && id(review["scope"]) && text(review["directory"], 32_768)
      && (review["commit"] === undefined
        ? review["sourceRef"] === undefined && review["sourceKind"] === undefined
        : item["createWorktree"] && id(review["commit"]) && text(review["sourceRef"], 1024) && !!review["sourceRef"]
          && !/[\0-\x1f\x7f]/u.test(review["sourceRef"])
          && ["explicit", "current", "remembered", "noPreference", "unavailablePreference"].some(kind => kind === review["sourceKind"]))
      && optional(review["fingerprint"], id) && optional(review["modelGroupRevision"], version));
}

export function validTaskTeam(value: unknown): value is NewTaskTeamDraft {
  if (!record(value) || value["version"] !== 1) return false;
  const members: unknown = value["members"];
  return Array.isArray(members) && !!members.length && members.length <= 256 && members.every(validMember)
    && new Set(members.map(item => item.id)).size === members.length;
}

export function validTeamRecord(value: unknown): value is TeamRecord {
  if (!record(value) || typeof value["revision"] !== "number" || !Number.isSafeInteger(value["revision"]) || value["revision"] < 1) return false;
  if (value["kind"] === "templates") {
    const entries = value["entries"];
    return Array.isArray(entries) && entries.length <= 128 && entries.every(entry => record(entry)
      && id(entry["name"]) && validTaskTeam(entry["team"])) && new Set(entries.map(entry => entry.name)).size === entries.length;
  }
  const members = value["members"];
  return value["kind"] === "run" && id(value["sessionId"]) && version(value["generation"]) && id(value["targetId"])
    && text(value["title"], 256) && text(value["objective"], 32_768) && id(value["goalOperationId"])
    && optional(value["goalId"], id) && optional(value["goalStarted"], v => v === true) && optional(value["accepted"], v => v === true)
    && optional(value["leadInput"], v => record(v) && id(v["operationId"]) && typeof v["mutationDigest"] === "string"
      && /^[a-f0-9]{64}$/u.test(v["mutationDigest"]))
    && Array.isArray(members) && members.length > 0 && members.length <= 256
    && members.every(row => record(row) && validMember(row["form"]) && id(row["createId"]) && id(row["assignmentId"])
      && optional(row["expectedGoalRevision"], version) && optional(row["workerId"], id) && optional(row["workerRevision"], version)
      && optional(row["rejectedWorkerId"], id) && (!row["rejectedWorkerId"] || !!row["form"].computer && !!row["expectedGoalRevision"]
        && !row["workerId"] && !row["sent"] && !row["assignmentStarted"])
      && optional(row["localOnly"], v => v === true) && (!row["localOnly"] || !row["form"].computer)
      && optional(row["workerGeneration"], version) && optional(row["assignmentStarted"], v => v === true)
      && optional(row["sent"], sent => sent === true))
    && new Set(members.map(row => row.form.id)).size === members.length
    && new Set(members.flatMap(row => [row.createId, row.assignmentId])).size === 2 * members.length;
}

export function teamLead(snapshot: AppSnapshot | undefined, targetId: string): CollaborationDraftLeadView | undefined {
  const target = snapshot?.targets.find(t => t.id === targetId);
  const backend = snapshot?.backends.find(b => b.id === target?.backendId);
  if (!target?.trusted || target.archived || target.remoteWorkspace || !backend || backend.health === "unavailable"
    || backend.instanceGeneration === undefined) return;
  return { targetId, expectedTargetRevision: target.revision, backendId: backend.id, expectedBackendGeneration: BigInt(backend.instanceGeneration) };
}

export function teamPermissionModes(snapshot: AppSnapshot, targetId: string) {
  const project = snapshot.targets.find(target => target.id === targetId);
  const modes = advertisedPermissionModes(snapshot.backends.find(b => b.id === project?.backendId));
  return modes.length ? modes : ["ask"] as const;
}

export function teamModels(snapshot: AppSnapshot, targetId: string) {
  const backendId = snapshot.targets.find(target => target.id === targetId)?.backendId;
  return snapshot.models.filter(model => model.backendId === backendId && isRoutableConversationModel(model));
}

export function newTeamMember(snapshot: AppSnapshot, targetId: string, providerId: string, modelId: string): TeamMember {
  const modes: readonly PermissionMode[] = teamPermissionModes(snapshot, targetId);
  const preferred = snapshot.settings.collaboration.defaultWorkerPermissionMode;
  return { id: randomUuid(), label: "", role: "", assignment: "", targetId, projectMode: "project", providerId, modelId, effort: "",
    fastMode: false, followDefault: true, permissionMode: preferred && modes.includes(preferred) ? preferred : "ask",
    planMode: false, directory: "", createWorktree: false, sourceRef: "" };
}

/** A template records the project choice. A dedicated dialogue belongs to
 * one draft, so a later application must obtain its own trust decision. */
export function snapshotTeamTemplate(team: NewTaskTeamDraft): NewTaskTeamDraft {
  return { version: 1, members: team.members.map(member => ({
    ...member, assignment: "", review: undefined,
    targetId: member.projectMode === "lead" || member.projectMode === "dialogue" ? "" : member.targetId
  })) };
}

export function restoreTeamTemplate(template: NewTaskTeamDraft, leadTargetId: string): readonly TeamMember[] {
  return snapshotTeamTemplate(template).members.map(member => ({
    ...member, id: randomUuid(), targetId: member.projectMode === "lead" ? leadTargetId : member.targetId
  }));
}

function deviceIdentity(device: DevicePeerRouteIdentityView): TeamComputer["device"] {
  return { targetDeviceId: device.targetDeviceId, relationId: device.relationId,
    targetDeviceRevision: String(device.targetDeviceRevision), relationRevision: String(device.relationRevision),
    routeGeneration: String(device.routeGeneration) };
}

export function selectTeamComputer(member: TeamMember, destination: WorkerDestination): TeamMember {
  const { project, device, partner } = destination;
  return { ...member, review: undefined, partner: undefined, projectMode: "paired", dialogueBackendId: undefined,
    targetId: project.targetId, providerId: destination.providerId,
    modelId: destination.modelId, taskModelGroupId: undefined, effort: destination.effort ?? "", fastMode: destination.fastMode ?? false,
    permissionMode: destination.permissionMode ?? "ask", followDefault: false, planMode: false, directory: destination.workingDirectory ?? "",
    createWorktree: false, sourceRef: "", computer: { device: deviceIdentity(device), serverId: destination.serverId,
      projectName: project.displayName, projectRevision: String(project.revision), backendId: project.backendId,
      backendGeneration: String(project.backendGeneration), ...(partner && { partner: { id: partner.id, version: String(partner.profileVersion) } }) } };
}

export function teamScope(profile: ConnectionProfile, snapshot: AppSnapshot, lead: CollaborationDraftLeadView, member: TeamMember) {
  const project = !member.computer && teamLead(snapshot, member.targetId);
  const values = [profile.serverId, profile.id, profile.deviceId, profile.origin, profile.endpointPublicKey,
    lead.targetId, String(lead.expectedTargetRevision), lead.backendId, String(lead.expectedBackendGeneration),
    snapshot.settings.collaboration.defaultWorkerPermissionMode, String(snapshot.settings.collaboration.revision),
    member.targetId, member.providerId, member.modelId, member.taskModelGroupId, member.effort, member.fastMode, member.permissionMode,
    member.planMode, member.followDefault, member.directory, member.createWorktree, member.sourceRef, member.computer,
    project && [String(project.expectedTargetRevision), project.backendId, String(project.expectedBackendGeneration)],
    member.projectMode, member.dialogueBackendId,
    ...(member.partner ? [member.partner.id, member.partner.version] : [])];
  return sha256HexSync(new TextEncoder().encode(JSON.stringify(values)));
}

export const invalidTeam = (controller: AppController) => new Error(controller.state.effectiveLocale === "zh-CN"
  ? "请重新检查每位成员的项目、权限、模型和执行设备。" : "Review each member’s project, permissions, model and computer again.");

export type TeamSelection = { readonly kind: "local"; readonly draft: CollaborationWorkerDraftView }
  | { readonly kind: "paired"; readonly action: Extract<PairedWorkerActionView, { kind: "open" }> };

/** Read the original project each time. A cached directory, model or route is
 * never enough to approve work on a changed computer. */
export async function inspectTeamMember(controller: AppController, leadTargetId: string, member: TeamMember, signal: AbortSignal) {
  const { activeProfile, snapshot } = controller.state;
  const lead = teamLead(snapshot, leadTargetId);
  const bad = () => invalidTeam(controller);
  if (!activeProfile || !snapshot || !lead || controller.state.connectionState !== "connected" || !validMember(member)
    || !member.label.trim() || !member.role.trim() || !member.targetId
    || member.projectMode === "lead" && member.targetId !== lead.targetId
    || member.projectMode === "dialogue" && (member.targetId === lead.targetId
      || teamLead(snapshot, member.targetId)?.backendId !== member.dialogueBackendId)) throw bad();
  signal.throwIfAborted();
  const scope = teamScope(activeProfile, snapshot, lead, member);
  const { computer, providerId, modelId, effort, fastMode, permissionMode, planMode } = member;
  const label = member.label.normalize().trim().replace(/\s+/gu, " "), role = member.role.normalize().trim().replace(/\s+/gu, " "), directory = member.directory.trim();
  let selected: TeamSelection, review: TeamReview;
  if (computer) {
    if (!controller.listCollaborationExecutionTargets || !controller.managePairedWorker || planMode || member.createWorktree
      || member.taskModelGroupId || permissionMode === "acceptEdits") throw bad();
    if (directory && (directory.length > 4096 || /[\p{Cc}]/u.test(directory)
      || !/^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/iu.test(directory))) {
      throw new Error(controller.state.effectiveLocale === "zh-CN"
        ? "请填写执行设备上所选项目中的绝对目录，或留空。" : "Use an absolute directory inside the project on the selected computer, or leave it blank.");
    }
    const available = await controller.listCollaborationExecutionTargets(lead, undefined, signal);
    const device = available.devices.find(d => JSON.stringify(deviceIdentity(d.route)) === JSON.stringify(computer.device));
    if (!device) throw bad();
    signal.throwIfAborted();
    const { catalog } = await controller.listCollaborationExecutionTargets(lead, device.route, signal, directory ? {
      serverId: computer.serverId, targetId: member.targetId, targetRevision: BigInt(computer.projectRevision), backendId: computer.backendId,
      backendGeneration: BigInt(computer.backendGeneration), providerId, modelId, workingDirectory: directory
    } : undefined).catch(error => {
      signal.throwIfAborted();
      if (!directory) throw error;
      throw new Error(controller.state.effectiveLocale === "zh-CN"
        ? "执行设备未确认此目录。请检查设备连接、受信项目和目录，或留空。"
        : "The computer could not confirm this directory. Check the connection, trusted project and directory, or leave it blank.");
    });
    const project = catalog?.targets.find(t => t.targetId === member.targetId);
    const model = project?.models.find(m => m.providerId === providerId && m.modelId === modelId);
    const partner = computer.partner && catalog?.partners?.find(p => p.id === computer.partner!.id && String(p.profileVersion) === computer.partner!.version);
    if (!catalog?.supportsWorkerCommands || catalog.serverId !== computer.serverId || !project || !model
      || String(project.revision) !== computer.projectRevision || project.backendId !== computer.backendId
      || String(project.backendGeneration) !== computer.backendGeneration || computer.partner && !partner
      || directory && (!catalog.supportsWorkerDirectory || !/^sha256:[a-f0-9]{64}$/u.test(catalog.directoryFingerprint ?? ""))
      || effort && !model.efforts?.includes(effort)
      || (fastMode === true && !model.supportsFast) || (fastMode === "ultrafast" && !model.supportsUltrafast)
      || permissionMode !== "ask" && !project.permissionModes?.includes(permissionMode)) throw bad();
    review = { scope, directory: directory || project.displayName, ...(directory && { fingerprint: catalog.directoryFingerprint }) };
    selected = { kind: "paired", action: { kind: "open", device: device.route, serverId: catalog.serverId, project,
      providerId, modelId, label, role, initialTask: "", fastMode, ...(partner && { partner }),
      ...(effort && { effort }), permissionMode, ...(directory && { workingDirectory: directory, directoryFingerprint: catalog.directoryFingerprint }) } };
  } else {
    const project = teamLead(snapshot, member.targetId);
    const backend = snapshot.backends.find(b => b.id === project?.backendId);
    const modes: readonly PermissionMode[] = teamPermissionModes(snapshot, member.targetId);
    const model = teamModels(snapshot, member.targetId).find(m => m.providerId === providerId && m.modelId === modelId);
    const identity = member.partner;
    const roster = identity && await controller.listDraftCollaborationPartners?.(lead, member.targetId, signal);
    const partner = roster?.find(item => item.id === identity?.id && String(item.profileVersion) === identity.version);
    const followsPartner = !!partner && !member.taskModelGroupId && !providerId && !modelId;
    if (identity && !partner || followsPartner && (effort || fastMode)) throw bad();
    if (!project || !backend || !controller.previewCollaborationWorkerProject || !modes.includes(permissionMode)
      || planMode && !planModeSupported(backend) || (member.taskModelGroupId
        ? !snapshot.settings.workerModelGroupsAvailable || !!modelId || !!providerId
        : !followsPartner && (!model || effort && !model.efforts.includes(effort) || fastMode === true && !model.supportsFast
          || fastMode === "ultrafast" && !model.supportsUltrafast))) throw bad();
    const workspace = { createWorktree: member.createWorktree, ...(directory && { workingDirectory: directory }),
      ...(member.createWorktree && member.sourceRef.trim() && { sourceRef: member.sourceRef.trim() }) };
    let modelGroupRevision: string | undefined;
    if (member.taskModelGroupId) {
      const groups = controller.providerGroups?.taskModels;
      if (!groups) throw bad();
      const config = selectableTaskModelGroupConfig(await groups.list(signal));
      if (!config?.groups.some(group => group.groupId === member.taskModelGroupId)) throw bad();
      const route = await groups.preview({ groupId: member.taskModelGroupId, expectedRevision: config.revision, hasImages: false }, signal);
      if (!route.selected) throw bad();
      modelGroupRevision = config.revision.toString();
    }
    const result = await controller.previewCollaborationWorkerProject(lead, member.targetId, workspace, signal);
    if (result.targetId !== member.targetId || result.backendId !== backend.id
      || result.backendGeneration !== project.expectedBackendGeneration || result.targetRevision !== project.expectedTargetRevision) throw bad();
    if (member.followDefault && result.defaultPermissionMode !== permissionMode) throw bad();
    review = { scope, directory: result.workingDirectory, fingerprint: result.projectFingerprint, commit: result.sourceCommit,
      sourceKind: result.sourceKind, sourceRef: result.sourceRef, modelGroupRevision };
    selected = { kind: "local", draft: { label, role, assignment: "", targetId: member.targetId,
      workspace: { ...workspace, workingDirectory: directory || result.workingDirectory },
      expectedProjectFingerprint: result.projectFingerprint, permissionMode, planMode, fastMode, ...(effort && { effort }),
      ...(partner && { partner }),
      ...(member.taskModelGroupId ? { taskModelGroupId: member.taskModelGroupId } : followsPartner ? {} : { providerId, modelId }) } };
  }
  signal.throwIfAborted();
  return { review, selected };
}

export async function checkedMember(controller: AppController, targetId: string, member: TeamMember, signal: AbortSignal) {
  const { selected, review } = await inspectTeamMember(controller, targetId, member, signal);
  if (!member.review || member.review.scope !== review.scope || member.review.fingerprint !== review.fingerprint
    || member.review.sourceRef !== review.sourceRef || member.review.sourceKind !== review.sourceKind
    || member.review.commit !== review.commit || member.review.modelGroupRevision !== review.modelGroupRevision
    || member.review.directory !== review.directory) throw invalidTeam(controller);
  return selected;
}

export async function checkNewTaskTeam(controller: AppController, targetId: string, team: NewTaskTeamDraft, signal: AbortSignal) {
  const labels = team.members.map(member => member.label.normalize().trim().replace(/\s+/gu, " ").toLowerCase());
  if (!validTaskTeam(team) || new Set(labels).size !== labels.length
    || team.members.length > (controller.state.snapshot?.settings.collaboration.workerHardLimit ?? 0)) throw invalidTeam(controller);
  for (const member of team.members) await checkedMember(controller, targetId, member, signal);
}
