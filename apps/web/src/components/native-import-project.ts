import type { BackendView, TargetView, WorkspaceView } from "../model.js";

export interface NativeImportProject {
  readonly id: string;
  readonly name: string;
  readonly backendId: string;
  readonly directory: string;
  readonly scopeKey: string;
}

export function nativeImportProject(
  target: TargetView | undefined, workspace: WorkspaceView | undefined, backend: BackendView | undefined, externalHistory: boolean
): NativeImportProject | undefined {
  if (!target || !workspace || !backend || target.id === "" || target.archived || target.error !== undefined
    || !target.trusted || target.remoteWorkspace !== undefined || target.workspaceId !== workspace.id
    || !workspace.trusted || workspace.remoteWorkspace !== undefined || workspace.kind !== "userProject"
    || !workspace.serverPath.trim() || target.backendId !== backend.id
    || !externalHistory && backend.capabilities.get("session.catalog")?.supported !== true) return undefined;
  return {
    id: target.id, name: target.name, backendId: backend.id, directory: workspace.serverPath,
    scopeKey: JSON.stringify([target.id, backend.id, workspace.id, workspace.serverPath])
  };
}

export function importProjectIdFromHash(hash: string): string | undefined {
  const query = hash.indexOf("?");
  if (query < 0) return undefined;
  const ids = new URLSearchParams(hash.slice(query + 1)).getAll("project");
  // An empty or ambiguous project link must never turn into an unrestricted scan.
  return ids.length === 0 ? undefined : ids.length === 1 ? ids[0] : "";
}

export function importJobIdFromHash(hash: string): string | undefined {
  const query = hash.indexOf("?");
  if (query < 0) return undefined;
  const jobs = new URLSearchParams(hash.slice(query + 1)).getAll("job");
  if (jobs.length === 0) return undefined;
  return jobs.length === 1 && /^[A-Za-z0-9._:-]{1,160}$/u.test(jobs[0]!) ? jobs[0] : "";
}

export function withoutImportProject(hash: string): string {
  const query = hash.indexOf("?");
  const params = new URLSearchParams(query < 0 ? "" : hash.slice(query + 1));
  params.delete("project");
  return `#/settings/import${params.size === 0 ? "" : `?${params}`}`;
}
