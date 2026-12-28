import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, posix, win32 } from "node:path";
import { capabilityNames, supportedExtraDirectoryAccessModes } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { operationBodyHash, type ConnectionRecord, type OperationExecution, type StoredTarget } from "@joko/store";
import type { ProjectDirectoryInput } from "./extra-directory-manager.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { resolveProjectArtwork } from "./project-artwork.js";
import { projectDirectoryRules, projectDirectoryRefresh, projectRootConflicts } from "./project-directory-review.js";
import { prepareProjectIcon, projectProfileMetadata, type ProjectProfilePatch } from "./project-profile.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
import type { HelperProjectServices } from "./session-helper-project-changes.js";
import { captureLocalProject, captureSshProject, hiddenWithProject, localProjectKey, projectAddress,
  projectIdentity, projectVisibilityMetadata } from "./session-helper-projects.js";

export type ProjectInfoAction = "get_project_info" | "get_project_icon" | "update_project_info";
type Fields = Readonly<Record<string, unknown>>;
type Owner = { connection: ConnectionRecord; assertCurrent: () => void; localOnly?: boolean };
export type SavedProjectProfile = { approved: false } | { approved: true; saved: true; refresh?: string };

const invalid = (message: string) => new SessionHelperError("INVALID_ARGS", message);
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The original task owner must approve this project change.");
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "Review the current project with get_project_info and try again.");
const unsupported = () => new SessionHelperError("UNSUPPORTED_CAPABILITY", "This project cannot grant the requested additional directories.");
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const ordinaryText = (value: string, redact: (text: string) => string) =>
  !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && !containsRecognizedCredential(value) && value === redact(value);

function checkNewRoots(services: HelperProjectServices, target: StoredTarget, paths: readonly string[]) {
  if (!paths.length) return;
  if (!target.descriptor.trusted) throw denied();
  const backend = services.store.getBackend(target.descriptor.backendId);
  if (!supportedExtraDirectoryAccessModes(backend.descriptor.capabilities.get(capabilityNames.workspaceExtraDirs)).includes("read_write")) throw unsupported();
  if (target.descriptor.remoteWorkspace?.kind === "ssh") {
    if (!services.directories?.manager.projectSnapshot(target.descriptor.id).canAdd) throw unsupported();
  } else if (projectRootConflicts(services.store, services.registration?.privateRoot, paths)) throw denied();
}

function parseDirectories(value: unknown, root: string, redact: (text: string) => string, create: boolean, ssh: boolean, paired: boolean): ProjectDirectoryInput[] {
  if (!Array.isArray(value) || value.length > 10) throw invalid("Use an array of up to ten additional directories.");
  // A sender may use a different OS. The project computer checks its own
  // canonical paths, protected roots, overlaps and current grants before review.
  const rules = paired && !ssh ? {
    key: (path: string) => path, overlap: () => false,
    canonical: (path: string) => (posix.isAbsolute(path) || win32.isAbsolute(path)) && path.length <= 4096 && ordinaryText(path, redact)
  } : projectDirectoryRules(ssh);
  const seen = new Set([rules.key(root)]);
  const parsed = value.map<ProjectDirectoryInput>(item => {
    if (!record(item) || Object.keys(item).some(key => key !== "path" && key !== "access")) throw invalid("Use only path and access.");
    const { path, access = create ? "write" : undefined } = item;
    if (typeof path !== "string" || !rules.canonical(path, redact) || seen.has(rules.key(path))
      || (access !== "read" && access !== "write")) throw invalid("Use distinct canonical additional directories with read or write access.");
    seen.add(rules.key(path));
    return { path, access: access === "write" ? "read_write" : "read_only" };
  });
  if (rules.overlap(root, parsed)) throw invalid("Project directories must not overlap.");
  return parsed;
}

export async function parseProjectChange(field: unknown, value: unknown, path: string, redact: (text: string) => string,
  create = false, ssh = false, paired = false) {
  let profile: Fields;
  if (field === "profile" && record(value) && Object.keys(value).length
    && Object.keys(value).every(key => ["name", "icon", "directories"].includes(key))) profile = value;
  else if (field === "name" || field === "icon") profile = { [field]: value };
  else if (field === "notificationsMuted" && typeof value === "boolean") profile = { notificationsMuted: value };
  else throw invalid("Use name, icon, profile or a boolean notificationsMuted value.");
  let name: string | undefined;
  let icon: string | undefined;
  if (Object.hasOwn(profile, "name")) {
    if (typeof profile.name !== "string" || profile.name.length > 80 || !ordinaryText(profile.name, redact)) {
      throw invalid("Use a public name of up to 80 characters.");
    }
    name = paired ? profile.name.trim() : profile.name.trim() || (ssh ? posix.basename(path) : basename(path)) || path;
  }
  if (Object.hasOwn(profile, "icon")) {
    if (profile.icon === null) icon = "";
    else if (typeof profile.icon === "string" && profile.icon) {
      try { icon = await prepareProjectIcon(profile.icon); }
      catch { throw invalid("Use a project symbol, letters, emoji, bounded PNG, JPEG or WebP data URI, or null."); }
    } else throw invalid("Use an icon or null to reset.");
  }
  const patch: ProjectProfilePatch = {
    ...(icon !== undefined && { projectIcon: icon }),
    ...(typeof profile.notificationsMuted === "boolean" && { projectNotificationsMuted: profile.notificationsMuted })
  };
  return { name, patch, directories: Object.hasOwn(profile, "directories") ? parseDirectories(profile.directories, path, redact, create, ssh, paired) : undefined };
}

export function describeProjectChange(zh: boolean, path: string, change: Awaited<ReturnType<typeof parseProjectChange>>,
  previous: readonly ProjectDirectoryInput[], redact: (text: string) => string) {
  const { name, patch, directories } = change;
  const lines = [redact(path)];
  if (name !== undefined) lines.push((zh ? "名称　" : "Name   ") + (name ? redact(name) : zh ? "自动" : "Automatic"));
  if (patch.projectIcon !== undefined) {
    const icon = patch.projectIcon.startsWith("data:") ? (zh ? "自定义图片" : "Custom photo") : patch.projectIcon;
    lines.push((zh ? "图标　" : "Icon   ") + (icon || (zh ? "自动" : "Automatic")));
  }
  if (patch.projectNotificationsMuted !== undefined) lines.push(patch.projectNotificationsMuted
    ? zh ? "静音任务完成通知，保留错误和输入请求。" : "Mute completions. Keep errors and requests for input."
    : zh ? "恢复任务完成通知。" : "Restore completion notifications.");
  if (directories) {
    lines.push(zh ? "替换项目额外目录，任务单独选择的设置不变。" : "Replace project directories. Separate task selections stay unchanged.");
    for (const row of previous) if (!directories.some(item => item.path === row.path)) lines.push((zh ? "移除　" : "Remove   ") + redact(row.path));
    for (const item of directories) {
      const mode = item.access === "read_write" ? zh ? "读写" : "Read and write" : zh ? "只读" : "Read only";
      lines.push(mode + "   " + item.path);
    }
    if (!directories.length) lines.push(zh ? "清空全部额外目录。" : "Clear all project directories.");
  }
  return lines.join("\n");
}

export function captureProjectProfile(services: HelperProjectServices, projectKey: unknown, restore = false) {
  const { store, redact } = services;
  const { hostId, path } = projectAddress(projectKey, redact);
  if (!ordinaryText(path, redact) || hostId && !ordinaryText(hostId, redact)) throw invalid("Use a public project key.");
  if (hostId && (!services.ssh || restore)) throw unsupported();
  const capture = () => hostId ? captureSshProject(store, hostId, path, services.ssh!.hostRevision) : captureLocalProject(store, path);
  const before = capture();
  const location = hostId ? "SSH   " + hostId + "\n" + path : path;
  const target = before.root.descriptor;
  return { hostId, path, capture, before, location, target };
}

export function readProjectProfile(services: HelperProjectServices, project: ReturnType<typeof captureProjectProfile>, projectKey: unknown) {
  const { store, directories, redact } = services;
  const { hostId, path, before, target } = project;
  const snapshot = hostId && !directories?.manager.ssh ? undefined : directories?.manager.projectSnapshot(target.id);
  const rows = snapshot?.records ?? [];
  const metadata = record(before.root.metadata) ? before.root.metadata : {};
  const modes = supportedExtraDirectoryAccessModes(store.getBackend(target.backendId).descriptor.capabilities.get(capabilityNames.workspaceExtraDirs));
  return { project_key: projectKey, device: "local", main_directory: path, settings_version: 9,
    name: target.displayName === ((hostId ? posix.basename(path) : basename(path)) || path) ? null : redact(target.displayName),
    icon: typeof metadata.projectIcon === "string" ? metadata.projectIcon : null,
    directories: rows.map(row => ({ path: redact(row.path), access: row.access === "read_write" ? "write" : "read" })),
    directories_supported: !!snapshot && (snapshot.canAdd && modes.length > 0 || rows.length > 0),
    notifications_muted: metadata.projectNotificationsMuted === true };
}

export async function reviewProjectProfile(services: HelperProjectServices, project: ReturnType<typeof captureProjectProfile>,
  args: Fields, restore = false) {
  const { directories, redact } = services;
  const { hostId, path, target, capture, before } = project;
  const snapshot = hostId && !directories?.manager.ssh ? undefined : directories?.manager.projectSnapshot(target.id);
  const rows = snapshot?.records ?? [];
  if (hostId && !snapshot && record(args.value) && Object.hasOwn(args.value, "directories")) throw unsupported();
  const change = restore && args.field === "profile" && record(args.value) && !Object.keys(args.value).length
    ? { name: undefined, patch: {} as ProjectProfilePatch, directories: undefined }
    : await parseProjectChange(args.field, args.value, path, redact, restore, !!hostId);
  const next = change.directories;
  const additions: string[] = [];
  if (next) {
    if (!directories || !snapshot) throw unsupported();
    for (const row of next) {
      const previous = rows.find(item => hostId ? item.path === row.path : localProjectKey(item.path) === localProjectKey(row.path));
      if (previous ? previous.access !== row.access || previous.path !== row.path : row.access !== "read_write") {
        throw invalid("Keep existing access unchanged and use write for new project directories.");
      }
      if (!previous) additions.push(row.path);
    }
  }
  const assertReviewed = () => {
    if (capture().stamp !== before.stamp
      || next && directories?.manager.projectSnapshot(target.id).stamp !== snapshot?.stamp) throw changed();
    checkNewRoots(services, before.root, additions);
  };
  assertReviewed();
  return { project, change, rows, snapshot, restore, assertReviewed };
}

export async function resumeProjectRefresh(services: HelperProjectServices, targetId: string, id: string, check: () => void) {
  const { directories, store } = services;
  const pending = () => store.findSetting("target", targetId, projectDirectoryRefresh)?.value === id;
  check();
  if (!pending()) return false;
  if (!directories) return true;
  try {
    await directories.refresh(targetId);
    check();
    if (pending()) store.deleteSetting("target", targetId, projectDirectoryRefresh);
    return false;
  } catch { check(); return true; }
}

export function saveProjectProfile<T>(services: HelperProjectServices, review: Awaited<ReturnType<typeof reviewProjectProfile>>,
  options: { id: string; check: () => void; active: AbortSignal; context?: BridgeToolCallContext;
    execute: (write: () => SavedProjectProfile) => OperationExecution<SavedProjectProfile>;
    present: (result: OperationExecution<SavedProjectProfile>) => Promise<T> }) {
  const { store, directories, publish, run } = services;
  const { project: { before, target, hostId, path }, change: { name, patch, directories: next }, snapshot, restore } = review;
  const { id, check, active, context, execute, present } = options;
  const checkReviewed = () => { check(); review.assertReviewed(); };
  return run(target.id, async () => {
    checkReviewed();
    if (restore && (await realpath(path).catch(() => undefined) !== path || !(await stat(path).catch(() => undefined))?.isDirectory())) {
      throw changed();
    }
    const replace = next && directories && snapshot ? await directories.manager.prepareProjectReplacement(target.id, snapshot.stamp, next, checkReviewed, active)
      .catch(() => { checkReviewed(); throw changed(); }) : undefined;
    checkReviewed();
    const displayName = name ?? target.displayName;
    let committed: bigint | undefined;
    const result = execute(() => {
      checkReviewed();
      const visibility = restore ? projectVisibilityMetadata(before.root, undefined) : undefined;
      const metadata = projectProfileMetadata(visibility ?? before.root.metadata, patch);
      const refresh = replace?.() === true;
      if (refresh) store.setSetting("target", target.id, projectDirectoryRefresh, id);
      if (displayName !== target.displayName || operationBodyHash(metadata) !== operationBodyHash(before.root.metadata)) {
        committed = store.upsertTarget({ ...target, displayName }, metadata).revision;
      }
      if (restore) for (const row of before.rows) {
        if (row === before.root || !hiddenWithProject(row)) continue;
        const next = projectVisibilityMetadata(row, undefined);
        if (next) store.upsertTarget(row.descriptor, next);
      }
      return { approved: true, saved: true, ...(refresh && { refresh: target.id }) };
    });
    if (committed !== undefined) {
      if (displayName !== target.displayName) {
        if (hostId) services.ssh!.publish(before.root, store.getTarget(target.id),
          patch.projectIcon === undefined && patch.projectNotificationsMuted === undefined);
        else publish(projectIdentity(before.root), path, displayName);
      }
      if (target.id === context?.targetId) context.acceptProjectProfile?.(committed, displayName, patch);
    }
    return await present(result);
  });
}

export async function projectInfoAction(services: HelperProjectServices, pending: Set<string>, action: ProjectInfoAction | "create_project",
  args: Fields, context: BridgeToolCallContext, owner: Owner, signal?: AbortSignal) {
  const { store, approve, redact, revoke } = services;
  const { connection, assertCurrent } = owner;
  assertCurrent();
  const projectKey = args.project_key;
  const project = captureProjectProfile(services, projectKey, action === "create_project");
  const { path, capture, before, location, target } = project;
  if (action === "get_project_icon") {
    const input = context.inputQueueItem;
    if (!services.workspaces) throw new SessionHelperError("HOST_NOT_READY", "Project icons are unavailable.");
    if (!input || !target.trusted) throw denied();
    const controller = new AbortController();
    const detach = revoke(connection.id, () => controller.abort());
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const check = () => {
      active.throwIfAborted();
      assertCurrent();
      if (capture().stamp !== before.stamp) throw changed();
    };
    const zh = persistedLocale(store) === "zh-CN";
    const ask = async (origin?: string) => {
      check();
      const approved = await approve({
        id: "helper-project-icon-" + randomUUID(), queueId: input.id, connectionId: connection.id, generation: context.generation,
        tool: action, assertCurrent: check,
        title: origin ? zh ? "联网查找项目图标？" : "Look online for a project icon?"
          : zh ? "允许读取其他项目的自动图标？" : "Read another project's automatic icon?",
        summary: [redact(location), ...(origin ? [redact(origin)] : []),
          zh ? "将向当前任务返回来源和缩略图，保留原设置。" : "Return the source and thumbnail to this task. Keep the current settings."].join("\n")
      }, active);
      check();
      if (!approved) throw denied();
      return true;
    };
    try {
      if (!before.rows.some(row => row.descriptor.id === context.targetId)) await ask();
      const icon = await resolveProjectArtwork({ store, target: before.root, workspaces: services.workspaces,
        signal: active, assertCurrent: check, ...(!owner.localOnly && { allowPublic: ask }) });
      check();
      return { icon: { ...icon, source: redact(icon.source) } };
    } finally { detach(); }
  }
  if (action === "get_project_info") return { project: readProjectProfile(services, project, projectKey) };
  const { requestIdentity, effectIdentity, inputQueueItem: input } = context;
  if (!input || !requestIdentity || !effectIdentity || !/^[a-f0-9]{64}$/u.test(requestIdentity)
    || !/^[a-f0-9]{64}$/u.test(effectIdentity)) throw denied();
  const restore = action === "create_project";
  const id = (restore ? "helper-create-project-" : "helper-update-project-info-") + requestIdentity;
  if (pending.has(id)) throw new SessionHelperError("REQUEST_PENDING", "This project change is in progress.");
  pending.add(id);
  const controller = new AbortController();
  const detach = revoke(connection.id, () => controller.abort());
  try {
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const check = () => { active.throwIfAborted(); assertCurrent(); };
    const operation = { id, kind: action, body: { effectIdentity, inputHash: operationBodyHash(args), targetId: target.id,
      sessionId: context.sessionId, generation: context.generation, inputId: input.id, runId: input.runId, attemptId: input.attemptId } };
    const execute = (write: () => SavedProjectProfile) => store.runAuthorizedOperation<SavedProjectProfile>(connection.id, connection.authKeyDigest, operation, write);
    const present = async ({ value, replayed }: ReturnType<typeof execute>) => {
      if (!value.approved) throw denied();
      const receipt = { saved: true, operation_id: id, replayed,
        ...(restore && { approved: true, device: "local", project_path: path, working_dir: path, project_key: projectKey }) };
      if (value.refresh && await resumeProjectRefresh(services, value.refresh, id, check)) return { ...receipt, runtime_refresh_pending: true };
      return receipt;
    };
    check();
    if (store.findOperation(id)) return await present(execute(() => { throw changed(); }));
    const review = await reviewProjectProfile(services, project, args, restore);
    const { change, rows } = review;
    const next = change.directories;
    const checkReviewed = () => { check(); review.assertReviewed(); };
    checkReviewed();
    const zh = persistedLocale(store) === "zh-CN";
    const approved = await approve({
      id: "helper-project-profile-" + randomUUID(), queueId: input.id, connectionId: connection.id, generation: context.generation,
      tool: action, assertCurrent: checkReviewed, ...(next && { risk: "high" as const }),
      title: restore ? zh ? "恢复并更新项目？" : "Restore and update the project?" : zh ? "保存项目设置？" : "Save project settings?",
      summary: describeProjectChange(zh, location, change, rows, redact)
    }, active);
    check();
    if (!approved) return await present(execute(() => ({ approved: false })));
    return await saveProjectProfile(services, review, { check, active, execute, id, present, context });
  } finally { detach(); pending.delete(id); }
}
