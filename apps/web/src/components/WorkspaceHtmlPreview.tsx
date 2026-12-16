import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { Spinner } from "./ui.js";
import {
  applyWorkspaceHtmlResourceUrls,
  buildSandboxedHtmlDocument,
  bytesToBase64DataUri,
  collectWorkspaceHtmlResourceRefs,
  fetchWorkspaceHtmlResourceUrls,
  planWorkspaceHtmlResources,
  WORKSPACE_HTML_MAX_BYTES,
  workspaceHtmlParentDirectory,
  WorkspaceHtmlResourceBudgetError
} from "./workspace-html-resources.js";

export type WorkspaceHtmlPreviewController = Pick<
  AppController,
  "state" | "readWorkspaceFile" | "getArtifactUrl" | "releaseArtifactUrl"
> & {
  readonly readWorkspaceHtmlSnapshot?: AppController["readWorkspaceHtmlSnapshot"];
};

export interface WorkspaceHtmlPreviewProps {
  readonly controller: WorkspaceHtmlPreviewController;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly name: string;
  readonly revision: string | undefined;
  readonly text: string;
  readonly dirty: boolean;
  readonly reloadToken: number;
  readonly loadingLabel: string;
}

type HtmlPreviewState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly srcDoc: string; readonly failed: number; readonly skipped: number };

const utf8Encoder = new TextEncoder();

export function WorkspaceHtmlPreview({
  controller,
  sessionId,
  workspaceId,
  path,
  name,
  revision,
  text,
  dirty,
  reloadToken,
  loadingLabel
}: WorkspaceHtmlPreviewProps): JSX.Element {
  const locale = controller.state.effectiveLocale;
  const readSnapshot = controller.readWorkspaceHtmlSnapshot;
  const readWorkspaceFile = controller.readWorkspaceFile;
  const acquireArtifactUrl = controller.getArtifactUrl;
  const releaseArtifactUrl = controller.releaseArtifactUrl;
  const owner = useMemo(
    () => ({}),
    [
      controller.state.activeProfile?.serverId,
      controller.state.activeProfile?.id,
      controller.state.connectionGeneration,
      sessionId,
      workspaceId,
      path,
      revision,
      dirty ? text : "",
      dirty,
      reloadToken,
      readSnapshot,
      readWorkspaceFile,
      acquireArtifactUrl,
      releaseArtifactUrl
    ]
  );
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const [state, setState] = useState<{ readonly owner: object; readonly value: HtmlPreviewState }>({
    owner,
    value: { status: "loading" }
  });

  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    const isCurrent = (): boolean => active && !abort.signal.aborted && ownerRef.current === owner;
    const assertCurrent = (): void => {
      if (!isCurrent()) throw new Error("The HTML preview owner changed.");
    };

    setState({ owner, value: { status: "loading" } });
    void (async () => {
      let sourceHtml = text;
      if (!dirty && readSnapshot !== undefined) {
        const snapshot = await readSnapshot(sessionId, workspaceId, path, abort.signal);
        assertCurrent();
        if (snapshot.file.workspaceId !== workspaceId || snapshot.file.relativePath !== path) {
          throw new Error("The HTML preview snapshot did not match the selected workspace file.");
        }
        sourceHtml = snapshot.html;
      }
      const sourceBytes = utf8Encoder.encode(sourceHtml).byteLength;
      if (sourceBytes > WORKSPACE_HTML_MAX_BYTES) {
        if (isCurrent()) {
          setState({
            owner,
            value: { status: "error", message: translate(locale, "workspace.htmlPreviewTooLarge") }
          });
        }
        return;
      }

      const baseDirectory = workspaceHtmlParentDirectory(path);
      const refs = collectWorkspaceHtmlResourceRefs(sourceHtml, baseDirectory);
      const plan = planWorkspaceHtmlResources(refs);
      if (plan.targets.length === 0) {
        if (isCurrent()) {
          setState({
            owner,
            value: {
              status: "ready",
              srcDoc: buildSandboxedHtmlDocument(sourceHtml),
              failed: 0,
              skipped: plan.skipped
            }
          });
        }
        return;
      }

      const outcome = await fetchWorkspaceHtmlResourceUrls(
        plan.targets,
        async (target, maxBytes) => {
          assertCurrent();
          const file = await readWorkspaceFile(workspaceId, target.relativePath);
          assertCurrent();
          if (file.path !== target.relativePath) throw new Error("Workspace returned a mismatched HTML subresource.");
          if (file.truncated || (file.byteSize !== undefined && file.byteSize > maxBytes)) {
            throw new WorkspaceHtmlResourceBudgetError("The HTML subresource exceeded its size limit.");
          }
          if (file.kind === "text" && file.text !== undefined) {
            const bytes = utf8Encoder.encode(file.text);
            if (bytes.byteLength > maxBytes) {
              throw new WorkspaceHtmlResourceBudgetError("The HTML subresource exceeded its size limit.");
            }
            return bytesToBase64DataUri(bytes, target.mimeType);
          }
          if (!file.blobId) throw new Error("The HTML subresource is unavailable.");
          const blobId = file.blobId;
          let acquired = false;
          try {
            const url = await acquireArtifactUrl(blobId);
            acquired = true;
            assertCurrent();
            const response = await fetch(url, {
              credentials: "omit",
              referrerPolicy: "no-referrer",
              signal: abort.signal
            });
            assertCurrent();
            if (!response.ok) throw new Error("The HTML subresource could not be read.");
            const bytes = new Uint8Array(await response.arrayBuffer());
            assertCurrent();
            if (bytes.byteLength > maxBytes) {
              throw new WorkspaceHtmlResourceBudgetError("The HTML subresource exceeded its size limit.");
            }
            return bytesToBase64DataUri(bytes, target.mimeType);
          } finally {
            if (acquired) releaseArtifactUrl(blobId);
          }
        },
        { isCancelled: () => !isCurrent() }
      );
      assertCurrent();
      const hydrated = applyWorkspaceHtmlResourceUrls(sourceHtml, refs, outcome.urls);
      setState({
        owner,
        value: {
          status: "ready",
          srcDoc: buildSandboxedHtmlDocument(hydrated),
          failed: outcome.failed,
          skipped: plan.skipped + outcome.overBudget
        }
      });
    })().catch(() => {
      if (isCurrent()) {
        setState({
          owner,
          value: { status: "error", message: translate(locale, "workspace.htmlPreviewUnavailable") }
        });
      }
    });

    return () => {
      active = false;
      abort.abort();
    };
  }, [
    acquireArtifactUrl,
    dirty,
    locale,
    owner,
    path,
    readSnapshot,
    readWorkspaceFile,
    releaseArtifactUrl,
    sessionId,
    text,
    workspaceId
  ]);

  const current = state.owner === owner ? state.value : { status: "loading" as const };
  if (current.status === "loading") {
    return <div className="workspace-file-body__html-stage workspace-file-body__state" role="status" aria-label={loadingLabel}>
      <Spinner label={loadingLabel} />
    </div>;
  }
  if (current.status === "error") {
    return <div className="workspace-file-body__html-stage workspace-file-body__state is-error" role="alert">
      {current.message}
    </div>;
  }

  return <div className="workspace-file-body__html-stage">
    {(current.failed > 0 || current.skipped > 0) && <div className="workspace-file-body__html-notices">
      {current.failed > 0 && <span role="status">{translate(locale, "workspace.htmlResourcesFailed", { count: current.failed })}</span>}
      {current.skipped > 0 && <span role="status">{translate(locale, "workspace.htmlResourcesSkipped", { count: current.skipped })}</span>}
    </div>}
    <iframe
      className="workspace-file-body__html-frame"
      title={name}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={current.srcDoc}
    />
  </div>;
}
