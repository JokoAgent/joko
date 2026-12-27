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
