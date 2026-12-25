import type { WorktreeSparseProfiles } from "./gen/joko/v1/service_pb.js";

/** Serializable choice shared by clients. Never store a list of checkout paths in a draft. */
export interface WorktreeProfileChoice {
  readonly id: string;
  readonly revision: string;
}

export interface WorktreeSparseCatalog {
  readonly profiles: readonly {
    readonly selection: WorktreeProfileChoice;
    readonly label?: string;
    readonly summary?: string;
    readonly pathCount: number;
  }[];
  readonly defaultProfile?: string;
  readonly unavailable: boolean;
}

export function mapSparseProfiles(
  value: WorktreeSparseProfiles,
  invalid: () => Error = () => new Error("The project checkout profile catalog is invalid.")
): WorktreeSparseCatalog {
  if (value.profiles.length > 64 || value.unavailable && value.profiles.length) throw invalid();
  const ids = new Set<string>();
  const profiles = value.profiles.map(item => {
    if (!item.selection) throw invalid();
    const selection = { id: item.selection.id, revision: item.selection.revision };
    if (!validSparseProfile(selection) || ids.has(selection.id) || !Number.isInteger(item.pathCount)
      || item.pathCount < 1 || item.pathCount > 512 || (item.label?.length ?? 0) > 80 || (item.summary?.length ?? 0) > 300) throw invalid();
    ids.add(selection.id);
    return { selection, pathCount: item.pathCount,
      ...(item.label && { label: item.label }), ...(item.summary && { summary: item.summary }) };
  });
  if (value.defaultProfile !== undefined && !ids.has(value.defaultProfile)) throw invalid();
  return { profiles, unavailable: value.unavailable, ...(value.defaultProfile && { defaultProfile: value.defaultProfile }) };
}

export function validSparseProfile(value: unknown): value is WorktreeProfileChoice {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const profile = value as Partial<WorktreeProfileChoice>;
  return typeof profile.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(profile.id)
    && typeof profile.revision === "string" && /^[a-f0-9]{64}$/u.test(profile.revision);
}

export function sameSparseProfile(
  left?: WorktreeProfileChoice | null, right?: WorktreeProfileChoice | null
): boolean {
  return left?.id === right?.id && left?.revision === right?.revision;
}

export function resolveSparseProfile(
  catalog: WorktreeSparseCatalog | undefined,
  preference: WorktreeProfileChoice | null | undefined
): WorktreeProfileChoice | null | undefined {
  // Keep the original revision visible if it changed. Only an explicit user
  // choice may replace a saved scope with the new definition or a full tree.
  if (preference !== undefined) return preference;
  if (!catalog || catalog.unavailable) return undefined;
  return catalog.profiles.find(item => item.selection.id === catalog.defaultProfile)?.selection;
}

export function sparseProfileUnavailable(
  catalog: WorktreeSparseCatalog | undefined, choice: WorktreeProfileChoice | null | undefined
): boolean {
  if (choice === null) return false;
  if (choice === undefined) return catalog?.unavailable === true;
  return !catalog || catalog.unavailable || !catalog.profiles.some(item => sameSparseProfile(item.selection, choice));
}
