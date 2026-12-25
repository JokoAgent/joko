import type { WorktreeSparseCatalog, WorktreeSparseProfileSelection } from "./model.js";

export function validSparseProfile(value: unknown): value is WorktreeSparseProfileSelection {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const profile = value as Partial<WorktreeSparseProfileSelection>;
  return typeof profile.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(profile.id)
    && typeof profile.revision === "string" && /^[a-f0-9]{64}$/u.test(profile.revision);
}

export function sameSparseProfile(
  left?: WorktreeSparseProfileSelection | null, right?: WorktreeSparseProfileSelection | null
): boolean {
  return left?.id === right?.id && left?.revision === right?.revision;
}

export function resolveSparseProfile(
  catalog: WorktreeSparseCatalog | undefined,
  preference: WorktreeSparseProfileSelection | null | undefined
): WorktreeSparseProfileSelection | null | undefined {
  // Keep the original revision visible if it changed. Only an explicit user
  // choice may replace a saved scope with the new definition or a full tree.
  if (preference !== undefined) return preference;
  if (!catalog || catalog.unavailable) return undefined;
  return catalog.profiles.find(item => item.selection.id === catalog.defaultProfile)?.selection;
}

export function sparseProfileUnavailable(
  catalog: WorktreeSparseCatalog | undefined, choice: WorktreeSparseProfileSelection | null | undefined
): boolean {
  if (choice === null) return false;
  if (choice === undefined) return catalog?.unavailable === true;
  return !catalog || catalog.unavailable || !catalog.profiles.some(item => sameSparseProfile(item.selection, choice));
}
