import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  JSX,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode
} from "react";
import { Columns2, Focus, GripVertical, PanelBottomClose, Rows2, X } from "lucide-react";
import type { SessionView } from "../model.js";
import {
  resizeSessionSplit,
  sessionSplitPanes,
  splitPaneId,
  setRootSessionSplitAxis,
  type SessionSplitBranch,
  type SessionSplitLayout,
  type SessionSplitNode,
  type SessionSplitSide
} from "../session-split-layout.js";
import type { Translator } from "./types.js";
import { IconButton, cx } from "./ui.js";
import { acceptsPartnerDrop, takePartnerDrop, type PartnerDrop } from "../partner-split-drag.js";
import { SESSION_LINK_DRAG_MIME } from "./composer-internal-drop.js";
import { moveTablistSelection } from "./tablist-navigation.js";

export const SESSION_SPLIT_DRAG_TYPE = "application/x-joko-session";
export const SESSION_SPLIT_MINIMUM_WIDTH = 280;
export const SESSION_SPLIT_MINIMUM_HEIGHT = 220;
const SESSION_SPLIT_GUTTER_SIZE = 6;

export interface SessionSplitViewProps {
  readonly layout: SessionSplitLayout;
  readonly currentSessionId: string;
  readonly focusedSessionId: string;
  readonly sessions: readonly SessionView[];
  readonly conversationNames?: ReadonlyMap<string, string>;
  readonly t: Translator;
  readonly renderPane: (sessionId: string) => ReactNode;
  readonly onLayoutChange: (layout: SessionSplitLayout) => void;
  readonly onFocus: (sessionId: string) => void;
  readonly onVisibleSessionIdsChange?: (sessionIds: readonly string[] | undefined) => void;
  readonly onPreviewFocus?: (sessionId: string) => void;
  readonly onClose: (sessionId: string) => void;
  readonly onDropSession: (sessionId: string, anchorSessionId: string, side: SessionSplitSide) => void;
  readonly onDropPartner?: (partner: PartnerDrop, anchorSessionId: string, side: SessionSplitSide) => void;
}

export function SessionSplitView(props: SessionSplitViewProps): JSX.Element {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState<boolean>();
  const panes = useMemo(() => sessionSplitPanes(props.layout.root), [props.layout.root]);
  const taskNames = useMemo(() => new Map(props.sessions.map((session) => [session.id, session.name])), [props.sessions]);
  const sessionNames = useMemo(() => {
    const names = new Map(taskNames);
    for (const pane of panes) {
      if (pane.conversation) names.set(splitPaneId(pane), props.conversationNames?.get(pane.key) ?? props.t("contacts.groups"));
    }
    return names;
  }, [panes, taskNames, props.conversationNames, props.t]);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (surface === null) return;
    const minimum = sessionSplitMinimumSize(props.layout.root);
    const update = (): void => setCompact(
      surface.clientWidth < minimum.width || surface.clientHeight < minimum.height
    );
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [props.layout.root]);

  const compactSessionId = panes.some((pane) => splitPaneId(pane) === props.focusedSessionId)
    ? props.focusedSessionId
    : panes[0] ? splitPaneId(panes[0]) : props.currentSessionId;
  const visibleSessionIds = useMemo(() => (props.layout.root === undefined ? [props.currentSessionId]
    : compact === undefined ? [] : compact ? [compactSessionId] : panes.map(splitPaneId))
    .filter(id => taskNames.has(id) && !panes.some(pane => pane.conversation && splitPaneId(pane) === id)),
  [compact, compactSessionId, panes, props.currentSessionId, props.layout.root, taskNames]);
  const onVisibleSessionIdsChange = props.onVisibleSessionIdsChange;
  useLayoutEffect(() => { onVisibleSessionIdsChange?.(visibleSessionIds); }, [onVisibleSessionIdsChange, visibleSessionIds]);
  useLayoutEffect(() => () => onVisibleSessionIdsChange?.(undefined), [onVisibleSessionIdsChange]);
  const content = props.layout.root === undefined
    ? <SessionSplitLeaf
        sessionId={props.currentSessionId}
        name={sessionNames.get(props.currentSessionId) ?? props.t("session.unnamed")}
        active
        only
        t={props.t}
        onFocus={props.onFocus}
        onPreviewFocus={props.onPreviewFocus}
        onClose={props.onClose}
        onDropSession={props.onDropSession} onDropPartner={props.onDropPartner}
      >{props.renderPane(props.currentSessionId)}</SessionSplitLeaf>
    : compact
      ? <div className="session-split-compact">
          <div className="session-split-compact__tabs" role="tablist" aria-label={props.t("split.tasks")} aria-orientation="horizontal">
            {panes.map((pane) => <button
              key={pane.key}
              type="button"
              role="tab"
              aria-selected={splitPaneId(pane) === compactSessionId}
              tabIndex={splitPaneId(pane) === compactSessionId ? 0 : -1}
              className={cx(splitPaneId(pane) === compactSessionId && "is-active")}
              onClick={() => props.onFocus(splitPaneId(pane))}
              onKeyDown={(event) => moveTablistSelection(event, "horizontal")}
            >{sessionNames.get(splitPaneId(pane)) ?? props.t("session.unnamed")}</button>)}
          </div>
          <SessionSplitLeaf
            sessionId={compactSessionId}
            name={sessionNames.get(compactSessionId) ?? props.t("session.unnamed")}
            active
            only={false}
            t={props.t}
            onFocus={props.onFocus}
            onPreviewFocus={props.onPreviewFocus}
            onClose={props.onClose}
            onDropSession={props.onDropSession} onDropPartner={props.onDropPartner}
          >{props.renderPane(compactSessionId)}</SessionSplitLeaf>
        </div>
      : <SessionSplitTree {...props} node={props.layout.root} sessionNames={sessionNames} />;

  return <div ref={surfaceRef} className={cx("session-split-view", compact && "is-compact")}>
    {props.layout.root?.kind === "split" && !compact && <div className="session-split-view__toolbar" role="toolbar" aria-label={props.t("split.layout")}>
      <IconButton
        className={cx(props.layout.root.axis === "row" && "is-active")}
        label={props.t("split.rootHorizontal")}
        onClick={() => props.onLayoutChange(setRootSessionSplitAxis(props.layout, "row"))}
      ><Columns2 aria-hidden="true" /></IconButton>
      <IconButton
        className={cx(props.layout.root.axis === "column" && "is-active")}
        label={props.t("split.rootVertical")}
        onClick={() => props.onLayoutChange(setRootSessionSplitAxis(props.layout, "column"))}
      ><Rows2 aria-hidden="true" /></IconButton>
    </div>}
    {content}
  </div>;
}

function SessionSplitTree(props: SessionSplitViewProps & {
  readonly node: SessionSplitNode;
  readonly sessionNames: ReadonlyMap<string, string>;
}): JSX.Element {
  if (props.node.kind === "pane") {
    return <SessionSplitLeaf
      sessionId={splitPaneId(props.node)}
      name={props.sessionNames.get(splitPaneId(props.node)) ?? props.t("session.unnamed")}
      active={splitPaneId(props.node) === props.focusedSessionId}
      only={false}
      t={props.t}
      onFocus={props.onFocus}
      onPreviewFocus={props.onPreviewFocus}
      onClose={props.onClose}
      onDropSession={props.onDropSession} onDropPartner={props.onDropPartner}
    >{props.renderPane(splitPaneId(props.node))}</SessionSplitLeaf>;
  }
  return <SessionSplitBranchView
    branch={props.node}
    layout={props.layout}
    t={props.t}
    onLayoutChange={props.onLayoutChange}
  >
    <SessionSplitTree {...props} node={props.node.first} />
    <SessionSplitTree {...props} node={props.node.second} />
  </SessionSplitBranchView>;
}

function SessionSplitBranchView({ branch, layout, t, onLayoutChange, children }: {
  readonly branch: SessionSplitBranch;
  readonly layout: SessionSplitLayout;
  readonly t: Translator;
  readonly onLayoutChange: (layout: SessionSplitLayout) => void;
  readonly children: readonly [ReactNode, ReactNode];
}): JSX.Element {
  const branchRef = useRef<HTMLDivElement>(null);
  const [pointerId, setPointerId] = useState<number>();
  const applyPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (pointerId !== event.pointerId) return;
    const bounds = branchRef.current?.getBoundingClientRect();
    if (bounds === undefined) return;
    const size = branch.axis === "row" ? bounds.width : bounds.height;
    if (size <= 0) return;
    const offset = branch.axis === "row" ? event.clientX - bounds.left : event.clientY - bounds.top;
    onLayoutChange(resizeSessionSplit(layout, branch.key, ratioWithPixelMinimum(
      offset / size,
      size,
      branch.axis,
      sessionSplitMinimumAlongAxis(branch.first, branch.axis),
      sessionSplitMinimumAlongAxis(branch.second, branch.axis)
    )));
  };
  const finish = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setPointerId(undefined);
  };
  const resizeByKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const direction = branch.axis === "row"
      ? event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
      : event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const next = event.key === "Home" ? 0.5 : direction === 0 ? undefined : branch.ratio + direction * (event.shiftKey ? 0.1 : 0.025);
    if (next === undefined) return;
    event.preventDefault();
    const size = branch.axis === "row" ? branchRef.current?.clientWidth ?? 0 : branchRef.current?.clientHeight ?? 0;
    onLayoutChange(resizeSessionSplit(layout, branch.key, ratioWithPixelMinimum(
      next,
      size,
      branch.axis,
      sessionSplitMinimumAlongAxis(branch.first, branch.axis),
      sessionSplitMinimumAlongAxis(branch.second, branch.axis)
    )));
  };
  return <div
    ref={branchRef}
    className={cx("session-split-branch", `is-${branch.axis}`, pointerId !== undefined && "is-resizing")}
    style={{ "--session-split-ratio": branch.ratio } as CSSProperties}
  >
    <div className="session-split-branch__first">{children[0]}</div>
    <div
      className="session-split-gutter"
      role="separator"
      aria-orientation={branch.axis === "row" ? "vertical" : "horizontal"}
      aria-label={t("split.resize")}
      aria-valuemin={10}
      aria-valuemax={90}
      aria-valuenow={Math.round(branch.ratio * 100)}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setPointerId(event.pointerId);
      }}
      onPointerMove={applyPointer}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={() => setPointerId(undefined)}
      onDoubleClick={() => onLayoutChange(resizeSessionSplit(layout, branch.key, 0.5))}
      onKeyDown={resizeByKey}
    ><GripVertical aria-hidden="true" /></div>
    <div className="session-split-branch__second">{children[1]}</div>
  </div>;
}

function SessionSplitLeaf({ sessionId, name, active, only, t, onFocus, onPreviewFocus, onClose, onDropSession, onDropPartner, children }: {
  readonly sessionId: string;
  readonly name: string;
  readonly active: boolean;
  readonly only: boolean;
  readonly t: Translator;
  readonly onFocus: (sessionId: string) => void;
  readonly onPreviewFocus?: (sessionId: string) => void;
  readonly onClose: (sessionId: string) => void;
  readonly onDropSession: (sessionId: string, anchorSessionId: string, side: SessionSplitSide) => void;
  readonly onDropPartner?: (partner: PartnerDrop, anchorSessionId: string, side: SessionSplitSide) => void;
  readonly children: ReactNode;
}): JSX.Element {
  const paneRef = useRef<HTMLElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const acceptsDrop = (event: ReactDragEvent<HTMLElement>) => hasDragMimeType(event.dataTransfer, SESSION_SPLIT_DRAG_TYPE)
    || !!onDropPartner && acceptsPartnerDrop(event.currentTarget.ownerDocument, event.dataTransfer);
  const yieldsToComposer = (event: ReactDragEvent<HTMLElement>): boolean => {
    const pane = paneRef.current;
    return pane !== null
      && hasDragMimeType(event.dataTransfer, SESSION_LINK_DRAG_MIME)
      && pointerInsidePaneComposer(pane, event.clientX, event.clientY);
  };
  const drop = (event: ReactDragEvent<HTMLElement>, side: SessionSplitSide): void => {
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);
    if (onDropPartner && acceptsPartnerDrop(event.currentTarget.ownerDocument, event.dataTransfer)) {
      const partner = takePartnerDrop(event.currentTarget.ownerDocument, event.dataTransfer);
      if (partner) onDropPartner(partner, sessionId, side);
      return;
    }
    const droppedSessionId = event.dataTransfer.getData(SESSION_SPLIT_DRAG_TYPE).trim();
    if (droppedSessionId !== "") onDropSession(droppedSessionId, sessionId, side);
  };
  return <section
    ref={paneRef}
    className={cx("session-split-pane", active && "is-focused", dragActive && "is-drag-target")}
    data-session-split-pane={sessionId}
    onPointerDown={() => onPreviewFocus?.(sessionId)}
    onDragEnter={(event) => {
      if (!acceptsDrop(event)) return;
      if (yieldsToComposer(event)) {
        if (dragActive) setDragActive(false);
        return;
      }
      event.preventDefault();
      setDragActive(true);
    }}
    onDragOver={(event) => {
      if (!acceptsDrop(event)) return;
      if (yieldsToComposer(event)) {
        if (dragActive) setDragActive(false);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!dragActive) setDragActive(true);
    }}
    onDragLeave={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false);
    }}
    onDrop={(event) => {
      if (yieldsToComposer(event)) {
        if (dragActive) setDragActive(false);
        return;
      }
      if (!acceptsDrop(event)) {
        if (dragActive) setDragActive(false);
        return;
      }
      drop(event, "right");
    }}
  >
    {!only && <header className="session-split-pane__header">
      <button type="button" className="session-split-pane__focus" onClick={() => onFocus(sessionId)} title={t("split.focusTask")}>
        <Focus aria-hidden="true" /><span>{name}</span>
      </button>
      <IconButton label={t("split.closePane", { name })} onClick={() => onClose(sessionId)}><X aria-hidden="true" /></IconButton>
    </header>}
    <div className="session-split-pane__body">{children}</div>
    {dragActive && <div className="session-split-drop-zones" aria-hidden="true">
      {(["left", "right", "top", "bottom"] as const).map((side) => <div
        key={side}
        className={`session-split-drop-zone is-${side}`}
        onDragOver={(event) => {
          if (yieldsToComposer(event)) {
            setDragActive(false);
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(event) => {
          if (yieldsToComposer(event)) {
            setDragActive(false);
            return;
          }
          drop(event, side);
        }}
      ><PanelBottomClose /></div>)}
    </div>}
  </section>;
}

function hasDragMimeType(dataTransfer: DataTransfer, type: string): boolean {
  try {
    return Array.from(dataTransfer.types ?? []).includes(type);
  } catch {
    return false;
  }
}

function pointerInsidePaneComposer(pane: HTMLElement, clientX: number, clientY: number): boolean {
  for (const composer of pane.querySelectorAll<HTMLElement>(".composer, .new-session-composer")) {
    const rect = composer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
      return true;
    }
  }
  return false;
}

export function ratioWithPixelMinimum(
  ratio: number,
  size: number,
  axis: "row" | "column",
  firstMinimumPixels = axis === "row" ? SESSION_SPLIT_MINIMUM_WIDTH : SESSION_SPLIT_MINIMUM_HEIGHT,
  secondMinimumPixels = axis === "row" ? SESSION_SPLIT_MINIMUM_WIDTH : SESSION_SPLIT_MINIMUM_HEIGHT
): number {
  if (!Number.isFinite(ratio)) return 0.5;
  if (size <= 0) return Math.max(0.1, Math.min(0.9, ratio));
  const usableSize = Math.max(1, size - SESSION_SPLIT_GUTTER_SIZE);
  const lower = Math.max(0.1, firstMinimumPixels / usableSize);
  const upper = Math.min(0.9, 1 - secondMinimumPixels / usableSize);
  if (lower > upper) {
    const totalMinimum = firstMinimumPixels + secondMinimumPixels;
    return totalMinimum <= 0 ? 0.5 : Math.max(0.1, Math.min(0.9, firstMinimumPixels / totalMinimum));
  }
  return Math.max(lower, Math.min(upper, ratio));
}

export function sessionSplitMinimumSize(node: SessionSplitNode | undefined): { readonly width: number; readonly height: number } {
  if (node === undefined || node.kind === "pane") {
    return { width: SESSION_SPLIT_MINIMUM_WIDTH, height: SESSION_SPLIT_MINIMUM_HEIGHT };
  }
  const first = sessionSplitMinimumSize(node.first);
  const second = sessionSplitMinimumSize(node.second);
  return node.axis === "row"
    ? {
        width: first.width + SESSION_SPLIT_GUTTER_SIZE + second.width,
        height: Math.max(first.height, second.height)
      }
    : {
        width: Math.max(first.width, second.width),
        height: first.height + SESSION_SPLIT_GUTTER_SIZE + second.height
      };
}

function sessionSplitMinimumAlongAxis(node: SessionSplitNode, axis: "row" | "column"): number {
  const minimum = sessionSplitMinimumSize(node);
  return axis === "row" ? minimum.width : minimum.height;
}
