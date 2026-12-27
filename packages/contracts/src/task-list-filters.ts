export interface TaskCreator {
  readonly profileScope: string;
  readonly partnerId: string;
}

/** Missing = all creators. "none" removes Partner and group assistant work.
 * A positive selection always requires an exact owner and proven identity. */
export type TaskCreatorFilter = "none" | readonly TaskCreator[];

export function taskCreatorKey(creator: TaskCreator): string {
  return JSON.stringify([creator.profileScope, creator.partnerId]);
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function normalizeTaskCreatorFilter(value: unknown): TaskCreatorFilter | undefined {
  if (value === "none") return value;
  if (!Array.isArray(value)) return;
  const selected = new Map<string, TaskCreator>();
  for (const candidate of value as unknown[]) {
    if (!candidate || typeof candidate !== "object") continue;
    const { partnerId, profileScope } = candidate as Partial<TaskCreator>;
    if (!validKey(partnerId) || !validKey(profileScope)) continue;
    const creator = { profileScope, partnerId };
    selected.set(taskCreatorKey(creator), creator);
    if (selected.size === 2048) break;
  }
  return selected.size ? [...selected.values()] : undefined;
}

export function toggleTaskCreator(selected: TaskCreatorFilter | undefined, creator: TaskCreator): TaskCreatorFilter | undefined {
  const prior = selected === "none" ? [] : selected ?? [];
  const next = prior.filter(current => taskCreatorKey(current) !== taskCreatorKey(creator));
  if (next.length === prior.length) return [...prior, creator];
  return next.length ? next : undefined;
}

export function matchesTaskCreator(
  filter: TaskCreatorFilter | undefined,
  profileScope: string | undefined,
  origin?: { readonly partnerId?: string; readonly groupAssistant?: boolean }
): boolean {
  if (filter === undefined) return true;
  if (filter === "none") return !origin?.partnerId && !origin?.groupAssistant;
  return !!profileScope && !!origin?.partnerId
    && filter.some(creator => creator.profileScope === profileScope && creator.partnerId === origin.partnerId);
}

// Preserve scalar selections written by earlier clients. An empty selection
// means all Backends, represented by the caller's existing null or "all".
export type TaskBackendSelection = string | readonly string[];

export function taskBackendIds(value: TaskBackendSelection | null): readonly string[] {
  return typeof value === "string" ? value === "all" ? [] : [value] : value ?? [];
}

export function normalizeTaskBackendSelection(value: unknown): TaskBackendSelection | undefined {
  const keys = new Set<string>();
  for (const id of Array.isArray(value) ? value as unknown[] : [value]) {
    if (validKey(id) && id !== "all") keys.add(id);
    if (keys.size === 2048) break;
  }
  const unique = [...keys];
  return unique.length < 2 ? unique[0] : unique;
}

export function toggleTaskBackend(selection: TaskBackendSelection | null, id: string): TaskBackendSelection | undefined {
  const keys = taskBackendIds(selection);
  return normalizeTaskBackendSelection(keys.includes(id) ? keys.filter(key => key !== id) : [...keys, id]);
}

export interface TaskPluginInstance {
  readonly profileScope: string;
  readonly installationId: string;
}

export type TaskPluginFilter = "ordinary" | "plugins" | readonly TaskPluginInstance[];

export function normalizeTaskPluginFilter(value: unknown): TaskPluginFilter | undefined {
  if (value === "ordinary" || value === "plugins") return value;
  if (!Array.isArray(value)) return;
  const selected = new Map<string, TaskPluginInstance>();
  for (const candidate of value as unknown[]) {
    if (!candidate || typeof candidate !== "object") continue;
    const { installationId, profileScope } = candidate as Partial<TaskPluginInstance>;
    if (!validKey(installationId) || !validKey(profileScope)) continue;
    selected.set(JSON.stringify([profileScope, installationId]), { profileScope, installationId });
    if (selected.size === 2048) break;
  }
  return selected.size ? [...selected.values()] : undefined;
}

export function toggleTaskPlugin(filter: TaskPluginFilter | undefined, instance: TaskPluginInstance): TaskPluginFilter | undefined {
  const prior = typeof filter === "object" ? filter : [];
  const next = prior.filter(item => item.profileScope !== instance.profileScope || item.installationId !== instance.installationId);
  if (next.length === prior.length) return [...prior, instance];
  return next.length ? next : undefined;
}
