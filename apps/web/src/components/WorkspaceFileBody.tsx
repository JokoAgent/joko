import { ArtifactDownloadButton } from "./ArtifactDownloadButton.js";
import {
  delimitedSeparatorForPath,
  isDrawioFilePath,
  isHtmlFilePath,
  isHtmlMediaType,
  isXlsxSpreadsheetPath,
  WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES
} from "@joko/contracts";
import { Download, ExternalLink, File, FileCode2, FileImage, FileText, FolderOpen, ImageOff, Maximize2 } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode
} from "react";

import type { AppController } from "../controller.js";
import {
  eventMatchesAppShortcut,
  type AppShortcutOverrides,
  type AppShortcutPlatform
} from "../app-shortcuts.js";
import { translate } from "../i18n.js";
import { nativeWorkspaceFileSourceAvailable, openNativeWorkspaceFileSource } from "../native-file-actions.js";
import type {
  ComposerFileSelectionQuoteDraft,
  ComposerSelectionQuoteDraft,
  WorkspaceFilePreviewView
} from "../model.js";
import { workspaceDocumentController } from "../workspace-document-controller.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { applyWorkspaceFileWriteReceipt, isWorkspaceFileStaleError, workspaceFileEditorPreview, type WorkspaceFileReconnectDraft, type WorkspaceFileSaveDraft } from "./workspace-file-editor.js";
import {
  WorkspaceFileEditorPane,
  type WorkspaceFileEditorPaneHandle
} from "./WorkspaceFileEditorPane.js";
import { WorkspaceDrawioPreview } from "./WorkspaceDrawioPreview.js";
import { WorkspaceHtmlPreview } from "./WorkspaceHtmlPreview.js";
import { WORKSPACE_HTML_MAX_BYTES } from "./workspace-html-resources.js";
import {
  WorkspaceDocumentSearchBar,
  type WorkspaceDocumentSearchBarLabels
} from "./WorkspaceDocumentSearchBar.js";
import { WorkspaceImageLightbox, type WorkspaceImageLightboxLabels } from "./WorkspaceImageLightbox.js";
import { WorkspaceModelLightbox, type WorkspaceModelLightboxLabels } from "./WorkspaceModelLightbox.js";
import { WorkspaceModelViewer } from "./WorkspaceModelViewer.js";
import { WorkspaceMarkdownImageHost } from "./WorkspaceMarkdownImageHost.js";
import { OUTLINE_TOGGLE_MIN_HEADINGS, extractMarkdownOutline } from "./workspace-markdown-outline.js";
import { WorkspaceMarkdownOutlinePanel } from "./WorkspaceMarkdownOutlinePanel.js";
import { WorkspaceMermaidHosts, type WorkspaceMermaidHostLabels } from "./WorkspaceMermaidHosts.js";
import { WorkspacePdfCanvas } from "./WorkspacePdfCanvas.js";
import { SelectionQuoteButton } from "./SelectionQuoteButton.js";
import { VideoPreview } from "./VideoPreview.js";
import { AudioPreview } from "./AudioPreview.js";
import {
  WorkspaceTextEditor,
  type WorkspaceEditorSearchState,
  type WorkspaceEditorSelection,
  type WorkspaceTextEditorHandle
} from "./WorkspaceTextEditor.js";
import type { WorkspaceMarkdownMermaidLabels } from "./workspace-markdown-mermaid.js";
import {
  resolveWorkspaceMarkdownImageSource,
  type WorkspaceMarkdownImageLabels,
  type WorkspaceMarkdownImageResolver
} from "./workspace-markdown-images.js";
import { isWorkspaceMarkdownPath } from "./workspace-file-types.js";
import { materializeWorkspaceModelSource } from "./workspace-gltf-source.js";
import { parseDelimitedPreview } from "../lib/csv-parser.js";
import { SpreadsheetTable, SpreadsheetViewModeToggle } from "./SpreadsheetTable.js";
import { XlsxPreview } from "./XlsxPreview.js";
import { Button, IconButton, Spinner, cx } from "./ui.js";
import "./workspace-file-body.css";

type WorkspaceFileBodyController = Pick<
  AppController,
  "state" | "writeWorkspaceTextFile" | "readWorkspaceFile" | "getArtifactUrl" | "releaseArtifactUrl" | "downloadArtifact" | "downloadWorkspaceFile"
> & {
  readonly readWorkspaceSpreadsheetPreview?: AppController["readWorkspaceSpreadsheetPreview"];
  readonly readWorkspaceHtmlSnapshot?: AppController["readWorkspaceHtmlSnapshot"];
  readonly openWorkspaceHtml?: AppController["openWorkspaceHtml"];
};

export interface WorkspaceFileBodyLabels {
  readonly selectFile: string;
  readonly loading: string;
  readonly editor: string;
  readonly unsaved: string;
  readonly saving: string;
  readonly save: string;
  readonly saveFailed: string;
  readonly externalChange: string;
  readonly changedToBinary: string;
  readonly reloadDisk: string;
  readonly keepEditing: string;
  readonly overwriteDisk: string;
  readonly insertTable: string;
  readonly addRowAbove: string;
  readonly addRowBelow: string;
  readonly deleteRow: string;
  readonly addColumnLeft: string;
  readonly addColumnRight: string;
  readonly deleteColumn: string;
  readonly deleteTable: string;
  readonly mermaidZoom: string;
  readonly mermaidCopy: string;
  readonly mermaidCopied: string;
  readonly mermaidCopyFailed: string;
  readonly mermaidEditSource: string;
  readonly mermaidRenderFailed: string;
  readonly mermaidEditTitle: string;
  readonly mermaidSource: string;
  readonly mermaidApply: string;
  readonly mermaidTargetMissing: string;
  readonly mermaidZoomOut: string;
  readonly mermaidZoomIn: string;
  readonly cancel: string;
  readonly close: string;
  readonly documentSearch: string;
  readonly documentSearchPlaceholder: string;
  readonly documentSearchPrevious: string;
  readonly documentSearchNext: string;
  readonly documentSearchClose: string;
  readonly documentSearchTruncated: string;
  readonly addToChat: string;
  readonly truncated: string;
  readonly download: string;
  readonly downloadUnavailable: string;
  readonly unavailable: string;
  readonly imageUnavailable: string;
  readonly imageOpen: string;
  readonly imageCopy: string;
  readonly imageCopied: string;
  readonly imageCopyFailed: string;
  readonly imageSaveAs: string;
  readonly imageSaveFailed: string;
  readonly imageAnnotate: string;
  readonly imageDiscardAnnotation: string;
  readonly imageUndoAnnotation: string;
  readonly imageSendToChat: string;
  readonly imageSendFailed: string;
  readonly modelLoading: string;
  readonly modelUnavailable: string;
  readonly modelOpen: string;
  readonly modelZoomIn: string;
  readonly modelZoomOut: string;
  readonly modelReset: string;
  readonly modelInteractionHint: string;
  readonly modelDownloadFailed: string;
  readonly pdfPreview: string;
  readonly drawioRendering: string;
  readonly drawioUnavailable: string;
  readonly retry: string;
  readonly binary: string;
}

export interface WorkspaceFileBodyProps {
  readonly controller: WorkspaceFileBodyController;
  readonly sessionId: string;
  readonly workspaceId: string;
  /** Canonical workspace-relative path selected by the Files route. */
  readonly path?: string | null;
  /** Latest authoritative preview. A mismatched path is never rendered. */
  readonly preview?: WorkspaceFilePreviewView;
  readonly loading?: boolean;
  readonly error?: string;
  /** Capability-driven workspace.files.write gate supplied by the route. */
  readonly canWrite: boolean;
  readonly canOpenLocalPdfSource?: boolean;
  /** One-shot project-search command from the Files URL. */
  readonly search?: string | null;
  /** One-indexed line paired with the one-shot search command. */
  readonly line?: number | null;
  readonly onSearchJumpConsumed?: () => void;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly reconnectDraft?: WorkspaceFileReconnectDraft;
  readonly onSelectionQuote?: (quote: ComposerFileSelectionQuoteDraft) => void;
  /** Present only when the active task accepts image attachments. */
  readonly onImageToChat?: import("../file-attachment-insertion.js").ImageToChat;
  /** Whether the enclosing surface/tab is currently visible. */
  readonly visible?: boolean;
  readonly labels?: Partial<WorkspaceFileBodyLabels>;
  readonly className?: string;
}

export interface WorkspaceFileBodyHandle {
  isDirty(): boolean;
  save(): Promise<boolean>;
  discardLocalChanges(): void;
  focus(): void;
  search(query: string, targetLine?: number): boolean;
  revealLine(line: number): void;
}

/**
 * Formal Files-route body. Authenticated media never receives
 * a server filesystem path, and every editable document joins the shared
 * route/session/window dirty-document registry.
 */
export const WorkspaceFileBody = forwardRef<WorkspaceFileBodyHandle, WorkspaceFileBodyProps>(function WorkspaceFileBody(props, forwardedRef) {
  const ownerKey = JSON.stringify([props.controller.state.activeProfile?.serverId, props.controller.state.activeProfile?.id, props.sessionId, props.workspaceId]);
  return <WorkspaceFileBodyContent key={ownerKey} {...props} ref={forwardedRef} />;
});

const WorkspaceFileBodyContent = forwardRef<WorkspaceFileBodyHandle, WorkspaceFileBodyProps>(function WorkspaceFileBodyContent({
  controller,
  sessionId,
  workspaceId,
  path,
  preview,
  loading = false,
  error,
  canWrite,
  canOpenLocalPdfSource = false,
  search: jumpQuery,
  line: jumpLine,
  onSearchJumpConsumed,
  onDirtyChange,
  reconnectDraft,
  onSelectionQuote,
  onImageToChat,
  visible = true,
  labels: labelOverrides,
  className
}, forwardedRef) {
  const artifactOwnerRef = useRef({ acquire: controller.getArtifactUrl, release: controller.releaseArtifactUrl, generation: 0 });
  if (artifactOwnerRef.current.acquire !== controller.getArtifactUrl || artifactOwnerRef.current.release !== controller.releaseArtifactUrl) {
    artifactOwnerRef.current = { acquire: controller.getArtifactUrl, release: controller.releaseArtifactUrl, generation: artifactOwnerRef.current.generation + 1 };
  }
  const imageOwnerKey = JSON.stringify([controller.state.activeProfile?.serverId, controller.state.activeProfile?.id, sessionId, workspaceId, path, artifactOwnerRef.current.generation]);
  const labels = useWorkspaceFileBodyLabels(controller.state.effectiveLocale, labelOverrides);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const selectedPathRef = useRef(path);
  selectedPathRef.current = path;
  const selectedWorkspaceIdRef = useRef(workspaceId);
  selectedWorkspaceIdRef.current = workspaceId;
  const editorRef = useRef<WorkspaceFileEditorPaneHandle>(null);
  const readOnlyEditorRef = useRef<WorkspaceTextEditorHandle>(null);
  const markdownImageRootRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const markdownImageOwner = useMemo(() => ({
    active: true,
    generation: 0,
    abort: new AbortController(),
    acquire: controller.getArtifactUrl,
    release: controller.releaseArtifactUrl,
    blobIdCounts: new Map<string, number>(),
    objectUrls: new Set<string>(),
    requests: new Map<string, ReturnType<WorkspaceMarkdownImageResolver>>()
  }), [path, controller.getArtifactUrl, controller.releaseArtifactUrl]);
  const markdownImageOwnerRef = useRef(markdownImageOwner);
  markdownImageOwnerRef.current = markdownImageOwner;
  const [localPreview, setLocalPreview] = useState<WorkspaceFilePreviewView | undefined>(preview);
  const localDraft = useMemo<WorkspaceFileReconnectDraft>(() => ({ current: undefined }), [sessionId, workspaceId, path]);
  const draftBuffer = reconnectDraft ?? localDraft;
  const [documentSearchOpen, setDocumentSearchOpen] = useState(false);
  const [documentSearchState, setDocumentSearchState] = useState<WorkspaceEditorSearchState>(EMPTY_DOCUMENT_SEARCH_STATE);
  const [dirty, setDirty] = useState(false);
  const delimitedSeparator = path !== null && path !== undefined ? delimitedSeparatorForPath(path) : null;
  const hasJumpTarget = (jumpQuery !== null && jumpQuery !== undefined && jumpQuery !== "") || (jumpLine !== null && jumpLine !== undefined);
  const [svgSource, setSvgSource] = useState(hasJumpTarget);
  const [htmlSource, setHtmlSource] = useState(hasJumpTarget);
  const [htmlReloadToken, setHtmlReloadToken] = useState(0);
  const [csvViewMode, setCsvViewMode] = useState<"table" | "raw">(() => (hasJumpTarget ? "raw" : "table"));
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const lastJumpKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (preview === undefined || path === null || path === undefined || preview.path !== path) return;
    setLocalPreview(preview);
  }, [path, preview?.kind, preview?.path, preview?.revision, preview?.text, preview?.blobId, preview?.byteSize, preview?.modifiedAt, preview?.truncated]);

  useEffect(() => {
    setDirty(false);
    onDirtyChangeRef.current?.(false);
    setLocalPreview(preview?.path === path ? preview : undefined);
    lastJumpKeyRef.current = undefined;
    setDocumentSearchOpen(false);
    setDocumentSearchState(EMPTY_DOCUMENT_SEARCH_STATE);
    setCsvViewMode(hasJumpTarget ? "raw" : "table");
    setSvgSource(hasJumpTarget);
    setHtmlSource(hasJumpTarget);
    setHtmlReloadToken(0);
  }, [path]);

  useEffect(() => () => onDirtyChangeRef.current?.(false), []);
  useLayoutEffect(() => {
    markdownImageOwner.active = true;
    if (markdownImageOwner.abort.signal.aborted) markdownImageOwner.abort = new AbortController();
    return () => {
      markdownImageOwner.active = false;
      markdownImageOwner.generation += 1;
      markdownImageOwner.abort.abort();
      markdownImageOwner.requests.clear();
      for (const [blobId, count] of markdownImageOwner.blobIdCounts) {
        for (let index = 0; index < count; index += 1) markdownImageOwner.release(blobId);
      }
      markdownImageOwner.blobIdCounts.clear();
      for (const url of markdownImageOwner.objectUrls) URL.revokeObjectURL(url);
      markdownImageOwner.objectUrls.clear();
    };
  }, [markdownImageOwner]);

  const activePreview = localPreview?.path === path ? localPreview : undefined;
  const model = path !== null && path !== undefined && isModelPath(path);
  const diskText = activePreview?.kind === "text" && !model ? activePreview : undefined;
  const drawio = diskText !== undefined && isDrawioPath(diskText.path);
  const svg = diskText !== undefined && isSvgPath(diskText.path);
  const html = diskText !== undefined && !drawio && !svg && (isHtmlFilePath(diskText.path) || isHtmlMediaType(diskText.mediaType));
  const editorPreview = canWrite && !drawio && !model
    ? workspaceFileEditorPreview(activePreview, dirty || reconnectDraft?.current ? draftBuffer.current?.baseline : undefined)
    : undefined;
  const textPreview = diskText ?? editorPreview;
  const markdown = textPreview !== undefined && isWorkspaceMarkdownPath(textPreview.path);
  const editorMounted = editorPreview !== undefined;

  // Follow the mounted editor (including a recovered draft), not a newer
  // disk preview that is still awaiting the user's conflict decision.
  const outlineEditorPath = markdown && error === undefined ? editorPreview?.path : undefined;
  const [outlineBuffer, setOutlineBuffer] = useState<string>();
  const outlineTimer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    setOutlineBuffer(outlineEditorPath === undefined ? undefined : editorRef.current?.getValue());
    return () => {
      window.clearTimeout(outlineTimer.current);
      outlineTimer.current = undefined;
    };
  }, [outlineEditorPath]);
  const updateMarkdownOutline = useCallback((text: string, changed: boolean): void => {
    window.clearTimeout(outlineTimer.current);
    if (!changed) {
      outlineTimer.current = undefined;
      setOutlineBuffer(text);
      return;
    }
    outlineTimer.current = window.setTimeout(() => {
      outlineTimer.current = undefined;
      setOutlineBuffer(text);
    }, 150);
  }, []);
  const outlineSource = !markdown ? undefined
    : outlineEditorPath === undefined ? textPreview?.text : outlineBuffer ?? editorPreview?.text;
  const outlineItems = useMemo(() => outlineSource ? extractMarkdownOutline(outlineSource) : [], [outlineSource]);

  const setEditorDirty = useCallback((next: boolean): void => {
    setDirty(next);
    onDirtyChange?.(next);
  }, [onDirtyChange]);

  const pendingReload = useRef<object | undefined>(undefined);
  useLayoutEffect(() => () => { pendingReload.current = undefined; }, [
    controller.state.activeProfile?.serverId, controller.state.activeProfile?.id, controller.state.connectionGeneration,
    controller.readWorkspaceFile, sessionId, workspaceId, path, visible, preview?.revision, preview?.text, preview?.truncated
  ]);
  const reloadFilePreview = useCallback(async (requestedPath: string): Promise<void> => {
    const request = {};
    pendingReload.current = request;
    const requestedWorkspaceId = workspaceId;
    const refreshed = await controllerRef.current.readWorkspaceFile(requestedWorkspaceId, requestedPath);
    if (pendingReload.current !== request) return;
    if (refreshed.path !== requestedPath) throw new Error("Joko service returned a different workspace file.");
    if (selectedWorkspaceIdRef.current !== requestedWorkspaceId) throw new Error("The selected workspace changed.");
    if (selectedPathRef.current !== requestedPath) throw new Error("The selected workspace file changed.");
    setLocalPreview(refreshed);
  }, [workspaceId]);

  const documentGuard = useMemo(() => ({ controller: workspaceDocumentController, sessionId, workspaceId }), [sessionId, workspaceId]);
  const markdownMermaidLabels = useMemo<WorkspaceMarkdownMermaidLabels>(() => ({
    zoom: labels.mermaidZoom,
    copy: labels.mermaidCopy,
    copied: labels.mermaidCopied,
    copyFailed: labels.mermaidCopyFailed,
    editSource: labels.mermaidEditSource,
    renderFailed: labels.mermaidRenderFailed
  }), [
    labels.mermaidCopied,
    labels.mermaidCopy,
    labels.mermaidCopyFailed,
    labels.mermaidEditSource,
    labels.mermaidRenderFailed,
    labels.mermaidZoom
  ]);
  const markdownMermaidHostLabels = useMemo<WorkspaceMermaidHostLabels>(() => ({
    editTitle: labels.mermaidEditTitle,
    source: labels.mermaidSource,
    cancel: labels.cancel,
    apply: labels.mermaidApply,
    targetMissing: labels.mermaidTargetMissing,
    zoomOut: labels.mermaidZoomOut,
    zoomIn: labels.mermaidZoomIn,
    copy: labels.mermaidCopy,
    copied: labels.mermaidCopied,
    copyFailed: labels.mermaidCopyFailed,
    close: labels.close
  }), [
    labels.cancel,
    labels.close,
    labels.mermaidApply,
    labels.mermaidCopied,
    labels.mermaidCopy,
    labels.mermaidCopyFailed,
    labels.mermaidEditTitle,
    labels.mermaidSource,
    labels.mermaidTargetMissing,
    labels.mermaidZoomIn,
    labels.mermaidZoomOut
  ]);
  const markdownImageLabels = useMemo<WorkspaceMarkdownImageLabels>(() => ({
    open: labels.imageOpen,
    loading: labels.loading,
    loadFailed: labels.imageUnavailable
  }), [labels.imageOpen, labels.imageUnavailable, labels.loading]);
  const markdownImageResolver = useCallback<WorkspaceMarkdownImageResolver>(async (source) => {
    const generation = markdownImageOwner.generation;
    const current = (): boolean => markdownImageOwner.active && markdownImageOwnerRef.current === markdownImageOwner && markdownImageOwner.generation === generation;
    const requestController = controllerRef.current;
    // Editor layout may run before its parent owner mounts. Keep the captured
    // generation while allowing that owner setup to finish before admission.
    await Promise.resolve();
    if (textPreview === undefined || !markdown || !current()) return undefined;
    const requestKey = `${textPreview.path}\u0000${source}`;
    const existing = markdownImageOwner.requests.get(requestKey);
    if (existing !== undefined) return existing;
    const request = (async () => {
    const resolved = resolveWorkspaceMarkdownImageSource(textPreview.path, source);
    if (resolved === undefined) return undefined;
    if (resolved.kind === "embedded") return {
      url: resolved.url,
      name: workspaceImageName(source),
      mediaType: workspaceImageMediaType(source)
    };
    if (resolved.kind === "remote") {
      try {
        const response = await fetch(resolved.url, { credentials: "omit", referrerPolicy: "no-referrer", signal: markdownImageOwner.abort.signal });
        if (!current()) return undefined;
        if (response.ok) {
          const blob = await response.blob();
          if (!current()) return undefined;
          if (blob.type.toLocaleLowerCase().startsWith("image/")) {
            const url = URL.createObjectURL(blob);
            markdownImageOwner.objectUrls.add(url);
            return { url, name: workspaceImageName(new URL(resolved.url).pathname), mediaType: blob.type };
          }
        }
      } catch {
        // A normal cross-origin image often omits CORS response headers. This path
        // still previews it through <img>; retain that display path while
        // credentialed copy/annotation actions remain fail-closed.
      }
      return current()
        ? { url: resolved.url, name: workspaceImageName(new URL(resolved.url).pathname) }
        : undefined;
    }
    const image = await requestController.readWorkspaceFile(workspaceId, resolved.path);
    if (!current()) return undefined;
    if (image.path !== resolved.path) return undefined;
    if (image.kind === "text" && /\.svg$/iu.test(image.path) && image.text !== undefined) {
      const url = URL.createObjectURL(new Blob([image.text], { type: "image/svg+xml" }));
      markdownImageOwner.objectUrls.add(url);
      return { url, name: image.name, mediaType: "image/svg+xml" };
    }
    if (image.blobId === undefined || image.blobId === "") return undefined;
    const url = await markdownImageOwner.acquire(image.blobId);
    if (!current()) {
      markdownImageOwner.release(image.blobId);
      return undefined;
    }
    markdownImageOwner.blobIdCounts.set(
      image.blobId,
      (markdownImageOwner.blobIdCounts.get(image.blobId) ?? 0) + 1
    );
    return { url, name: image.name, mediaType: image.mediaType };
    })();
    markdownImageOwner.requests.set(requestKey, request);
    try {
      const result = await request;
      if (result === undefined && markdownImageOwner.requests.get(requestKey) === request) {
        markdownImageOwner.requests.delete(requestKey);
      }
      return result;
    } catch (cause) {
      if (markdownImageOwner.requests.get(requestKey) === request) markdownImageOwner.requests.delete(requestKey);
      throw cause;
    }
  }, [markdown, textPreview?.path, workspaceId, markdownImageOwner]);

  const saveWorkspaceText = useCallback(async (draft: WorkspaceFileSaveDraft) => {
    try {
      const result = await controllerRef.current.writeWorkspaceTextFile(workspaceId, draft);
      if (result.path !== draft.path) throw new Error("Joko service returned a different saved workspace file.");
      if (selectedWorkspaceIdRef.current === workspaceId && selectedPathRef.current === draft.path) {
        pendingReload.current = undefined;
        setLocalPreview(current => applyWorkspaceFileWriteReceipt(current, draft, result.revision));
      }
      return { revision: result.revision };
    } catch (cause) {
      if (isWorkspaceFileStaleError(cause) && selectedPathRef.current === draft.path) {
        try {
          const latest = await controllerRef.current.readWorkspaceFile(workspaceId, draft.path);
          if (selectedWorkspaceIdRef.current === workspaceId && selectedPathRef.current === draft.path
            && latest.path === draft.path) setLocalPreview(latest);
        } catch {
          // Preserve the revision-fence error. A watcher refresh may still
          // provide the authoritative conflict snapshot later.
        }
      }
      throw cause;
    }
  }, [workspaceId]);

  const revealSource = useCallback(() => {
    if (svg) setSvgSource(true);
    if (html) setHtmlSource(true);
    if (delimitedSeparator !== null) setCsvViewMode("raw");
  }, [delimitedSeparator, html, svg]);

  const searchEditor = useCallback((query: string, targetLine?: number): boolean => {
    revealSource();
    const found = editorMounted
      ? editorRef.current?.search(query, targetLine) ?? false
      : readOnlyEditorRef.current?.search(query, targetLine) ?? false;
    if (!found && targetLine !== undefined) {
      if (editorMounted) editorRef.current?.revealLine(targetLine);
      else readOnlyEditorRef.current?.revealLine(targetLine);
    }
    return found;
  }, [editorMounted, revealSource]);

  const readDocumentSearchState = useCallback((query: string, targetLine?: number): WorkspaceEditorSearchState => (
    editorMounted
      ? editorRef.current?.searchState(query, targetLine) ?? emptyDocumentSearchState(query)
      : readOnlyEditorRef.current?.searchState(query, targetLine) ?? emptyDocumentSearchState(query)
  ), [editorMounted]);

  const activateDocumentSearch = useCallback((query: string, index: number): WorkspaceEditorSearchState => (
    editorMounted
      ? editorRef.current?.activateSearch(query, index) ?? emptyDocumentSearchState(query)
      : readOnlyEditorRef.current?.activateSearch(query, index) ?? emptyDocumentSearchState(query)
  ), [editorMounted]);

  const clearDocumentSearch = useCallback((): void => {
    if (editorMounted) editorRef.current?.clearSearch();
    else readOnlyEditorRef.current?.clearSearch();
    setDocumentSearchOpen(false);
    setDocumentSearchState(EMPTY_DOCUMENT_SEARCH_STATE);
  }, [editorMounted]);

  const openDocumentSearch = useCallback((): void => {
    revealSource();
    // Typing and project jumps already select the editor match. Refocusing
    // Find must not run a new search and scroll back to the first occurrence.
    setDocumentSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
      searchInputRef.current?.select();
    });
  }, [revealSource]);

  useImperativeHandle(forwardedRef, () => ({
    isDirty: () => editorRef.current?.isDirty() ?? false,
    save: () => editorRef.current?.save() ?? Promise.resolve(true),
    discardLocalChanges: () => editorRef.current?.discardLocalChanges(),
    focus: () => {
      if (editorMounted) editorRef.current?.focus();
      else readOnlyEditorRef.current?.focus();
    },
    search: searchEditor,
    revealLine: (line) => {
      revealSource();
      if (editorMounted) editorRef.current?.revealLine(line);
      else readOnlyEditorRef.current?.revealLine(line);
    }
  }), [editorMounted, revealSource, searchEditor]);

  useEffect(() => {
    if (!visible || textPreview === undefined || !documentSearchOpen) return;
    const ownerDocument = searchInputRef.current?.ownerDocument ?? document;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== "Escape"
        || event.defaultPrevented
        || event.repeat
        || event.isComposing
        || workspaceDocumentShortcutBlocked(ownerDocument, markdownImageRootRef.current)
      ) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearDocumentSearch();
    };
    ownerDocument.addEventListener("keydown", onKeyDown, true);
    return () => ownerDocument.removeEventListener("keydown", onKeyDown, true);
  }, [clearDocumentSearch, documentSearchOpen, textPreview?.path, visible]);

  useAppShortcut("find-in-page", controller.state.preferences.appShortcutOverrides, () => {
    if (textPreview === undefined) return false;
    const ownerDocument = searchInputRef.current?.ownerDocument ?? document;
    if (workspaceDocumentShortcutBlocked(ownerDocument, markdownImageRootRef.current)) return false;
    openDocumentSearch();
    return true;
  }, { enabled: visible && textPreview !== undefined, stopImmediate: true });

  useAppShortcut("save-file", controller.state.preferences.appShortcutOverrides, () => {
    if (!editorMounted) return false;
    const ownerDocument = searchInputRef.current?.ownerDocument ?? document;
    if (workspaceDocumentShortcutBlocked(ownerDocument, markdownImageRootRef.current)) return false;
    void editorRef.current?.save();
    return true;
  }, { enabled: visible && editorMounted, stopImmediate: true });

  useEffect(() => {
    if (textPreview === undefined) return;
    const query = jumpQuery ?? "";
    if (query === "" && (jumpLine === null || jumpLine === undefined)) {
      lastJumpKeyRef.current = undefined;
      return;
    }
    const jumpKey = JSON.stringify([textPreview.path, query, jumpLine ?? null]);
    if (lastJumpKeyRef.current === jumpKey) return;
    revealSource();
    if (query !== "") {
      setDocumentSearchState(readDocumentSearchState(query, jumpLine ?? undefined));
    }
    else if (jumpLine !== null && jumpLine !== undefined) {
      if (editorMounted) editorRef.current?.revealLine(jumpLine);
      else readOnlyEditorRef.current?.revealLine(jumpLine);
    }
    lastJumpKeyRef.current = jumpKey;
    onSearchJumpConsumed?.();
  }, [editorMounted, jumpLine, jumpQuery, onSearchJumpConsumed, readDocumentSearchState, revealSource, textPreview?.path]);

  // A reconnect draft can outlive its editor. A read-only cached preview
  // must use the same disk text for the table and Source until editing resumes.
  const currentDraft = editorMounted && draftBuffer.current?.baseline.path === path ? draftBuffer.current : undefined;
  const showCsvTable = delimitedSeparator !== null && csvViewMode === "table";
  const effectiveCsvText = showCsvTable && visible && textPreview !== undefined
    ? (currentDraft?.editorText ?? editorPreview?.text ?? textPreview.text ?? "")
    : null;
  const csvTableData = useMemo(() => effectiveCsvText !== null && delimitedSeparator !== null
    ? parseDelimitedPreview(effectiveCsvText, delimitedSeparator)
    : null, [effectiveCsvText, delimitedSeparator]);

  const handleCsvViewModeChange = useCallback((nextMode: "table" | "raw"): void => {
    if (nextMode === "table" && documentSearchOpen) clearDocumentSearch();
    setCsvViewMode(nextMode);
  }, [clearDocumentSearch, documentSearchOpen]);

  if (path === null || path === undefined || path === "") {
    return <BodyState className={className}>{labels.selectFile}</BodyState>;
  }
  if (error !== undefined) {
    return <BodyState className={className} error>{error}</BodyState>;
  }
  if (isXlsxSpreadsheetPath(path) && controller.readWorkspaceSpreadsheetPreview !== undefined) {
    // Files delivers the revision and clears loading together. Use that
    // snapshot before the local editor effect to avoid an unversioned read.
    const workbook = preview?.path === path ? preview : activePreview;
    if (loading && workbook === undefined) {
      return <DelayedLoading className={className} label={labels.loading} />;
    }
    const isZh = controller.state.effectiveLocale === "zh-CN";
    const fileKey = JSON.stringify([workspaceId, path, workbook?.revision ?? "", workbook?.byteSize ?? 0, workbook?.modifiedAt ?? 0]);
    return (
      <section className={cx("workspace-file-body", className)} data-file-kind="spreadsheet" data-file-path={path}>
        <XlsxPreview
          fileKey={fileKey}
          byteSize={workbook?.byteSize}
          visible={visible}
          readSheet={(sheetIndex, signal) => controller.readWorkspaceSpreadsheetPreview!(workspaceId, path, { sheetIndex }, signal)}
          labels={{
            emptySheet: isZh ? "空白工作表" : "Empty sheet",
            emptyFile: isZh ? "空白表格" : "Empty table",
            emptyWorkbook: isZh ? "工作簿中没有工作表" : "Workbook has no sheets",
            sheetListAria: isZh ? "工作表列表" : "Sheets",
            loading: labels.loading,
            tooLarge: isZh ? "表格文件超过 30 MB 预览上限。" : "Spreadsheet exceeds 30 MB preview limit.",
            unavailable: labels.unavailable,
            dimensions: (rows, cols) => isZh ? `${rows.toLocaleString()} 行 × ${cols.toLocaleString()} 列` : `${rows.toLocaleString()} rows × ${cols.toLocaleString()} cols`,
            truncatedBoth: (sr, tr, sc, tc) => isZh ? `仅显示前 ${sr.toLocaleString()} / 共 ${tr.toLocaleString()} 行，前 ${sc.toLocaleString()} / 共 ${tc.toLocaleString()} 列` : `Showing first ${sr.toLocaleString()} of ${tr.toLocaleString()} rows and ${sc.toLocaleString()} of ${tc.toLocaleString()} columns`,
            truncatedRows: (sr, tr) => isZh ? `仅显示前 ${sr.toLocaleString()} / 共 ${tr.toLocaleString()} 行` : `Showing first ${sr.toLocaleString()} of ${tr.toLocaleString()} rows`,
            truncatedColumns: (sc, tc) => isZh ? `仅显示前 ${sc.toLocaleString()} / 共 ${tc.toLocaleString()} 列` : `Showing first ${sc.toLocaleString()} of ${tc.toLocaleString()} columns`
          }}
          fileActions={workbook !== undefined && <>
            <FileMeta preview={workbook} locale={controller.state.effectiveLocale} />
            <DownloadAction controller={controller} preview={workbook} labels={labels} />
          </>}
        />
      </section>
    );
  }
  if (loading && activePreview === undefined) {
    return <DelayedLoading className={className} label={labels.loading} />;
  }
  if (activePreview === undefined) {
    return <BodyState className={className}>{labels.loading}</BodyState>;
  }

  if (model) {
    return <AuthenticatedModelPreview
      controller={controller}
      workspaceId={workspaceId}
      preview={activePreview}
      labels={labels}
      className={className}
    />;
  }

  if (textPreview !== undefined) {
    if (drawio) return <section className={cx("workspace-file-body", className)} data-file-kind="drawio" data-file-path={path}>
      <WorkspaceDrawioPreview
        workspaceId={workspaceId}
        path={textPreview.path}
        name={textPreview.name}
        theme={controller.state.preferences.theme}
        xml={textPreview.text ?? ""}
        metadata={workspaceFileMetadata(textPreview, controller.state.effectiveLocale)}
        loadingLabel={labels.drawioRendering}
        unavailableLabel={labels.drawioUnavailable}
        retryLabel={labels.retry}
        onRetry={() => reloadFilePreview(textPreview.path)}
      />
    </section>;
    const jumpToOutlineLine = (line: number): void => {
      if (editorRef.current !== null) editorRef.current.revealLine(line);
      else readOnlyEditorRef.current?.revealLine(line);
    };
    const showOutline = outlineItems.length >= OUTLINE_TOGGLE_MIN_HEADINGS;
    const isZh = controller.state.effectiveLocale === "zh-CN";
    const svgCanRender = svg && !diskText.truncated && diskText.text !== undefined;
    const showSvgPreview = svgCanRender && !svgSource;
    const htmlWithinLimit = html && !diskText.truncated && diskText.text !== undefined
      && (diskText.byteSize === undefined || diskText.byteSize <= WORKSPACE_HTML_MAX_BYTES)
      && new TextEncoder().encode(diskText.text).byteLength <= WORKSPACE_HTML_MAX_BYTES;
    const showHtmlPreview = htmlWithinLimit && !htmlSource;
    const downloadWorkspaceFile = controller.downloadWorkspaceFile;
    return <section ref={markdownImageRootRef} className={cx("workspace-file-body", className)} data-file-kind={delimitedSeparator !== null ? "spreadsheet" : markdown ? "markdown" : "text"} data-file-path={path} data-html-preview={showHtmlPreview ? "true" : undefined} data-local-page-search-owner="true" data-outline-toggle={showOutline ? "true" : undefined}>
      {svg && <div className="workspace-file-body__mode-bar workspace-file-body__svg-controls">
        {svgCanRender && <Button onClick={() => {
          if (documentSearchOpen) clearDocumentSearch();
          setSvgSource(!svgSource);
        }}>{translate(controller.state.effectiveLocale, svgSource ? "workspace.showPreview" : "workspace.showSource")}</Button>}
        {showSvgPreview && dirty && <span className="workspace-file-body__meta" role="status">{labels.unsaved}</span>}
        {downloadWorkspaceFile !== undefined && <ArtifactDownloadButton
          ownerKey={JSON.stringify([workspaceId, path, diskText.revision])}
          connectionOwner={downloadWorkspaceFile}
          tone="secondary"
          className="workspace-file-body__download"
          label={labels.download}
          errorLabel={labels.downloadUnavailable}
          disabled={!diskText.revision || diskText.byteSize === undefined}
          action={(context) => downloadWorkspaceFile(workspaceId, diskText, context)}
        />}
      </div>}
      {showSvgPreview && visible && <SvgFilePreview text={currentDraft?.editorText ?? diskText.text ?? ""} name={diskText.name} labels={labels} />}
      {html && <div className="workspace-file-body__mode-bar workspace-file-body__html-controls">
        <div className="workspace-file-body__html-controls-group">
          {htmlWithinLimit && <Button onClick={() => {
            if (documentSearchOpen) clearDocumentSearch();
            setHtmlSource(!htmlSource);
          }}>{translate(controller.state.effectiveLocale, htmlSource ? "workspace.showPreview" : "workspace.showSource")}</Button>}
          {showHtmlPreview && <Button tone="secondary" onClick={() => {
            setHtmlReloadToken((value) => value + 1);
            void reloadFilePreview(diskText.path).catch(() => undefined);
          }}>{translate(controller.state.effectiveLocale, "common.refresh")}</Button>}
          {showHtmlPreview && !dirty && controller.openWorkspaceHtml !== undefined && <Button tone="secondary" onClick={() => {
            void controller.openWorkspaceHtml?.(sessionId, workspaceId, diskText.path).catch(() => undefined);
          }}>{translate(controller.state.effectiveLocale, "workspace.openInBrowser")}</Button>}
          {showHtmlPreview && dirty && <span className="workspace-file-body__meta" role="status">{labels.unsaved}</span>}
          {!htmlWithinLimit && <span className="workspace-file-body__meta" role="status">{translate(controller.state.effectiveLocale, "workspace.htmlPreviewTooLarge")}</span>}
        </div>
        {downloadWorkspaceFile !== undefined && <ArtifactDownloadButton
          ownerKey={JSON.stringify([workspaceId, path, diskText.revision])}
          connectionOwner={downloadWorkspaceFile}
          tone="secondary"
          className="workspace-file-body__download"
          label={labels.download}
          errorLabel={labels.downloadUnavailable}
          disabled={!diskText.revision || diskText.byteSize === undefined}
          action={(context) => downloadWorkspaceFile(workspaceId, diskText, context)}
        />}
      </div>}
      {showHtmlPreview && visible && <WorkspaceHtmlPreview
        controller={controller}
        sessionId={sessionId}
        workspaceId={workspaceId}
        path={diskText.path}
        name={diskText.name}
        revision={diskText.revision}
        text={currentDraft?.editorText ?? diskText.text ?? ""}
        dirty={dirty}
        reloadToken={htmlReloadToken}
        loadingLabel={labels.loading}
      />}
      {delimitedSeparator !== null && (
        <div className="workspace-file-body__mode-bar">
          <SpreadsheetViewModeToggle
            mode={csvViewMode}
            onChange={handleCsvViewModeChange}
            tableLabel={isZh ? "表格" : "Table"}
            rawLabel={isZh ? "源码" : "Source"}
            ariaLabel={isZh ? "表格与源码切换" : "Table and source view"}
          />
          {currentDraft !== undefined ? <span className="workspace-file-body__meta">{labels.unsaved}</span> : null}
        </div>
      )}
      {diskText === undefined && <div className="workspace-file-body__truncated" role="status">{labels.changedToBinary}</div>}
      {diskText?.truncated && <div className="workspace-file-body__truncated" role="status">{labels.truncated}</div>}
      {csvTableData !== null && (
        <div className="workspace-file-body__csv-table-stage">
          <SpreadsheetTable
            rows={csvTableData.rows}
            totalRows={csvTableData.totalRows}
            totalColumns={csvTableData.totalColumns}
            truncatedRows={csvTableData.truncatedRows}
            truncatedColumns={csvTableData.truncatedColumns}
            headerMode="first-row"
            visible={visible && showCsvTable}
            labels={{
              emptySheet: isZh ? "空白工作表" : "Empty sheet",
              emptyFile: isZh ? "空白表格" : "Empty table",
              sheetListAria: isZh ? "工作表列表" : "Sheets",
              dimensions: (rows, cols) => isZh ? `${rows.toLocaleString()} 行 × ${cols.toLocaleString()} 列` : `${rows.toLocaleString()} rows × ${cols.toLocaleString()} cols`,
              truncatedBoth: (sr, tr, sc, tc) => isZh ? `仅显示前 ${sr.toLocaleString()} / 共 ${tr.toLocaleString()} 行，前 ${sc.toLocaleString()} / 共 ${tc.toLocaleString()} 列` : `Showing first ${sr.toLocaleString()} of ${tr.toLocaleString()} rows and ${sc.toLocaleString()} of ${tc.toLocaleString()} columns`,
              truncatedRows: (sr, tr) => isZh ? `仅显示前 ${sr.toLocaleString()} / 共 ${tr.toLocaleString()} 行` : `Showing first ${sr.toLocaleString()} of ${tr.toLocaleString()} rows`,
              truncatedColumns: (sc, tc) => isZh ? `仅显示前 ${sc.toLocaleString()} / 共 ${tc.toLocaleString()} 列` : `Showing first ${sc.toLocaleString()} of ${tc.toLocaleString()} columns`
            }}
          />
        </div>
      )}
      <div className="workspace-file-body__text-stage" hidden={showCsvTable || showSvgPreview || showHtmlPreview}>
        {showOutline && visible && <WorkspaceMarkdownOutlinePanel
          filePath={path}
          searchOpen={documentSearchOpen}
          items={outlineItems}
          label={translate(controller.state.effectiveLocale, "workspace.outline")}
          closeLabel={labels.close}
          onSelectLine={jumpToOutlineLine}
        />}
        <div className="workspace-file-body__source">
          {editorPreview !== undefined
            ? <WorkspaceFileEditorPane
                ref={editorRef}
                key={textPreview.path}
                file={{
                  path: textPreview.path,
                  text: editorPreview.text,
                  revision: editorPreview.revision,
                  ...(editorPreview.language === undefined ? {} : { languageId: editorPreview.language })
                }}
                scrollKey={`${workspaceId}\u0000${textPreview.path}`}
                suppressInitialScrollRestore={jumpQuery !== null && jumpQuery !== undefined && jumpQuery !== ""}
                markdownImageLabels={markdownImageLabels}
                markdownImageResolver={markdownImageResolver}
                labels={{
                  editor: labels.editor,
                  unsaved: labels.unsaved,
                  saving: labels.saving,
                  save: labels.save,
                  saveFailed: labels.saveFailed,
                  externalChange: labels.externalChange,
                  reloadDisk: labels.reloadDisk,
                  keepEditing: labels.keepEditing,
                  overwriteDisk: labels.overwriteDisk,
                  insertTable: labels.insertTable,
                  addRowAbove: labels.addRowAbove,
                  addRowBelow: labels.addRowBelow,
                  deleteRow: labels.deleteRow,
                  addColumnLeft: labels.addColumnLeft,
                  addColumnRight: labels.addColumnRight,
                  deleteColumn: labels.deleteColumn,
                  deleteTable: labels.deleteTable,
                  mermaidZoom: labels.mermaidZoom,
                  mermaidCopy: labels.mermaidCopy,
                  mermaidCopied: labels.mermaidCopied,
                  mermaidCopyFailed: labels.mermaidCopyFailed,
                  mermaidEditSource: labels.mermaidEditSource,
                  mermaidRenderFailed: labels.mermaidRenderFailed
                }}
                onDirtyChange={setEditorDirty}
                onTextChange={markdown ? updateMarkdownOutline : undefined}
                reconnectDraft={draftBuffer}
                onSearchStateChange={setDocumentSearchState}
                selectionQuoteSessionId={onSelectionQuote === undefined ? undefined : sessionId}
                selectionQuoteLabel={onSelectionQuote === undefined ? undefined : labels.addToChat}
                onSelectionQuote={onSelectionQuote}
                documentGuard={documentGuard}
                saveDisabled={editorPreview !== activePreview}
                onSave={saveWorkspaceText}
              />
            : <ReadOnlyWorkspaceEditor
                ref={readOnlyEditorRef}
                sessionId={sessionId}
                path={textPreview.path}
                text={textPreview.text ?? ""}
                languageId={textPreview.language}
                editorLabel={labels.editor}
                markdownMermaidLabels={markdownMermaidLabels}
                markdownImageLabels={markdownImageLabels}
                markdownImageResolver={markdownImageResolver}
                scrollKey={`${workspaceId}\u0000${textPreview.path}`}
                suppressInitialScrollRestore={jumpQuery !== null && jumpQuery !== undefined && jumpQuery !== ""}
                onSearchStateChange={setDocumentSearchState}
                quoteLabel={labels.addToChat}
                onSelectionQuote={onSelectionQuote}
              />}
        </div>
      </div>
      {documentSearchOpen && <WorkspaceDocumentSearchBar
        ref={searchInputRef}
        query={documentSearchState.query}
        total={documentSearchState.total}
        activeIndex={documentSearchState.activeIndex}
        truncated={documentSearchState.truncated}
        labels={documentSearchLabels(labels)}
        onChange={(query) => setDocumentSearchState(readDocumentSearchState(query))}
        onPrevious={() => setDocumentSearchState(activateDocumentSearch(documentSearchState.query, documentSearchState.activeIndex - 1))}
        onNext={() => setDocumentSearchState(activateDocumentSearch(documentSearchState.query, documentSearchState.activeIndex + 1))}
        onClose={() => clearDocumentSearch()}
      />}
      {markdown && <WorkspaceMermaidHosts key={imageOwnerKey} ownerKey={imageOwnerKey} rootRef={markdownImageRootRef} labels={markdownMermaidHostLabels} annotationLabels={{ ...imageLightboxLabels(labels), prepareFailed: labels.imageUnavailable }} onSendToChat={onImageToChat} />}
      {markdown && <WorkspaceMarkdownImageHost key={imageOwnerKey} ownerKey={imageOwnerKey} rootRef={markdownImageRootRef} labels={imageLightboxLabels(labels)} onSendToChat={onImageToChat} />}
    </section>;
  }

  const mediaType = activePreview.mediaType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!isSvgPath(path) && (activePreview.kind === "image" || isRasterImagePath(path) || isRasterImageMediaType(mediaType))) {
    return <AuthenticatedImagePreview key={imageOwnerKey} ownerKey={imageOwnerKey} controller={controller} preview={activePreview} labels={labels} onSendToChat={onImageToChat} className={className} />;
  }
  if (isPdfPath(path) || mediaType === "application/pdf") {
    // A previous editor snapshot can outlive the route's authorization while the source changes.
    if (preview?.path !== path || workspaceFileBodyKind(path, preview) !== "pdf") {
      return <DelayedLoading className={className} label={labels.loading} />;
    }
    const ownerKey = JSON.stringify([imageOwnerKey, controller.state.connectionGeneration]);
    return <AuthenticatedPdfPreview key={ownerKey} controller={controller} workspaceId={workspaceId} preview={preview} labels={labels}
      canRetry={!loading && preview.kind === "blob" && !!preview.revision && !preview.truncated}
      canOpenLocalPdfSource={canOpenLocalPdfSource} className={className} />;
  }
  if (isVideoPath(path) || mediaType.startsWith("video/")) {
    const ownerKey = JSON.stringify([controller.state.activeProfile?.serverId, controller.state.activeProfile?.id, sessionId, workspaceId, path, activePreview.blobId]);
    return <AuthenticatedVideoPreview key={ownerKey} ownerKey={ownerKey} controller={controller} preview={activePreview} labels={labels} className={className} />;
  }
  if (isAudioPath(path) || /^audio\/[^/\s]+$/u.test(mediaType)) {
    const ownerKey = JSON.stringify([imageOwnerKey, activePreview.blobId]);
    return <AuthenticatedAudioPreview key={ownerKey} ownerKey={ownerKey} controller={controller} preview={activePreview} labels={labels} className={className} />;
  }
  return <BinaryFilePlaceholder controller={controller} preview={activePreview} labels={labels} className={className} />;
});

const ReadOnlyWorkspaceEditor = forwardRef<WorkspaceTextEditorHandle, {
  readonly sessionId: string;
  readonly path: string;
  readonly text: string;
  readonly languageId?: string;
  readonly editorLabel: string;
  readonly markdownMermaidLabels: WorkspaceMarkdownMermaidLabels;
  readonly markdownImageLabels: WorkspaceMarkdownImageLabels;
  readonly markdownImageResolver: WorkspaceMarkdownImageResolver;
  readonly scrollKey: string;
  readonly suppressInitialScrollRestore: boolean;
  readonly quoteLabel: string;
  readonly onSearchStateChange?: (state: WorkspaceEditorSearchState) => void;
  readonly onSelectionQuote?: (quote: ComposerFileSelectionQuoteDraft) => void;
}>(function ReadOnlyWorkspaceEditor({ sessionId, path, text, languageId, editorLabel, markdownMermaidLabels, markdownImageLabels, markdownImageResolver, scrollKey, suppressInitialScrollRestore, quoteLabel, onSearchStateChange, onSelectionQuote }, forwardedRef) {
  const rootRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<WorkspaceTextEditorHandle>(null);
  const selectionRef = useRef<WorkspaceEditorSelection | undefined>(undefined);
  useImperativeHandle(forwardedRef, () => ({
    getValue: () => editorRef.current?.getValue() ?? text,
    getSelection: () => editorRef.current?.getSelection(),
    focus: () => editorRef.current?.focus(),
    search: (query, line) => editorRef.current?.search(query, line) ?? false,
    searchState: (query, line) => editorRef.current?.searchState(query, line) ?? { query, total: 0, activeIndex: 0, truncated: false },
    activateSearch: (query, index) => editorRef.current?.activateSearch(query, index) ?? { query, total: 0, activeIndex: 0, truncated: false },
    clearSearch: () => editorRef.current?.clearSearch(),
    insertMarkdownTableAt: () => false,
    revealLine: (line) => editorRef.current?.revealLine(line)
  }), [text]);
  const commitQuote = useCallback((quote: ComposerSelectionQuoteDraft): void => {
    if (quote.kind === "file") onSelectionQuote?.(quote);
  }, [onSelectionQuote]);
  return <div ref={rootRef} className="workspace-file-editor-pane workspace-file-editor-pane--read-only">
    <WorkspaceTextEditor ref={editorRef} path={path} value={text} languageId={languageId} readOnly scrollKey={scrollKey} suppressInitialScrollRestore={suppressInitialScrollRestore} ariaLabel={editorLabel} markdownMermaidLabels={markdownMermaidLabels} markdownImageLabels={markdownImageLabels} markdownImageResolver={markdownImageResolver} onSearchStateChange={onSearchStateChange} onSelectionChange={(selection) => { selectionRef.current = selection; }} />
    {onSelectionQuote !== undefined && <SelectionQuoteButton
      sessionId={sessionId}
      containerRef={rootRef}
      sourcePath={path}
      getQuoteText={() => (selectionRef.current ?? editorRef.current?.getSelection())?.text ?? null}
      getQuoteMetadata={() => {
        const selection = selectionRef.current ?? editorRef.current?.getSelection();
        return selection === undefined ? null : { startLine: selection.startLine, endLine: selection.endLine };
      }}
      label={quoteLabel}
      onCommit={commitQuote}
    />}
  </div>;
});

function SvgFilePreview({ text, name, labels }: {
  readonly text: string;
  readonly name: string;
  readonly labels: WorkspaceFileBodyLabels;
}): JSX.Element {
  const [image, setImage] = useState<{ readonly text: string; readonly url: string }>();
  const [failedUrl, setFailedUrl] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
    setImage({ text, url });
    return () => URL.revokeObjectURL(url);
  }, [text]);
  const url = image?.text === text ? image.url : undefined;
  // Image mode disables SVG scripts and external resource loads.
  return <div className="workspace-file-body__media-stage workspace-file-body__svg-stage">
    {url === undefined ? <Spinner label={labels.loading} />
      : failedUrl === url ? <BodyInlineEmpty label={labels.imageUnavailable} icon={<ImageOff aria-hidden="true" />} />
        : <img key={url} src={url} alt={name} onError={() => setFailedUrl(url)} />}
  </div>;
}

function AuthenticatedImagePreview({ ownerKey, controller, preview, labels, onSendToChat, className }: {
  readonly ownerKey: string;
  readonly controller: WorkspaceFileBodyController;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
  readonly onSendToChat?: import("../file-attachment-insertion.js").ImageToChat;
  readonly className?: string;
}): JSX.Element {
  const artifact = useAuthenticatedArtifactUrl(controller, preview.blobId);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <section className={cx("workspace-file-body workspace-file-body--media", className)} data-file-kind="image">
    <div className="workspace-file-body__media-stage">
      {artifact.status === "loading" && <Spinner label={labels.loading} />}
      {artifact.status === "error" && <BodyInlineEmpty label={labels.imageUnavailable} icon={<ImageOff aria-hidden="true" />} />}
      {artifact.status === "ready" && <button
        ref={openButtonRef}
        type="button"
        className="workspace-file-body__image-open"
        aria-label={`${labels.imageOpen}: ${preview.name}`}
        onClick={() => setOpen(true)}
      ><img src={artifact.url} alt={preview.name} /></button>}
    </div>
    <FileMeta preview={preview} locale={controller.state.effectiveLocale} />
    <DownloadAction controller={controller} preview={preview} labels={labels} />
    {open && artifact.status === "ready" && <WorkspaceImageLightbox
      ownerKey={JSON.stringify([ownerKey, preview.blobId])}
      src={artifact.url}
      name={preview.name}
      mediaType={preview.mediaType}
      labels={imageLightboxLabels(labels)}
      returnFocus={openButtonRef.current}
      onClose={() => setOpen(false)}
      onDownload={(context) => preview.blobId === undefined
        ? Promise.reject(new Error(labels.downloadUnavailable))
        : controller.downloadArtifact(preview.blobId, preview.name, context)}
      onSendToChat={onSendToChat}
    />}
  </section>;
}

function AuthenticatedAudioPreview({ ownerKey, controller, preview, labels, className }: {
  readonly ownerKey: string;
  readonly controller: WorkspaceFileBodyController;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
  readonly className?: string;
}): JSX.Element {
  const artifact = useAuthenticatedArtifactUrl(controller, preview.blobId);
  const locale = controller.state.effectiveLocale;
  return <section className={cx("workspace-file-body workspace-file-body--media", className)} data-file-kind="audio">
    <div className="workspace-file-body__media-stage">
      {artifact.status === "error" ? <span className="audio-preview__feedback is-error" role="alert">{labels.unavailable}</span>
        : artifact.status === "loading" ? <Spinner label={labels.loading} /> : <AudioPreview
        src={artifact.url}
        ownerKey={ownerKey}
        name={preview.name}
        labels={{ player: translate(locale, "timeline.audioPlayer", { name: preview.name }), loading: labels.loading, unavailable: labels.unavailable, copyDescription: translate(locale, "media.copyDescription"), copying: translate(locale, "media.copyingDescription"), copied: translate(locale, "media.descriptionCopied"), copyFailed: translate(locale, "media.descriptionCopyFailed") }}
      />}
    </div>
    <FileMeta preview={preview} locale={locale} />
    <DownloadAction controller={controller} preview={preview} labels={labels} />
  </section>;
}

function AuthenticatedVideoPreview({ ownerKey, controller, preview, labels, className }: {
  readonly ownerKey: string;
  readonly controller: WorkspaceFileBodyController;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
  readonly className?: string;
}): JSX.Element {
  const artifact = useAuthenticatedArtifactUrl(controller, preview.blobId);
  const [failedUrl, setFailedUrl] = useState<string>();
  const locale = controller.state.effectiveLocale;
  if (artifact.status === "error" || (artifact.status === "ready" && failedUrl === artifact.url)) {
    return <BinaryFilePlaceholder controller={controller} preview={preview} labels={labels} className={className} />;
  }
  return <section className={cx("workspace-file-body workspace-file-body--media", className)} data-file-kind="video">
    <div className="workspace-file-body__media-stage">
      {artifact.status === "loading" && <Spinner label={labels.loading} />}
      {artifact.status === "ready" && <VideoPreview
        src={artifact.url}
        ownerKey={ownerKey}
        labels={{ open: translate(locale, "media.openVideo", { name: preview.name }), player: translate(locale, "timeline.videoPlayer", { name: preview.name }), loading: labels.loading, unavailable: labels.unavailable, close: labels.close, playBlocked: translate(locale, "media.playBlocked") }}
        onError={() => setFailedUrl(artifact.url)}
      />}
    </div>
    <FileMeta preview={preview} locale={controller.state.effectiveLocale} />
    <DownloadAction controller={controller} preview={preview} labels={labels} />
  </section>;
}

function AuthenticatedModelPreview({ controller, workspaceId, preview, labels, className }: {
  readonly controller: WorkspaceFileBodyController;
  readonly workspaceId: string;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
  readonly className?: string;
}): JSX.Element {
  const artifact = useWorkspaceModelArtifactUrl(controller, workspaceId, preview);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string>();
  if (artifact.status === "error" || (artifact.status === "ready" && failedUrl === artifact.url)) {
    return <BinaryFilePlaceholder controller={controller} preview={preview} labels={labels} className={className} />;
  }
  const viewerLabels = { loading: labels.modelLoading, unavailable: labels.modelUnavailable };
  return <section className={cx("workspace-file-body workspace-file-body--media workspace-file-body--model", className)} data-file-kind="model">
    <div className="workspace-file-body__media-stage">
      {artifact.status === "loading" && <Spinner label={labels.modelLoading} />}
      {artifact.status === "ready" && <div className="workspace-file-body__model-stage">
        <WorkspaceModelViewer
          src={artifact.url}
          name={preview.name}
          labels={viewerLabels}
          onError={() => setFailedUrl(artifact.url)}
        />
        <IconButton
          buttonRef={openButtonRef}
          className="workspace-file-body__model-open"
          label={`${labels.modelOpen}: ${preview.name}`}
          tip={labels.modelOpen}
          onClick={() => setOpen(true)}
        ><Maximize2 aria-hidden="true" /></IconButton>
      </div>}
    </div>
    <FileMeta preview={preview} locale={controller.state.effectiveLocale} />
    <DownloadAction controller={controller} preview={preview} labels={labels} />
    {open && artifact.status === "ready" && <WorkspaceModelLightbox
      src={artifact.url}
      name={preview.name}
      labels={modelLightboxLabels(labels)}
      returnFocus={openButtonRef.current}
      onClose={() => setOpen(false)}
      onDownload={(context) => preview.blobId === undefined
        ? Promise.reject(new Error(labels.downloadUnavailable))
        : controller.downloadArtifact(preview.blobId, preview.name, context)}
    />}
  </section>;
}

function AuthenticatedPdfPreview({ controller, workspaceId, preview, labels, canRetry, canOpenLocalPdfSource, className }: {
  readonly controller: WorkspaceFileBodyController;
  readonly workspaceId: string;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
  readonly canRetry: boolean;
  readonly canOpenLocalPdfSource: boolean;
  readonly className?: string;
}): JSX.Element {
  const artifact = useAuthenticatedArtifactUrl(controller, preview.blobId);
  const scrollRoot = useRef<HTMLDivElement>(null);
  // Retry just the renderer, keeping the current artifact lease. A reused URL alone is not an owner.
  const renderOwner = useMemo(() => ({}), [artifact, preview.revision]);
  const [failedOwner, setFailedOwner] = useState<object>();
  if (artifact.status === "error" || (artifact.status === "ready" && failedOwner === renderOwner)) {
    return <BinaryFilePlaceholder controller={controller} preview={preview} labels={labels} className={className}
      sourceActions={<>
        {canRetry && artifact.status === "ready" && artifact.url !== "" && <Button onClick={() => setFailedOwner(undefined)}>{labels.retry}</Button>}
        {canOpenLocalPdfSource && <LocalPdfSourceActions controller={controller} workspaceId={workspaceId} preview={preview} />}
      </>} />;
  }
  return <section className={cx("workspace-file-body workspace-file-body--pdf", className)} data-file-kind="pdf">
    <div ref={scrollRoot} className="workspace-file-body__pdf-stage">
      {artifact.status === "loading" && <BodyInlineEmpty label={labels.loading} icon={<Spinner label={labels.loading} />} />}
      {artifact.status === "ready" && <WorkspacePdfCanvas
        key={preview.revision}
        url={artifact.url}
        label={`${labels.pdfPreview}: ${preview.name}`}
        loadingLabel={labels.loading}
        scrollRoot={scrollRoot}
        onError={() => setFailedOwner(renderOwner)}
      />}
    </div>
    <div className="workspace-file-body__pdf-footer">
      <FileMeta preview={preview} locale={controller.state.effectiveLocale} />
      <DownloadAction controller={controller} preview={preview} labels={labels} />
    </div>
  </section>;
}

function LocalPdfSourceActions({ controller, workspaceId, preview }: {
  readonly controller: WorkspaceFileBodyController;
  readonly workspaceId: string;
  readonly preview: WorkspaceFilePreviewView;
}): JSX.Element | null {
  const { activeProfile, connectionGeneration, effectiveLocale } = controller.state;
  if (!activeProfile?.managedLocal || preview.kind !== "blob" || !preview.revision || !isPdfPath(preview.path) ||
    preview.byteSize === undefined || preview.byteSize > WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES ||
    typeof window === "undefined" || !nativeWorkspaceFileSourceAvailable(window.jokoDesktop)) return null;
  const source = { profileId: activeProfile.id, serverId: activeProfile.serverId, workspaceId, path: preview.path, revision: preview.revision };
  const ownerKey = JSON.stringify([connectionGeneration, source]);
  const openLabel = translate(effectiveLocale, "workspace.openPdfInSystem");
  const revealLabel = translate(effectiveLocale, "workspace.openPdfContainingFolder");
  return <>
    <ArtifactDownloadButton ownerKey={ownerKey} connectionOwner={controller.getArtifactUrl} tone="secondary"
      label={openLabel} errorLabel={translate(effectiveLocale, "media.fileOpenFailed")}
      action={(context) => openNativeWorkspaceFileSource({ ...source, action: "open" }, context)}>
      <ExternalLink aria-hidden="true" />{openLabel}
    </ArtifactDownloadButton>
    <ArtifactDownloadButton ownerKey={ownerKey} connectionOwner={controller.getArtifactUrl} tone="secondary"
      label={revealLabel} errorLabel={translate(effectiveLocale, "media.sourceRevealFailed")}
      action={(context) => openNativeWorkspaceFileSource({ ...source, action: "reveal" }, context)}>
      <FolderOpen aria-hidden="true" />{revealLabel}
    </ArtifactDownloadButton>
  </>;
}

function BinaryFilePlaceholder({ controller, preview, labels, className, sourceActions }: {
  readonly controller: WorkspaceFileBodyController;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
  readonly className?: string;
  readonly sourceActions?: ReactNode;
}): JSX.Element {
  const iconKind = workspaceFilePlaceholderIconKind(preview.path);
  const Icon = iconKind === "markdown" ? FileText : iconKind === "code" ? FileCode2 : iconKind === "image" ? FileImage : File;
  return <section className={cx("workspace-file-body workspace-file-body--unsupported", className)} data-file-kind={preview.kind}>
    <span className="workspace-file-body__file-icon" aria-hidden="true"><Icon /></span>
    <div><strong>{preview.name}</strong><FileMeta preview={preview} locale={controller.state.effectiveLocale} includeName={false} fallbackType={labels.binary} /><p>{preview.summary || labels.unavailable}</p></div>
    <div className="workspace-file-body__fallback-actions">
      <DownloadAction controller={controller} preview={preview} labels={labels} />
      {sourceActions}
    </div>
  </section>;
}

export function workspaceFilePlaceholderIconKind(path: string): "markdown" | "code" | "image" | "file" {
  if (isWorkspaceMarkdownPath(path)) return "markdown";
  if (/\.(?:png|jpe?g|gif|webp|bmp|ico|tga|tiff)$/iu.test(path)) return "image";
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cpp|cc|cxx|hpp|cs|php|dart|lua|sh|bash|zsh|ps1|ya?ml|toml|ini|jsonc?|xml|html?|xhtml|svg|vue|svelte|css|scss|sass|less|sql|graphql|gql|diff|patch|csproj|sln|shader|unityproj|asmdef)$/iu.test(path)
    ? "code"
    : "file";
}

function DownloadAction({ controller, preview, labels }: {
  readonly controller: WorkspaceFileBodyController;
  readonly preview: WorkspaceFilePreviewView;
  readonly labels: WorkspaceFileBodyLabels;
}): JSX.Element {
  const available = preview.blobId !== undefined && preview.blobId !== "";
  return <ArtifactDownloadButton
    ownerKey={JSON.stringify([preview.path, preview.blobId, preview.name])}
    connectionOwner={controller.getArtifactUrl}
    tone="secondary"
    className="workspace-file-body__download"
    disabled={!available}
    label={labels.download}
    errorLabel={labels.downloadUnavailable}
    action={(context) => controller.downloadArtifact(preview.blobId as string, preview.name, context)}
  />;
}

function FileMeta({ preview, locale, includeName = true, fallbackType }: {
  readonly preview: WorkspaceFilePreviewView;
  readonly locale: AppController["state"]["effectiveLocale"];
  readonly includeName?: boolean;
  readonly fallbackType?: string;
}): JSX.Element {
  const details = [...workspaceFileMetadata(preview, locale)];
  if (details.length === 0 && fallbackType !== undefined) details.push(fallbackType);
  return <span className="workspace-file-body__meta">{[
    includeName ? preview.name : undefined,
    ...details
  ].filter((value): value is string => value !== undefined && value !== "").join(" · ")}</span>;
}

function workspaceFileMetadata(
  preview: WorkspaceFilePreviewView,
  locale: AppController["state"]["effectiveLocale"]
): readonly string[] {
  return [
    preview.byteSize === undefined ? undefined : formatWorkspaceFileBytes(preview.byteSize),
    preview.modifiedAt === undefined
      ? undefined
      : translate(locale, "workspace.modifiedAt", { time: formatWorkspaceFileMtime(preview.modifiedAt) })
  ].filter((value): value is string => value !== undefined);
}

function BodyState({ children, className, error = false }: { readonly children: string; readonly className?: string; readonly error?: boolean }): JSX.Element {
  return <div className={cx("workspace-file-body workspace-file-body__state", error && "is-error", className)} role={error ? "alert" : "status"}>{children}</div>;
}

function BodyInlineEmpty({ label, icon }: { readonly label: string; readonly icon?: JSX.Element }): JSX.Element {
  return <div className="workspace-file-body__inline-empty">{icon}<span>{label}</span></div>;
}

function DelayedLoading({ className, label }: { readonly className?: string; readonly label: string }): JSX.Element {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 30);
    return () => window.clearTimeout(timer);
  }, []);
  return <div className={cx("workspace-file-body workspace-file-body__state", className)} role="status" aria-label={label}>{visible && <Spinner label={label} />}</div>;
}

type ArtifactUrlState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly url: string }
  | { readonly status: "error" };

function useAuthenticatedArtifactUrl(controller: WorkspaceFileBodyController, blobId: string | undefined): ArtifactUrlState {
  const acquire = controller.getArtifactUrl;
  const release = controller.releaseArtifactUrl;
  const owner = useMemo(() => ({}), [acquire, release, blobId]);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const [state, setState] = useState<{ readonly owner: object; readonly value: ArtifactUrlState }>({ owner, value: { status: "loading" } });
  useEffect(() => {
    let active = true;
    let acquired = false;
    let released = false;
    const current = (): boolean => active && ownerRef.current === owner;
    const releaseAcquired = (): void => {
      if (!acquired || released || blobId === undefined) return;
      released = true;
      release(blobId);
    };
    setState({ owner, value: { status: "loading" } });
    if (blobId === undefined || blobId === "") {
      setState({ owner, value: { status: "error" } });
      return () => { active = false; };
    }
    void acquire(blobId).then((url) => {
      acquired = true;
      if (current()) setState({ owner, value: { status: "ready", url } });
      else releaseAcquired();
    }).catch(() => {
      if (current()) setState({ owner, value: { status: "error" } });
    });
    return () => {
      active = false;
      releaseAcquired();
    };
  }, [acquire, release, blobId, owner]);
  return state.owner === owner ? state.value : { status: "loading" };
}

function useWorkspaceModelArtifactUrl(
  controller: WorkspaceFileBodyController,
  workspaceId: string,
  preview: WorkspaceFilePreviewView
): ArtifactUrlState {
  const source = useAuthenticatedArtifactUrl(controller, preview.blobId);
  const sourceUrl = source.status === "ready" ? source.url : undefined;
  const acquire = controller.getArtifactUrl;
  const release = controller.releaseArtifactUrl;
  const owner = useMemo(() => ({}), [acquire, release, source.status, sourceUrl, preview.path, preview.truncated, workspaceId]);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const [gltf, setGltf] = useState<{ readonly owner: object; readonly value: ArtifactUrlState }>({ owner, value: { status: "loading" } });
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    const requestController = controllerRef.current;
    const current = (): boolean => active && ownerRef.current === owner;
    const assertCurrent = (): void => {
      if (!current()) throw new Error("The model resource request is no longer active.");
    };
    let materialized: Awaited<ReturnType<typeof materializeWorkspaceModelSource>> | undefined;
    if (sourceUrl === undefined || preview.truncated) {
      setGltf({ owner, value: preview.truncated ? { status: "error" } : { status: "loading" } });
      return () => { active = false; };
    }
    setGltf({ owner, value: { status: "loading" } });
    void materializeWorkspaceModelSource({
      sourceUrl,
      modelPath: preview.path,
      fetchSource: async (input, init) => {
        assertCurrent();
        const response = await fetch(input, { ...init, signal: abort.signal });
        assertCurrent();
        return response;
      },
      createObjectUrl: (blob) => { assertCurrent(); return URL.createObjectURL(blob); },
      loadResource: async (path) => {
        assertCurrent();
        const dependency = await requestController.readWorkspaceFile(workspaceId, path);
        assertCurrent();
        if (dependency.path !== path || dependency.truncated) throw new Error("The model resource is unavailable.");
        if (dependency.kind === "text" && dependency.text !== undefined) {
          return new Blob([dependency.text], { type: dependency.mediaType || workspaceModelResourceMediaType(path) });
        }
        if (dependency.blobId === undefined || dependency.blobId === "") throw new Error("The model resource is unavailable.");
        const url = await acquire(dependency.blobId);
        try {
          assertCurrent();
          const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: abort.signal });
          assertCurrent();
          if (!response.ok) throw new Error("The model resource could not be read.");
          const blob = await response.blob();
          assertCurrent();
          return blob;
        } finally {
          release(dependency.blobId);
        }
      }
    }).then((result) => {
      materialized = result;
      if (current()) setGltf({ owner, value: { status: "ready", url: result.url } });
      else result.dispose();
    }, () => {
      if (current()) setGltf({ owner, value: { status: "error" } });
    });
    return () => {
      active = false;
      abort.abort();
      materialized?.dispose();
    };
  }, [acquire, release, owner, preview.path, preview.truncated, sourceUrl, workspaceId]);
  if (preview.truncated) return { status: "error" };
  return source.status === "error" ? source : gltf.owner === owner ? gltf.value : { status: "loading" };
}

export function workspaceFileBodyKind(path: string, preview: WorkspaceFilePreviewView): "text" | "markdown" | "drawio" | "spreadsheet" | "image" | "model" | "pdf" | "video" | "audio" | "binary" {
  if (isModelPath(path)) return "model";
  if (isXlsxSpreadsheetPath(path) || delimitedSeparatorForPath(path) !== null) return "spreadsheet";
  if (preview.kind === "text") {
    if (isWorkspaceMarkdownPath(path)) return "markdown";
    if (isDrawioPath(path)) return "drawio";
    return "text";
  }
  const mediaType = preview.mediaType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!isSvgPath(path) && (preview.kind === "image" || isRasterImagePath(path) || isRasterImageMediaType(mediaType))) return "image";
  if (isPdfPath(path) || mediaType === "application/pdf") return "pdf";
  if (isVideoPath(path) || mediaType.startsWith("video/")) return "video";
  if (isAudioPath(path) || /^audio\/[^/\s]+$/u.test(mediaType)) return "audio";
  return "binary";
}

function isDrawioPath(path: string): boolean {
  return isDrawioFilePath(path);
}

function isSvgPath(path: string): boolean {
  return /\.svg$/iu.test(path) && !isDrawioFilePath(path);
}

function isPdfPath(path: string): boolean {
  return /\.pdf$/iu.test(path);
}

function isVideoPath(path: string): boolean {
  return /\.(?:mp4|m4v|mov|webm)$/iu.test(path);
}

function isAudioPath(path: string): boolean {
  return /\.(?:mp3|wav|ogg|oga|m4a|aac|flac|opus)$/iu.test(path);
}

function isModelPath(path: string): boolean {
  return /\.(?:glb|gltf)$/iu.test(path);
}

function workspaceModelResourceMediaType(path: string): string {
  if (/\.bin$/iu.test(path)) return "application/octet-stream";
  if (/\.ktx2$/iu.test(path)) return "image/ktx2";
  if (/\.jpe?g$/iu.test(path)) return "image/jpeg";
  if (/\.png$/iu.test(path)) return "image/png";
  if (/\.webp$/iu.test(path)) return "image/webp";
  return "application/octet-stream";
}

function isRasterImagePath(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|bmp|ico)$/iu.test(path);
}

function isRasterImageMediaType(mediaType: string): boolean {
  return /^(?:image\/(?:png|jpeg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon))$/u.test(mediaType);
}

function workspaceImageName(source: string): string {
  if (/^data:image\//iu.test(source)) {
    const subtype = /^data:image\/([a-z\d.+-]+)/iu.exec(source)?.[1]?.replace("svg+xml", "svg") ?? "png";
    return `image.${subtype}`;
  }
  const clean = source.split(/[?#]/u, 1)[0] ?? source;
  const name = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1);
  return name || "image";
}

function workspaceImageMediaType(source: string): string | undefined {
  const match = /^data:([^;,]+)/iu.exec(source);
  return match?.[1];
}

export function formatWorkspaceFileBytes(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KB`;
  if (value < 1_073_741_824) return `${(value / 1_048_576).toFixed(1)} MB`;
  return `${(value / 1_073_741_824).toFixed(2)} GB`;
}

export function formatWorkspaceFileMtime(value: number): string {
  const date = new Date(value);
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function useWorkspaceFileBodyLabels(locale: AppController["state"]["effectiveLocale"], overrides: Partial<WorkspaceFileBodyLabels> | undefined): WorkspaceFileBodyLabels {
  return useMemo(() => ({
    selectFile: translate(locale, "workspace.noSelection"),
    loading: translate(locale, "workspace.loadingPreview"),
    editor: translate(locale, "workspace.editor"),
    unsaved: translate(locale, "workspace.unsaved"),
    saving: translate(locale, "workspace.saving"),
    save: translate(locale, "workspace.save"),
    insertTable: translate(locale, "workspace.insertTable"),
    addRowAbove: translate(locale, "workspace.tableAddRowAbove"),
    addRowBelow: translate(locale, "workspace.tableAddRowBelow"),
    deleteRow: translate(locale, "workspace.tableDeleteRow"),
    addColumnLeft: translate(locale, "workspace.tableAddColumnLeft"),
    addColumnRight: translate(locale, "workspace.tableAddColumnRight"),
    deleteColumn: translate(locale, "workspace.tableDeleteColumn"),
    deleteTable: translate(locale, "workspace.tableDeleteTable"),
    mermaidZoom: translate(locale, "workspace.mermaidZoom"),
    mermaidCopy: translate(locale, "workspace.mermaidCopy"),
    mermaidCopied: translate(locale, "workspace.mermaidCopied"),
    mermaidCopyFailed: translate(locale, "workspace.mermaidCopyFailed"),
    mermaidEditSource: translate(locale, "workspace.mermaidEditSource"),
    mermaidRenderFailed: translate(locale, "workspace.mermaidRenderFailed"),
    mermaidEditTitle: translate(locale, "workspace.mermaidEditTitle"),
    mermaidSource: translate(locale, "workspace.mermaidSource"),
    mermaidApply: translate(locale, "workspace.mermaidApply"),
    mermaidTargetMissing: translate(locale, "workspace.mermaidTargetMissing"),
    mermaidZoomOut: translate(locale, "workspace.mermaidZoomOut"),
    mermaidZoomIn: translate(locale, "workspace.mermaidZoomIn"),
    cancel: translate(locale, "common.cancel"),
    close: translate(locale, "common.close"),
    documentSearch: translate(locale, "workspace.documentSearch"),
    documentSearchPlaceholder: translate(locale, "workspace.documentSearchPlaceholder"),
    documentSearchPrevious: translate(locale, "workspace.documentSearchPrevious"),
    documentSearchNext: translate(locale, "workspace.documentSearchNext"),
    documentSearchClose: translate(locale, "workspace.documentSearchClose"),
    documentSearchTruncated: translate(locale, "workspace.documentSearchTruncated"),
    saveFailed: translate(locale, "workspace.saveFailed"),
    externalChange: translate(locale, "workspace.externalChange"),
    changedToBinary: translate(locale, "workspace.changedToBinary"),
    reloadDisk: translate(locale, "workspace.reloadDisk"),
    keepEditing: translate(locale, "workspace.keepEditing"),
    overwriteDisk: translate(locale, "workspace.overwriteDisk"),
    addToChat: translate(locale, "timeline.addToChat"),
    truncated: translate(locale, "workspace.previewTruncated"),
    download: translate(locale, "workspace.downloadFile"),
    downloadUnavailable: translate(locale, "workspace.downloadUnavailable"),
    unavailable: translate(locale, "workspace.filePreviewUnavailable"),
    imageUnavailable: translate(locale, "workspace.imageUnavailable"),
    imageOpen: translate(locale, "workspace.imageOpen"),
    imageCopy: translate(locale, "workspace.imageCopy"),
    imageCopied: translate(locale, "workspace.imageCopied"),
    imageCopyFailed: translate(locale, "workspace.imageCopyFailed"),
    imageSaveAs: translate(locale, "workspace.imageSaveAs"),
    imageSaveFailed: translate(locale, "workspace.imageSaveFailed"),
    imageAnnotate: translate(locale, "workspace.imageAnnotate"),
    imageDiscardAnnotation: translate(locale, "workspace.imageDiscardAnnotation"),
    imageUndoAnnotation: translate(locale, "workspace.imageUndoAnnotation"),
    imageSendToChat: translate(locale, "workspace.imageSendToChat"),
    imageSendFailed: translate(locale, "workspace.imageSendFailed"),
    modelLoading: translate(locale, "workspace.modelLoading"),
    modelUnavailable: translate(locale, "workspace.modelUnavailable"),
    modelOpen: translate(locale, "workspace.modelOpen"),
    modelZoomIn: translate(locale, "workspace.modelZoomIn"),
    modelZoomOut: translate(locale, "workspace.modelZoomOut"),
    modelReset: translate(locale, "workspace.modelReset"),
    modelInteractionHint: translate(locale, "workspace.modelInteractionHint"),
    modelDownloadFailed: translate(locale, "workspace.modelDownloadFailed"),
    pdfPreview: translate(locale, "workspace.pdfPreview"),
    drawioRendering: translate(locale, "workspace.drawioRendering"),
    drawioUnavailable: translate(locale, "workspace.drawioPreviewUnavailable"),
    retry: translate(locale, "common.retry"),
    binary: translate(locale, "workspace.binary"),
    ...overrides
  }), [locale, overrides]);
}

const EMPTY_DOCUMENT_SEARCH_STATE: WorkspaceEditorSearchState = { query: "", total: 0, activeIndex: 0, truncated: false };

function emptyDocumentSearchState(query: string): WorkspaceEditorSearchState {
  return query === "" ? EMPTY_DOCUMENT_SEARCH_STATE : { ...EMPTY_DOCUMENT_SEARCH_STATE, query };
}

function documentSearchLabels(labels: WorkspaceFileBodyLabels): WorkspaceDocumentSearchBarLabels {
  return {
    search: labels.documentSearch,
    placeholder: labels.documentSearchPlaceholder,
    previous: labels.documentSearchPrevious,
    next: labels.documentSearchNext,
    close: labels.documentSearchClose,
    truncated: labels.documentSearchTruncated
  };
}

function imageLightboxLabels(labels: WorkspaceFileBodyLabels): WorkspaceImageLightboxLabels {
  return {
    close: labels.close,
    copy: labels.imageCopy,
    copied: labels.imageCopied,
    copyFailed: labels.imageCopyFailed,
    saveAs: labels.imageSaveAs,
    saveFailed: labels.imageSaveFailed,
    annotate: labels.imageAnnotate,
    discardAnnotation: labels.imageDiscardAnnotation,
    undoAnnotation: labels.imageUndoAnnotation,
    sendToChat: labels.imageSendToChat,
    sendFailed: labels.imageSendFailed
  };
}

function modelLightboxLabels(labels: WorkspaceFileBodyLabels): WorkspaceModelLightboxLabels {
  return {
    loading: labels.modelLoading,
    unavailable: labels.modelUnavailable,
    close: labels.close,
    download: labels.download,
    downloadFailed: labels.modelDownloadFailed,
    zoomIn: labels.modelZoomIn,
    zoomOut: labels.modelZoomOut,
    reset: labels.modelReset,
    interactionHint: labels.modelInteractionHint
  };
}

export function workspaceDocumentShortcutAction(
  input: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "defaultPrevented">,
  overrides: AppShortcutOverrides = {},
  platform?: AppShortcutPlatform
): "find" | "save" | undefined {
  if (eventMatchesAppShortcut("find-in-page", input, overrides, platform)) return "find";
  if (eventMatchesAppShortcut("save-file", input, overrides, platform)) return "save";
  return undefined;
}

function workspaceDocumentShortcutBlocked(ownerDocument: Document, root: HTMLElement | null): boolean {
  if (ownerDocument.querySelector(".modal-layer, [role='dialog'][aria-modal='true'], .workspace-image-lightbox, .workspace-model-lightbox, .workspace-mermaid-lightbox") !== null) {
    return true;
  }
  const focused = ownerDocument.activeElement?.closest(".workspace-file-body[data-file-path]");
  return focused != null && focused !== root;
}
