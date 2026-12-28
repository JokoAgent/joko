import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";
import { TaskControlPeerProjectPageSchema, TaskControlPeerProjectSchema, type TaskControlPeerProjectPage,
  type TaskControlPeerProjectQuery } from "@joko/contracts";
import { isTargetDeleted, type OperationalStore, type StoredTarget } from "@joko/store";
import { mapWithConcurrency } from "@joko/worktree";
import { isPersonalDevelopmentTarget } from "./personal-development-purpose.js";
import { SessionHelperError } from "./session-helper-error.js";

const metadata = (row: StoredTarget) => row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : {};
const text = (value: string) => value.length > 0 && value.length <= 4096 && !/[\p{C}]/u.test(value);
const pathText = (value: string) => text(value) && (posix.isAbsolute(value) || win32.isAbsolute(value));
const hidden = (row: StoredTarget) => metadata(row).state === "archived";
const directoryExists = (path: string) => stat(path).then(info => info.isDirectory(), () => false);

export function visibleProject(row: StoredTarget, includeHidden = false, includeSsh = false) {
  const { descriptor: target } = row, meta = metadata(row);
  return !target.managed && (!target.remoteWorkspace || includeSsh && target.remoteWorkspace.kind === "ssh")
    && !isTargetDeleted(row) && !isPersonalDevelopmentTarget(row)
    && !target.id.startsWith("extension-team-target-") && meta.state !== "deleting" && (includeHidden || !hidden(row))
    && meta.partnerId == null && !(typeof meta.kind === "string" && /^(?:partner|plugin|extension)(?:_|$)/u.test(meta.kind));
}

export function projectIdentity(row: StoredTarget) {
  const key = metadata(row).workspaceId;
  return typeof key === "string" && key ? key : row.descriptor.id;
}

export const localProjectKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

// Different Backend variants can share one registered workspace. Never guess
// between independent registrations for the same path.
export function captureLocalProject(store: OperationalStore, path: string) {
  const rows = store.listTargets().filter(row => visibleProject(row, true)
    && isAbsolute(row.descriptor.workspaceRoot) && localProjectKey(row.descriptor.workspaceRoot) === localProjectKey(path));
  const root = rows.length === 1 ? rows[0] : rows.find(row => row.descriptor.id === projectIdentity(row));
  if (!root || root.descriptor.workspaceRoot !== path || rows.some(row => projectIdentity(row) !== projectIdentity(root))) {
    throw new SessionHelperError("PRECONDITION_FAILED", "The registered project changed. Check list_projects again.");
  }
  const stamp = JSON.stringify(rows.map(row => [row.descriptor.id, row.revision.toString()]).sort());
  return { root, rows, stamp };
}

// SSH workspaces have a separate service-node fallback directory. It must
// never participate in a key, a lookup, a permission summary or a reply.
export function captureSshProject(store: OperationalStore, hostId: string, path: string,
  hostRevision: (targetId: string, hostId: string) => bigint) {
  const unavailable = () => new SessionHelperError("PRECONDITION_FAILED", "Review the registered SSH project and Host.");
  const rows = store.listTargets().filter(row => {
    const binding = row.descriptor.remoteWorkspace;
    return visibleProject(row, true, true) && binding?.kind === "ssh" && binding.hostId === hostId && binding.workspaceRoot === path;
  });
  const root = rows.length === 1 ? rows[0] : rows.find(row => row.descriptor.id === projectIdentity(row));
  const binding = root?.descriptor.remoteWorkspace;
  if (!root || binding?.kind !== "ssh" || rows.some(row => {
    const item = row.descriptor.remoteWorkspace;
    return projectIdentity(row) !== projectIdentity(root) || item?.kind !== "ssh" || item.hostTargetId !== binding.hostTargetId;
  })) throw unavailable();
  const source = store.findTarget(binding.hostTargetId);
  if (!source || isTargetDeleted(source)) throw unavailable();
  let revision: bigint;
  try { revision = hostRevision(binding.hostTargetId, hostId); } catch { throw unavailable(); }
  if (revision < 1n) throw unavailable();
  const stamp = JSON.stringify([binding.hostTargetId, source.revision.toString(), revision.toString(),
    rows.map(row => [row.descriptor.id, row.revision.toString()]).sort()]);
  return { root, rows, stamp };
}

export function projectAddress(key: unknown, redact: (text: string) => string, paired = false) {
  const invalid = () => new SessionHelperError("INVALID_ARGS", "Use local:<absolute path> or remote:<encoded SSH Host ID>:<absolute path>.");
  if (typeof key !== "string" || !text(key) || key !== redact(key)) throw invalid();
  if (key.startsWith("local:") && (paired ? pathText : isAbsolute)(key.slice(6))) return { path: key.slice(6) };
  if (!key.startsWith("remote:")) throw invalid();
  const separator = key.indexOf(":", 7);
  if (separator <= 7) throw invalid();
  const encoded = key.slice(7, separator), path = key.slice(separator + 1);
  let hostId: string;
  try { hostId = decodeURIComponent(encoded); } catch { throw invalid(); }
  if (!text(hostId) || hostId !== redact(hostId) || encodeURIComponent(hostId) !== encoded
    || !posix.isAbsolute(path) || path !== posix.normalize(path) || path.length > 1 && path.endsWith("/")) throw invalid();
  return { hostId, path };
}

// Hiding a project changes navigation only. Keep the Backend variants together,
// without bringing back a variant that had already been independently archived.
export function projectVisibilityMetadata(row: StoredTarget, archivedAt: number | undefined) {
  const next = { ...metadata(row) };
  if (archivedAt !== undefined) {
    if (hidden(row)) return undefined;
    next.state = "archived";
    next.archivedAt = archivedAt;
    next.hiddenWithProject = projectIdentity(row);
  } else {
    if (!hidden(row)) return undefined;
    next.state = "active";
    delete next.archivedAt;
    delete next.hiddenWithProject;
  }
  return next;
}

export function hiddenWithProject(row: StoredTarget) {
  return metadata(row).hiddenWithProject === projectIdentity(row);
}

export function validProjectQuery(input: TaskControlPeerProjectQuery) {
  return !input.$unknown?.length && input.limit >= 1 && input.limit <= 500 && input.offset >= 0;
}

export function validProjectPage(query: TaskControlPeerProjectQuery, page: TaskControlPeerProjectPage) {
  const { projects, total } = page;
  return !page.$unknown?.length && pathText(page.projectsRoot) && projects.length <= Math.min(query.limit, Math.max(0, total - query.offset))
    && (projects.length > 0 || query.offset >= total) && new Set(projects.map(row => row.path)).size === projects.length
    && projects.every(row => !row.$unknown?.length && pathText(row.path) && text(row.directoryName)
      && (row.alias === undefined || text(row.alias)) && (query.includeHidden || !row.hidden)
      && row.lastUsedAtMs >= 0n && row.lastUsedAtMs <= BigInt(Number.MAX_SAFE_INTEGER));
}

function catalog(store: OperationalStore) {
  return store.listTargets().filter(row => visibleProject(row, true)
    && isAbsolute(row.descriptor.workspaceRoot) && text(row.descriptor.workspaceRoot));
}

function registeredParents(paths: readonly string[]) {
  const parents = new Map<string, { path: string; count: number }>();
  for (const root of paths) {
    const path = dirname(root);
    if (path === root) continue;
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    const row = parents.get(key) ?? { path, count: 0 };
    row.count++;
    parents.set(key, row);
  }
  return [...parents.values()].filter(item => item.count >= 2).sort((a, b) => b.count - a.count)[0]?.path;
}

// The query has no path input. Inspect only registered local projects, never a
// picker-supplied path, an SSH host, a managed dialogue or an owned worker.
export async function projectPage(store: OperationalStore, input: TaskControlPeerProjectQuery, check: () => void) {
  check();
  if (!validProjectQuery(input)) throw new SessionHelperError("INVALID_ARGS", "Choose a valid project page.");
  const targets = catalog(store);
  const versions = (rows: readonly StoredTarget[]) => JSON.stringify(rows.map(row => [row.descriptor.id, row.revision.toString()]));
  const groups = new Map<string, StoredTarget[]>();
  const used = new Map<string, number>();
  for (const { descriptor } of store.listSessions({ includeArchived: true, excludeHidden: true })) {
    used.set(descriptor.targetId, Math.max(used.get(descriptor.targetId) ?? 0, descriptor.updatedAt));
  }
  for (const row of targets) {
    const path = row.descriptor.workspaceRoot;
    const list = groups.get(path) ?? [];
    list.push(row);
    groups.set(path, list);
  }
  const projects = await mapWithConcurrency([...groups], 8, async ([path, rows]) => {
    check();
    const active = rows.filter(row => !hidden(row));
    const choices = active.length ? active : rows;
    const target = choices.find(row => projectIdentity(row) === row.descriptor.id) ?? choices[0]!;
    const directoryName = basename(path) || path;
    const alias = target.descriptor.displayName;
    const last = rows.reduce((time, row) => Math.max(time, used.get(row.descriptor.id) ?? row.createdAt), 0);
    return create(TaskControlPeerProjectSchema, { path, directoryName, hidden: !active.length,
      trusted: new Set(choices.map(projectIdentity)).size === 1 && choices.every(row => row.descriptor.trusted),
      ...(text(alias) && alias !== directoryName && { alias }), lastUsedAtMs: BigInt(last), exists: await directoryExists(path) });
  });
  check();
  projects.sort((a, b) => Number(b.lastUsedAtMs - a.lastUsedAtMs) || a.path.localeCompare(b.path));
  const inferred = registeredParents(projects.filter(row => !row.hidden && row.exists).map(row => row.path));
  const root = inferred ?? join(homedir(), "Projects");
  const visible = input.includeHidden ? projects : projects.filter(row => !row.hidden);
  const page = create(TaskControlPeerProjectPageSchema, { total: visible.length, projectsRoot: root,
    rootInferred: !!inferred, rootExists: await directoryExists(root) });
  check();
  if (versions(targets) !== versions(catalog(store))) throw new SessionHelperError("PRECONDITION_FAILED", "The project list changed.");
  let budget = 128 * 1024;
  for (const row of visible.slice(input.offset, input.offset + input.limit)) {
    budget -= toBinary(TaskControlPeerProjectSchema, row).length + 8;
    if (budget < 0) break;
    page.projects.push(row);
  }
  return page;
}

export function presentProjects(device: string, input: TaskControlPeerProjectQuery, page: TaskControlPeerProjectPage) {
  const offset = input.offset + page.projects.length;
  return { device, total: page.total, next_offset: offset < page.total ? offset : null,
    projects_root: { path: page.projectsRoot, source: page.rootInferred ? "inferred" : "default", exists: page.rootExists },
    projects: page.projects.map(row => ({
      project_path: row.path, working_dir: row.path, directory_name: row.directoryName, alias: row.alias ?? null,
      exists: row.exists, hidden: row.hidden, trusted: row.trusted, last_used_at: Number(row.lastUsedAtMs)
    })) };
}
