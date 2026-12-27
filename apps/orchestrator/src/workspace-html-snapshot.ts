import { createHash } from "node:crypto";
import { readWorkerWorkspaceBinding } from "./collaboration-worker-workspace.js";
import type { OperationalStore } from "@joko/store";
import type { WorkspacePreviewAuthority, WorkspaceService } from "./workspace-service.js";
import { WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, WorkspaceFilePreviewError } from "./workspace-service.js";

export interface WorkspaceHtmlSource {
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly expectedRevision: string;
}

interface WorkspaceHtmlRead {
  readonly store: OperationalStore;
  readonly workspaces: WorkspaceService;
  readonly sessionId: string;
  readonly source: WorkspaceHtmlSource;
  readonly assertConnection: () => void;
  readonly signal?: AbortSignal;
  readonly authority?: WorkspacePreviewAuthority;
  readonly readSignal?: AbortSignal;
}

function htmlSourceOwner(input: WorkspaceHtmlRead, sourceSessionGeneration?: bigint) {
  const { store, source } = input;
  const session = store.getSession(input.sessionId).descriptor;
  const target = store.getTarget(session.targetId);
  const metadata = target.metadata as { workspaceId?: unknown };
  const workerWorkspace = readWorkerWorkspaceBinding(store, session.id);
  const workspaceId = workerWorkspace?.workspaceId ?? session.worktree?.workspaceId ?? (typeof metadata.workspaceId === "string" ? metadata.workspaceId : target.descriptor.id);
  if (source.workspaceId !== workspaceId || !/\.(?:html?|xhtml)$/iu.test(source.relativePath)) {
    throw new WorkspaceFilePreviewError("The HTML file does not belong to this task workspace.", "invalid");
  }
  const validate = (authority?: WorkspacePreviewAuthority): void => {
    input.signal?.throwIfAborted();
    input.assertConnection();
    authority?.assertCurrent();
    const current = store.getSession(session.id).descriptor;
    if (sourceSessionGeneration !== undefined && sourceSessionGeneration !== BigInt(current.binding.generation)
      || current.targetId !== session.targetId || current.binding.generation !== session.binding.generation
      || current.binding.opaqueRef !== session.binding.opaqueRef || current.worktree?.workspaceId !== session.worktree?.workspaceId
      || JSON.stringify(readWorkerWorkspaceBinding(store, current.id)) !== JSON.stringify(workerWorkspace)
      || current.archived || current.deletedAt !== undefined || store.findPendingSessionLifecycleCleanup(session.id) !== undefined
      || store.getTarget(session.targetId).revision !== target.revision) {
      throw new WorkspaceFilePreviewError("The HTML preview owner changed. Open the file again.", "stale");
    }
  };
  validate(input.authority);
  const readSignal = input.signal === undefined ? input.readSignal : input.readSignal === undefined ? input.signal : AbortSignal.any([input.signal, input.readSignal]);
  readSignal?.throwIfAborted();
  return { validate, readSignal, workspaceId, session, target };
}

/** Repeated subresource reads fence the original registration, SSH owner and
 * file without creating another whole-document Blob for every request. */
export async function inspectWorkspaceHtmlSource(input: WorkspaceHtmlRead, sourceSessionGeneration: bigint) {
  const { validate, readSignal, workspaceId, session, target } = htmlSourceOwner(input, sourceSessionGeneration);
  const { source } = input;
  const reader = input.authority ?? await input.workspaces.capturePreviewAuthority(workspaceId, readSignal);
  validate(reader);
  readSignal?.throwIfAborted();
  const preview = await reader.preview(source.relativePath, 1, undefined, readSignal, "html-source");
  validate(reader);
  readSignal?.throwIfAborted();
  if (preview.entry.path !== source.relativePath || !preview.entry.revision || !Number.isSafeInteger(preview.entry.size)
    || preview.entry.size < 0 || preview.mediaType !== "text/html" && preview.mediaType !== "application/xhtml+xml") {
    throw new WorkspaceFilePreviewError("The HTML source is unavailable.", "unsupported");
  }
  const identity = [session.id, session.binding.generation, session.binding.opaqueRef, target.descriptor.id, target.revision.toString(),
    reader.identity, preview.entry.path, preview.entry.size, preview.mediaType, preview.entry.revision, preview.observedRevision];
  const expectedRevision = "workspace-html-source:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  if (source.expectedRevision && source.expectedRevision !== expectedRevision) {
    throw new WorkspaceFilePreviewError("The HTML source changed. Open the file again.", "stale");
  }
  return { file: { workspaceId, relativePath: source.relativePath, expectedRevision }, sourceByteSize: BigInt(preview.entry.size) };
}

/** The file remains a Workspace read, never a browser-owned filesystem read. */
export async function readWorkspaceHtmlSnapshot(input: WorkspaceHtmlRead): Promise<WorkspaceHtmlSnapshot> {
  const { source } = input;
  const { validate, readSignal, workspaceId } = htmlSourceOwner(input);
  const reader = input.authority ?? await input.workspaces.capturePreviewAuthority(workspaceId, readSignal);
  const guard = () => validate(reader);
  guard();
  readSignal?.throwIfAborted();
  const preview = await reader.preview(source.relativePath, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, readSignal);
  guard();
  readSignal?.throwIfAborted();
  const mediaType = preview.mediaType === "application/xhtml+xml" ? "application/xhtml+xml" as const
    : preview.mediaType === "text/html" ? "text/html" as const : undefined;
  if (preview.text === undefined || preview.truncated || mediaType === undefined
    || Buffer.byteLength(preview.text, "utf8") > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
    throw new WorkspaceFilePreviewError("HTML previews require a complete UTF-8 file of at most 2 MiB.", "unsupported");
  }
  const revision = `workspace-html:${createHash("sha256").update(JSON.stringify([reader.identity, preview.entry.path, preview.entry.revision])).digest("hex")}`;
  if (source.expectedRevision !== "" && source.expectedRevision !== revision) {
    throw new WorkspaceFilePreviewError("The HTML file changed. Open the file again.", "stale");
  }
  return {
    file: { workspaceId, relativePath: preview.entry.path, expectedRevision: revision }, html: preview.text, mediaType, assertCurrent: guard,
    reload: async (signal) => {
      guard(); signal.throwIfAborted();
      const next = await readWorkspaceHtmlSnapshot({ ...input, authority: reader, readSignal: signal, source: { ...source, expectedRevision: "" } });
      guard(); signal.throwIfAborted();
      return next;
    },
    readDocument: async (path, signal) => {
      const currentSignal = input.signal === undefined ? signal : AbortSignal.any([input.signal, signal]);
      guard(); currentSignal.throwIfAborted();
      if (!validHtmlPath(path)) {
        throw new WorkspaceFilePreviewError("Invalid HTML document path.", "invalid");
      }
      const document = await reader.preview(path, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, currentSignal);
      guard(); currentSignal.throwIfAborted();
      const documentMediaType = document.mediaType === "application/xhtml+xml" ? "application/xhtml+xml" as const
        : document.mediaType === "text/html" ? "text/html" as const : undefined;
      if (document.text === undefined || document.truncated || documentMediaType === undefined
        || Buffer.byteLength(document.text, "utf8") > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
        throw new WorkspaceFilePreviewError("HTML previews require a complete UTF-8 file of at most 2 MiB.", "unsupported");
      }
      return { html: document.text, mediaType: documentMediaType };
    },
    readResource: async (path, signal) => {
      const currentSignal = input.signal === undefined ? signal : AbortSignal.any([input.signal, signal]);
      guard(); currentSignal.throwIfAborted();
      if (!validWorkspaceReadPath(path)) {
        throw new WorkspaceFilePreviewError("Invalid HTML resource path.", "invalid");
      }
      const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
      const mediaType = HTML_RESOURCE_MEDIA.get(extension);
      if (mediaType === undefined) throw new WorkspaceFilePreviewError("Unsupported HTML resource type.", "unsupported");
      const resource = await reader.preview(path, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, currentSignal);
      guard(); currentSignal.throwIfAborted();
      const body = resource.bytes ?? (resource.text === undefined ? undefined : Buffer.from(resource.text, "utf8"));
      if (resource.truncated || body === undefined || body.byteLength > 2 * 1024 * 1024) {
        throw new WorkspaceFilePreviewError("HTML resources require complete files of at most 2 MiB.", "unsupported");
      }
      return { body, mediaType };
    }
  };
}

export interface WorkspaceHtmlSnapshot {
  readonly file: WorkspaceHtmlSource;
  readonly html: string;
  readonly mediaType: "text/html" | "application/xhtml+xml";
  readonly assertCurrent: () => void;
  readonly reload: (signal: AbortSignal) => Promise<WorkspaceHtmlSnapshot>;
  readonly readDocument: (path: string, signal: AbortSignal) => Promise<{ readonly html: string; readonly mediaType: "text/html" | "application/xhtml+xml" }>;
  readonly readResource: (path: string, signal: AbortSignal) => Promise<{ readonly body: Buffer; readonly mediaType: string }>;
}

function validWorkspaceReadPath(path: string): boolean {
  return path.length > 0 && path.length <= 4_096 && !path.startsWith("/") && !/[\\:\x00-\x1f]/u.test(path)
    && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function validHtmlPath(path: string): boolean {
  return validWorkspaceReadPath(path) && /\.(?:html?|xhtml)$/iu.test(path);
}

const HTML_RESOURCE_MEDIA = new Map([
  [".css", "text/css"], [".js", "text/javascript"], [".mjs", "text/javascript"],
  [".json", "application/json"], [".wasm", "application/wasm"],
  [".woff", "font/woff"], [".woff2", "font/woff2"], [".ttf", "font/ttf"], [".otf", "font/otf"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"],
  [".webp", "image/webp"], [".avif", "image/avif"], [".bmp", "image/bmp"], [".ico", "image/x-icon"], [".svg", "image/svg+xml"],
  [".mp3", "audio/mpeg"], [".wav", "audio/wav"], [".ogg", "audio/ogg"], [".oga", "audio/ogg"],
  [".m4a", "audio/mp4"], [".aac", "audio/aac"], [".flac", "audio/flac"], [".opus", "audio/ogg"],
  [".mp4", "video/mp4"], [".m4v", "video/x-m4v"], [".mov", "video/quicktime"],
  [".webm", "video/webm"], [".avi", "video/x-msvideo"], [".mkv", "video/x-matroska"]
]);
