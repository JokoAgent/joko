import type { PermissionMode } from "./model.js";

const STORAGE_KEY = "joko.worker-creation-prefs.v1";
const MAX_OWNERS = 32;
const MAX_RECENT_ROLES = 12;
const MAX_ROLE_LENGTH = 128;
const MAX_ID_LENGTH = 256;

export interface WorkerCreationPrefs {
  readonly role?: string;
  readonly recentRoles: readonly string[];
  readonly modelKey?: string;
  readonly modelBackendId?: string;
  readonly taskModelGroupId?: string;
  readonly effort?: string;
  readonly fastMode?: boolean | "ultrafast";
  readonly permissionMode?: PermissionMode;
  readonly planMode?: boolean;
}

export interface WorkerCreationPrefsPatch {
  readonly role?: string;
  readonly modelKey?: string;
  readonly modelBackendId?: string;
  readonly taskModelGroupId?: string | null;
  readonly effort?: string;
  readonly fastMode?: boolean | "ultrafast";
  readonly permissionMode?: PermissionMode;
  readonly planMode?: boolean;
}

interface StoredPrefsMap {
  readonly format: 1;
  readonly byOwner: Record<string, WorkerCreationPrefs>;
}

const VALID_PERMISSIONS: ReadonlySet<string> = new Set<PermissionMode>([
  "ask",
  "acceptEdits",
  "auto",
  "bypassPermissions"
]);

export function readWorkerCreationPrefs(ownerKey: string): WorkerCreationPrefs | undefined {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  if (!normalizedOwner) return undefined;
  return readMap().byOwner[normalizedOwner];
}

export function saveWorkerCreationPrefs(ownerKey: string, patch: WorkerCreationPrefsPatch): WorkerCreationPrefs | undefined {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  if (!normalizedOwner) return undefined;
  const currentMap = readMap();
  const existing = currentMap.byOwner[normalizedOwner];
  const nextRole = patch.role !== undefined ? normalizeText(patch.role, MAX_ROLE_LENGTH) : existing?.role;
  const recentRoles = nextRole
    ? [nextRole, ...(existing?.recentRoles ?? []).filter((candidate) => candidate !== nextRole)].slice(0, MAX_RECENT_ROLES)
    : [...(existing?.recentRoles ?? [])];
  const nextGroup = patch.taskModelGroupId === null
    ? undefined
    : patch.taskModelGroupId !== undefined
      ? normalizeText(patch.taskModelGroupId, 96)
      : existing?.taskModelGroupId;
  const nextModelKey = patch.modelKey !== undefined
    ? normalizeModelKey(patch.modelKey)
    : existing?.modelKey;
  const nextBackend = patch.modelKey !== undefined
    ? normalizeText(patch.modelBackendId, MAX_ID_LENGTH)
    : existing?.modelBackendId;
  const nextEffort = patch.effort !== undefined
    ? normalizeText(patch.effort, 64)
    : existing?.effort;
  const nextFastMode = patch.fastMode !== undefined
    ? normalizeFastMode(patch.fastMode)
    : existing?.fastMode;
  const nextPermission = patch.permissionMode !== undefined
    ? normalizePermissionMode(patch.permissionMode)
    : existing?.permissionMode;
  const nextPlanMode = patch.planMode !== undefined
    ? Boolean(patch.planMode)
    : existing?.planMode;

  const updated: WorkerCreationPrefs = {
    ...(nextRole ? { role: nextRole } : {}),
    recentRoles,
    ...(nextGroup ? { taskModelGroupId: nextGroup } : {}),
    ...(nextModelKey ? { modelKey: nextModelKey } : {}),
    ...(nextModelKey && nextBackend ? { modelBackendId: nextBackend } : {}),
    ...(nextEffort ? { effort: nextEffort } : {}),
    ...(nextFastMode !== undefined ? { fastMode: nextFastMode } : {}),
    ...(nextPermission ? { permissionMode: nextPermission } : {}),
    ...(nextPlanMode !== undefined ? { planMode: nextPlanMode } : {})
  };

  const entries = Object.entries(currentMap.byOwner).filter(([key]) => key !== normalizedOwner);
  entries.push([normalizedOwner, updated]);
  const bounded = entries.slice(-MAX_OWNERS);
  writeMap({ format: 1, byOwner: Object.fromEntries(bounded) });
  return updated;
}

function readMap(): StoredPrefsMap {
  try {
    const storage = globalThis.window?.localStorage;
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return { format: 1, byOwner: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed["format"] !== 1 || !isRecord(parsed["byOwner"])) {
      return { format: 1, byOwner: {} };
    }
    const byOwner: Record<string, WorkerCreationPrefs> = {};
    for (const [owner, entry] of Object.entries(parsed["byOwner"])) {
      const normalizedOwner = normalizeOwnerKey(owner);
      if (!normalizedOwner) continue;
      const normalized = normalizePrefs(entry);
      if (normalized) byOwner[normalizedOwner] = normalized;
    }
    return { format: 1, byOwner };
  } catch {
    return { format: 1, byOwner: {} };
  }
}

function writeMap(map: StoredPrefsMap): void {
  try {
    globalThis.window?.localStorage?.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

function normalizePrefs(value: unknown): WorkerCreationPrefs | undefined {
  if (!isRecord(value)) return undefined;
  const role = normalizeText(value["role"], MAX_ROLE_LENGTH);
  const rawRecent = Array.isArray(value["recentRoles"]) ? value["recentRoles"] : [];
  const seen = new Set<string>();
  const recentRoles: string[] = [];
  for (const item of rawRecent) {
    const normalized = normalizeText(item, MAX_ROLE_LENGTH);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    recentRoles.push(normalized);
    if (recentRoles.length >= MAX_RECENT_ROLES) break;
  }
  const taskModelGroupId = normalizeText(value["taskModelGroupId"], 96);
  const modelKey = normalizeModelKey(value["modelKey"]);
  const modelBackendId = normalizeText(value["modelBackendId"], MAX_ID_LENGTH);
  const effort = normalizeText(value["effort"], 64);
  const fastMode = normalizeFastMode(value["fastMode"]);
  const permissionMode = normalizePermissionMode(value["permissionMode"]);
  const planMode = typeof value["planMode"] === "boolean" ? value["planMode"] : undefined;
  return {
    ...(role ? { role } : {}),
    recentRoles,
    ...(taskModelGroupId ? { taskModelGroupId } : {}),
    ...(modelKey ? { modelKey } : {}),
    ...(modelKey && modelBackendId ? { modelBackendId } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(planMode !== undefined ? { planMode } : {})
  };
}

function normalizeOwnerKey(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 512 ? trimmed : undefined;
}

function normalizeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function normalizeModelKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!value || value.length > MAX_ID_LENGTH * 2) return undefined;
  const separator = value.indexOf("\u0000");
  if (separator <= 0 || separator === value.length - 1 || value.indexOf("\u0000", separator + 1) !== -1) {
    return undefined;
  }
  return value;
}

function normalizeFastMode(value: unknown): boolean | "ultrafast" | undefined {
  if (value === true || value === false || value === "ultrafast") return value;
  return undefined;
}

function normalizePermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value === "string" && VALID_PERMISSIONS.has(value)) return value as PermissionMode;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
