import { equals } from "@bufbuild/protobuf";
import { base64Encode } from "@bufbuild/protobuf/wire";
import {
  CapabilitySupport,
  FileKind,
  SessionState,
  SessionWorktreeState,
  TargetState,
  WorkspaceLocationSchema,
  capabilityNames,
  fileNameSupportsTextPreview,
  isDrawioFilePath,
  type Artifact,
  type BackendDescriptor,
  type FileRevision,
  type Session,
  type Snapshot,
  type WorkspaceDescriptor,
  type WorkspaceEntry,
  type WorkspaceSearchMatch
} from "@joko/contracts";
import type { MobileModelPreviewLease } from "./mobile-model-preview";
import type { MobilePdfPreviewLease } from "./mobile-pdf-preview";
import type { MobileFilesPreviewPager } from "./mobile-files-preview-pager";
import type { MobileAudioMetadataView } from "./mobile-audio-metadata";

export type MobileFilesLocation =
  | { readonly kind: "workspace"; readonly path: string }
  | { readonly kind: "generated" };

export type MobileFilesSearchMode = "name" | "content";

export interface MobileWorkspaceAuthority {
  readonly sessionId: string;
  readonly targetId: string;
  readonly backendId: string;
  readonly workspace: WorkspaceDescriptor;
  readonly watchSupported: boolean;
  readonly key: string;
}

export type MobileFileSearchResult =
  | { readonly kind: "workspace-name"; readonly relativePath: string }
  | { readonly kind: "workspace-content"; readonly match: WorkspaceSearchMatch }
  | { readonly kind: "artifact"; readonly artifact: Artifact };

export type MobileFilesComposerSource =
  | { readonly kind: "workspace-entry"; readonly entry: WorkspaceEntry }
  | { readonly kind: "search-result"; readonly result: MobileFileSearchResult }
  | { readonly kind: "artifact"; readonly artifact: Artifact };

export type MobileFilesComposerInput = MobileFilesComposerSource | {
  readonly kind: "current-directory";
  readonly location: Extract<MobileFilesLocation, { readonly kind: "workspace" }>;
  readonly authorityKey: string;
  readonly revision: string;
};

export type MobileFilesComposerResult = "attachment" | "reference";

interface MobilePreviewBase {
  readonly title: string;
  readonly fileName?: string;
  readonly sourceLabel: string;
  readonly workspacePath?: string;
  readonly mediaType: string;
  readonly byteSize: bigint;
  readonly revisionKey: string;
}

export type MobileFilePreview =
  | (MobilePreviewBase & {
      readonly kind: "loading";
    })
  | (MobilePreviewBase & {
      readonly kind: "text";
      readonly workspaceEntry?: WorkspaceEntry;
      readonly text: string;
      readonly pages?: import("./mobile-text-pages").MobileTextPages;
      readonly languageId: string;
      readonly startByte: bigint;
      readonly endByte: bigint;
      readonly totalLines: number;
      readonly truncated: boolean;
      readonly focusLine?: number;
      readonly focusColumn?: number;
    })
  | (MobilePreviewBase & {
      readonly kind: "image";
      readonly dataUri: string;
      readonly altText: string;
      readonly widthPixels: number;
      readonly heightPixels: number;
    })
  | (MobilePreviewBase & {
      readonly kind: "media";
      readonly leaseId: string;
      readonly profileId: string;
      readonly uri: string;
      readonly fileName: string;
      readonly mediaKind: "audio" | "video";
      readonly audioMetadata?: MobileAudioMetadataView;
      readonly localByteSize: number;
      readonly sha256Hex: string;
    })
  | (MobilePreviewBase & {
      readonly kind: "pdf";
    } & MobilePdfPreviewLease)
  | (MobilePreviewBase & {
      readonly kind: "model";
    } & MobileModelPreviewLease)
  | (MobilePreviewBase & {
      readonly kind: "unsupported";
      readonly reason: string | { readonly kind: "pdf-too-large"; readonly limitMiB: number };
    })
  | (MobilePreviewBase & {
      readonly kind: "error";
      readonly reason: string;
    });

export function isMobileWorkspaceMermaid(preview: MobileFilePreview | undefined): boolean {
  return preview?.kind === "text" && /\.(?:mmd|mermaid)$/iu.test(preview.workspaceEntry?.relativePath ?? "");
}

export function isMobileWorkspaceDrawio(preview: MobileFilePreview | undefined): boolean {
  return preview?.kind === "text" && isDrawioFilePath(preview.workspaceEntry?.relativePath ?? preview.fileName ?? "");
}

export interface MobileFilesState {
  readonly open: boolean;
  readonly status: "idle" | "loading" | "ready" | "offline" | "error";
  readonly authorityKey?: string;
  readonly sessionId?: string;
  readonly workspace?: WorkspaceDescriptor;
  readonly location: MobileFilesLocation;
  readonly entries: readonly WorkspaceEntry[];
  readonly directoryRevision?: string;
  readonly fileIndex: readonly string[];
  readonly fileIndexRevision?: string;
  readonly fileIndexTruncated: boolean;
  readonly artifacts: readonly Artifact[];
  readonly artifactsRevision?: string;
  readonly searchQuery: string;
  readonly searchMode: MobileFilesSearchMode;
  readonly searchCaseSensitive: boolean;
  readonly searchStatus: "idle" | "searching" | "ready" | "error";
  readonly searchResults: readonly MobileFileSearchResult[];
  readonly searchTruncated: boolean;
  readonly searchTotalFiles: number;
  readonly searchError?: string;
  readonly preview?: MobileFilePreview;
  readonly previewPager?: MobileFilesPreviewPager;
  readonly watchStatus: "idle" | "watching" | "unavailable" | "error";
  readonly watchError?: string;
  readonly error?: string;
}

export function emptyMobileFilesState(): MobileFilesState {
  return {
    open: false,
    status: "idle",
    location: { kind: "workspace", path: "" },
    entries: [],
    fileIndex: [],
    fileIndexTruncated: false,
    artifacts: [],
    searchQuery: "",
    searchMode: "name",
    searchCaseSensitive: false,
    searchStatus: "idle",
    searchResults: [],
    searchTruncated: false,
    searchTotalFiles: 0,
    watchStatus: "idle"
  };
}

function unique<T>(items: readonly T[], matches: (item: T) => boolean): T | undefined {
  const rows = items.filter(matches);
  return rows.length === 1 ? rows[0] : undefined;
}

function sessionDirectory(session: Session, projectId: string) {
  const local = session.localWorkspace;
  const tree = session.worktree;
  if (!local && !tree) return { id: projectId, binding: "" };
  if (session.archived || session.state === SessionState.CLOSED || session.state === SessionState.ARCHIVED
    || tree && (!tree.leaseId || tree.checkoutPending || tree.state !== SessionWorktreeState.ACTIVE)
    || local && tree && local.workspaceId !== tree.workspaceId) return undefined;
  // A Worker can be scoped to a subdirectory inside its own checkout.
  const id = local?.workspaceId ?? tree?.workspaceId;
  const path = local?.path ?? tree?.workingPathDisplay;
  if (!id || id === projectId || !path) return undefined;
  return { id, path, binding: JSON.stringify([id, local?.path, tree?.leaseId, tree?.workingPathDisplay]) };
}

/** Project registration and task registration are distinct, even for the same Target. */
export function resolveMobileTaskWorkspace(owner: Snapshot, detail: Snapshot | undefined, selectedId: string) {
  const ownerSession = unique(owner.sessions, item => item.sessionId === selectedId);
  const session = detail ? unique(detail.sessions, item => item.sessionId === selectedId) : ownerSession;
  if (!ownerSession || !session || ownerSession.targetId !== session.targetId || ownerSession.backendId !== session.backendId
    || detail && owner.generation !== detail.generation
    || ownerSession.nativeBinding?.runtimeGeneration !== session.nativeBinding?.runtimeGeneration
    || entityKey(ownerSession.version) !== entityKey(session.version)) return undefined;
  const ownerTarget = unique(owner.targets, item => item.targetId === session.targetId);
  const target = detail ? unique(detail.targets, item => item.targetId === session.targetId) : ownerTarget;
  if (!ownerTarget || !target || !target.workspaceId || ownerTarget.workspaceId !== target.workspaceId
    || ownerTarget.backendId !== target.backendId || entityKey(ownerTarget.version) !== entityKey(target.version)) return undefined;
  const directory = sessionDirectory(session, target.workspaceId);
  if (!directory || directory.binding !== sessionDirectory(ownerSession, target.workspaceId)?.binding) return undefined;
  const matches = (item: WorkspaceDescriptor) => item.workspaceId === directory.id && item.targetId === target.targetId;
  const ownerWorkspace = unique(owner.workspaces, matches);
  const workspace = detail ? unique(detail.workspaces, matches) : ownerWorkspace;
  if (!ownerWorkspace || !workspace || entityKey(ownerWorkspace.version) !== entityKey(workspace.version)
    || ownerWorkspace.serverPathDisplay !== workspace.serverPathDisplay || ownerWorkspace.trusted !== workspace.trusted
    || ownerWorkspace.location !== workspace.location && (!ownerWorkspace.location || !workspace.location
      || !equals(WorkspaceLocationSchema, ownerWorkspace.location, workspace.location))) return undefined;
  if (directory.binding && (!detail || ownerTarget.state !== TargetState.ACTIVE || target.state !== TargetState.ACTIVE
    || !workspace.trusted || !workspace.location?.kind.case || directory.path !== workspace.serverPathDisplay)) return undefined;
  return { session, ownerTarget, target, ownerWorkspace, workspace, binding: directory.binding };
}

export function resolveMobileWorkspaceAuthority(
  owner: Snapshot | undefined,
  detail: Snapshot | undefined,
  selectedId: string | undefined
): MobileWorkspaceAuthority | undefined {
  if (!owner || !selectedId) return undefined;
  const resolved = resolveMobileTaskWorkspace(owner, detail, selectedId);
  if (!resolved || resolved.target.backendId !== resolved.session.backendId) return undefined;
  const { session, target, workspace, binding } = resolved;
  const ownerBackend = unique(owner.backends, item => item.backendId === session.backendId);
  const backend = detail ? unique(detail.backends, item => item.backendId === session.backendId) : ownerBackend;
  if (!ownerBackend || !backend
    || !supports(ownerBackend, capabilityNames.workspaceFiles)
    || !supports(backend, capabilityNames.workspaceFiles)) return undefined;

  const key = [
    owner.generation.toString(10),
    detail?.generation.toString(10) ?? "",
    selectedId,
    entityKey(session.version),
    session.nativeBinding?.runtimeGeneration.toString(10) ?? "",
    target.targetId,
    entityKey(target.version),
    workspace.workspaceId,
    binding,
    entityKey(workspace.version),
    entityKey(ownerBackend.entityVersion),
    entityKey(backend.entityVersion)
  ].join("\u001f");
  return {
    sessionId: selectedId,
    targetId: target.targetId,
    backendId: backend.backendId,
    workspace,
    watchSupported: supports(backend, capabilityNames.workspaceFilesWatch),
    key
  };
}

export function canonicalWorkspacePath(value: string, allowRoot = false, allowLiteralBackslash = false): string {
  if (allowRoot && value === "") return "";
  if (
    value === ""
    || value.startsWith("/")
    || value.endsWith("/")
    || !allowLiteralBackslash && value.includes("\\")
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) throw new Error("The Joko node returned a non-canonical workspace path.");
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error("The Joko node returned a non-canonical workspace path.");
  }
  return value;
}

export function workspaceParentPath(value: string, allowLiteralBackslash = false): string {
  const path = canonicalWorkspacePath(value, true, allowLiteralBackslash);
  if (path === "") return "";
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

export function workspaceBasename(value: string, allowLiteralBackslash = false): string {
  const path = canonicalWorkspacePath(value, false, allowLiteralBackslash);
  return path.slice(path.lastIndexOf("/") + 1);
}

export function workspaceEntryRevisionKey(revision: FileRevision | undefined): string {
  if (!revision?.opaqueRevision) throw new Error("The Joko node returned an unfenced workspace file.");
  const modified = revision.modifiedAt === undefined
    ? ""
    : `${revision.modifiedAt.seconds.toString(10)}.${revision.modifiedAt.nanos}`;
  return [revision.opaqueRevision, revision.sha256Hex, revision.byteSize.toString(10), modified].join(":");
}

export function workspaceSearchEntryRevision(match: WorkspaceSearchMatch): FileRevision | undefined {
  return match.entryRevision ?? match.revision;
}

export function sortWorkspaceEntries(entries: readonly WorkspaceEntry[], allowLiteralBackslash = false): WorkspaceEntry[] {
  return [...entries].sort((left, right) => {
    const leftDirectory = left.kind === FileKind.DIRECTORY;
    const rightDirectory = right.kind === FileKind.DIRECTORY;
    if (leftDirectory !== rightDirectory) return leftDirectory ? -1 : 1;
    return compareDisplay(left.displayName || workspaceBasename(left.relativePath, allowLiteralBackslash),
      right.displayName || workspaceBasename(right.relativePath, allowLiteralBackslash));
  });
}

export function sortArtifacts(artifacts: readonly Artifact[]): Artifact[] {
  return [...artifacts].sort((left, right) => {
    const title = compareDisplay(artifactTitle(left), artifactTitle(right));
    if (title !== 0) return title;
    const leftCreated = left.createdAt?.seconds ?? 0n;
    const rightCreated = right.createdAt?.seconds ?? 0n;
    if (leftCreated !== rightCreated) return leftCreated > rightCreated ? -1 : 1;
    return left.artifactId < right.artifactId ? -1 : left.artifactId > right.artifactId ? 1 : 0;
  });
}

export function filterWorkspaceFileNames(
  paths: readonly string[],
  artifacts: readonly Artifact[],
  query: string,
  caseSensitive: boolean
): { results: MobileFileSearchResult[]; totalMatches: number } {
  const searchText = (value: string) => (caseSensitive ? value : value.toLowerCase()).normalize("NFC");
  const needle = searchText(query.trim());
  if (!needle) return { results: [], totalMatches: 0 };
  const ranked: { relativePath: string; rank: number }[] = [];
  for (const relativePath of paths) {
    const name = searchText(workspaceBasename(relativePath));
    if (name.startsWith(needle)) ranked.push({ relativePath, rank: 0 });
    else if (name.includes(needle)) ranked.push({ relativePath, rank: 1 });
    else if (searchText(relativePath).includes(needle)) ranked.push({ relativePath, rank: 2 });
  }
  ranked.sort((left, right) => left.rank - right.rank || left.relativePath.length - right.relativePath.length
    || compareDisplay(left.relativePath, right.relativePath));
  const files = ranked.slice(0, 50).map(({ relativePath }) => ({ kind: "workspace-name" as const, relativePath }));
  const generated: MobileFileSearchResult[] = sortArtifacts(artifacts)
    .filter((artifact) => searchText(artifactTitle(artifact)).includes(needle))
    .map((artifact) => ({ kind: "artifact" as const, artifact }));
  return { results: [...files, ...generated], totalMatches: ranked.length + generated.length };
}

export function artifactTitle(artifact: Artifact): string {
  return artifact.title.trim() || artifact.blob?.fileName.trim() || "Generated file";
}

export function isTextMediaType(value: string): boolean {
  const mediaType = normalizeMediaType(value);
  return mediaType.startsWith("text/")
    || mediaType === "application/json"
    || mediaType === "application/ld+json"
    || mediaType === "application/xml"
    || mediaType === "application/yaml"
    || mediaType === "application/x-yaml"
    || mediaType === "application/javascript"
    || mediaType.endsWith("+json")
    || mediaType.endsWith("+xml");
}

export function normalizeMediaType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLocaleLowerCase();
}

export function isTextFilePreviewMetadata(mediaType: string, fileName: string): boolean {
  return isTextMediaType(mediaType)
    || (normalizeMediaType(mediaType) === "application/octet-stream" && fileNameSupportsTextPreview(fileName));
}

export function bytesToDataUri(bytes: Uint8Array, mediaType: string): string {
  return `data:${normalizeMediaType(mediaType)};base64,${base64Encode(bytes)}`;
}

function supports(backend: BackendDescriptor, name: string): boolean {
  return backend.capabilities?.capabilities.some((item) => item.name === name && item.support === CapabilitySupport.SUPPORTED) === true;
}

function entityKey(version: WorkspaceDescriptor["version"]): string {
  return `${version?.generation ?? ""}:${version?.revision?.etag ?? ""}:${version?.revision?.value ?? ""}`;
}

function compareDisplay(left: string, right: string): number {
  const folded = left.toLocaleLowerCase().localeCompare(right.toLocaleLowerCase(), "en", { numeric: true });
  return folded !== 0 ? folded : left.localeCompare(right, "en", { numeric: true });
}
