import { useEffect, useRef, useState, type JSX } from "react";
import { File, RefreshCcw } from "lucide-react";

import type { Theme } from "../model.js";
import viewerUrl from "../vendor/drawio/viewer-static.min.js?url&no-inline";
import { Button, Spinner } from "./ui.js";
import frameUrl from "./workspace-drawio-frame.js?url&no-inline";

export interface WorkspaceDrawioPreviewProps {
  readonly workspaceId: string;
  readonly path: string;
  readonly name: string;
  readonly theme: Theme;
  readonly xml: string;
  readonly metadata: readonly string[];
  readonly loadingLabel: string;
  readonly unavailableLabel: string;
  readonly retryLabel: string;
  /** Re-reads the same workspace-relative file through Orchestrator before rendering again. */
  readonly onRetry: () => Promise<void>;
}

type DrawioRenderState = "loading" | "rendered" | "error";

export function WorkspaceDrawioPreview(props: WorkspaceDrawioPreviewProps): JSX.Element {
  return <DrawioPreviewForFile key={JSON.stringify([props.workspaceId, props.path])} {...props} />;
}

function DrawioPreviewForFile({
  path,
  name,
  theme,
  xml,
  metadata,
  loadingLabel,
  unavailableLabel,
  retryLabel,
  onRetry
}: WorkspaceDrawioPreviewProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const retryingRef = useRef(false);
  const retrySequenceRef = useRef(0);
  const [renderAttempt, setRenderAttempt] = useState(0);
  const [state, setState] = useState<DrawioRenderState>("loading");

  useEffect(() => () => {
    retrySequenceRef.current += 1;
    retryingRef.current = false;
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const frame = document.createElement("iframe");
    frame.title = name;
    frame.sandbox.add("allow-scripts");
    frame.referrerPolicy = "no-referrer";
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data === "joko-drawio-rendered") {
        stopListening();
        setState("rendered");
      } else if (event.data === "joko-drawio-error") {
        fail();
      }
    };
    const stopListening = (): void => {
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timeout);
    };
    const fail = (): void => {
      stopListening();
      frame.remove();
      setState("error");
    };
    const timeout = window.setTimeout(fail, 15_000);
    window.addEventListener("message", onMessage);
    frame.addEventListener("load", () => {
      // The one-use frame has an opaque origin, so it cannot accept an exact targetOrigin.
      frame.contentWindow?.postMessage({ type: "joko-drawio-render", xml, theme }, "*");
    }, { once: true });
    setState("loading");
    frame.srcdoc = drawioFrameDocument(window.location.href);
    container.append(frame);
    return () => {
      stopListening();
      frame.remove();
    };
  }, [name, renderAttempt, theme, xml]);

  const retry = async (): Promise<void> => {
    if (retryingRef.current) return;
    const sequence = retrySequenceRef.current + 1;
    retrySequenceRef.current = sequence;
    retryingRef.current = true;
    setState("loading");
    try {
      await onRetry();
      if (retrySequenceRef.current !== sequence) return;
      setRenderAttempt((current) => current + 1);
    } catch {
      if (retrySequenceRef.current === sequence) setState("error");
    } finally {
      if (retrySequenceRef.current === sequence) retryingRef.current = false;
    }
  };

  return <div className="workspace-drawio-preview" data-drawio-path={path}>
    <div className="workspace-drawio-preview__stage" hidden={state === "error"} ref={containerRef} />
    {state === "loading" && <div className="workspace-drawio-preview__loading" role="status"><Spinner label={loadingLabel} /><span>{loadingLabel}</span></div>}
    {state === "error" && <WorkspaceDrawioUnavailable
      name={name}
      metadata={metadata}
      unavailableLabel={unavailableLabel}
      retryLabel={retryLabel}
      onRetry={() => { void retry(); }}
    />}
  </div>;
}

export function WorkspaceDrawioUnavailable({ name, metadata, unavailableLabel, retryLabel, onRetry }: {
  readonly name: string;
  readonly metadata: readonly string[];
  readonly unavailableLabel: string;
  readonly retryLabel: string;
  readonly onRetry: () => void;
}): JSX.Element {
  return <div className="workspace-drawio-preview__fallback" role="status">
    <span className="workspace-drawio-preview__file-icon" aria-hidden="true"><File /></span>
    <div className="workspace-drawio-preview__fallback-copy">
      <strong>{name}</strong>
      {metadata.length > 0 && <span className="workspace-drawio-preview__metadata">{metadata.join(" · ")}</span>}
      <p>{unavailableLabel}</p>
    </div>
    <Button tone="primary" className="workspace-drawio-preview__retry" onClick={onRetry}>
      <RefreshCcw aria-hidden="true" />{retryLabel}
    </Button>
  </div>;
}

function drawioFrameDocument(baseUrl: string): string {
  const scripts = [viewerUrl, frameUrl].map(asset => new URL(asset, baseUrl));
  const scriptPaths = scripts.map(url => `${url.protocol}//${url.host}${url.pathname}`).join(" ");
  const policy = `default-src 'none'; script-src ${scriptPaths}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${htmlAttribute(policy)}">
<style>html,body{margin:0}body{box-sizing:border-box;min-height:100vh;display:grid;place-items:center;padding:24px}#diagram{max-width:100%;min-width:0}</style>
<div id="diagram" class="mxgraph"></div>
${scripts.map(url => `<script src="${htmlAttribute(url.href)}"></script>`).join("\n")}`;
}

function htmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}
