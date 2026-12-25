import { useEffect, useId, useRef, useState } from "react";
import type { JSX, KeyboardEvent } from "react";
import {
  Archive,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  FileOutput,
  FolderKanban,
  GitBranch,
  MessageSquare,
  PanelRight,
  Pencil,
  Pin,
  Settings,
  Sparkles,
  Tags,
  Rows2,
  Trash2,
  Undo2
} from "lucide-react";
import type { SessionView, TargetView, TaskTagView } from "../model.js";
import type { SessionProjectNavigationPlacement } from "../session-project-navigation.js";
import type { Translator } from "./types.js";
import { TipSummary } from "./ui.js";
import { CodeHostTaskPullRequest, type CodeHostLoginOwner } from "./CodeHostPullRequestLogin.js";
import { TaskTagDot, taskTagDisplayName } from "./TaskTags.js";
import { peerWorktreeArchiveBlocker } from "../worktree-removal-preflight.js";
import { ExtensionHostUiSlot } from "./ExtensionHostUi.js";

export interface SessionHeaderActionsMenuProps {
  readonly guestOnly?: boolean;
  readonly onSharing?: () => void;
  readonly memorySearch?: { label: string; open(): void };
  readonly onLeaveSharing?: () => void;
  readonly session: SessionView;
  readonly projectTargets: readonly TargetView[];
  readonly movingProject?: boolean;
  readonly t: Translator;
  readonly onRename: () => void;
  readonly taskTags?: readonly TaskTagView[];
  readonly onToggleTaskTag?: (tagId: string, attached: boolean) => void;
  readonly onManageTaskTags?: () => void;
  readonly onPin: () => void;
  readonly onArchive: () => void;
  readonly onPrefetchRemoval?: () => void;
  readonly onDelete: () => void;
  readonly onMoveSessionProject?: (placement: SessionProjectNavigationPlacement) => void;
  readonly onCopyToAnotherNode?: () => void;
  readonly onOpenProjectSettings?: (projectId: string) => void;
  readonly onCopyTaskLink?: () => void;
  readonly onCopyConversationMarkdown?: () => void;
  readonly onExportPortableSession?: () => void;
  readonly onExportHtml?: (ownerDocument: Document) => void;
  readonly exportHtmlPending?: boolean;
  readonly onClone?: () => void;
  readonly onStartSideChat?: () => void;
  readonly sideChats?: readonly SessionView[];
  readonly onSelectSideChat?: (sessionId: string) => void;
  readonly onLearnFromSession?: () => void;
  readonly reportFeedback?: { readonly label: string; readonly open: () => void };
  readonly onSplitSession?: (side: "right" | "bottom") => void;
  readonly onOpenSessionWindow?: () => void;
  readonly onOpenCodeHostPullRequest?: (url: string) => void;
  readonly codeHostLoginOwner?: CodeHostLoginOwner;
}

export function SessionHeaderActionsMenu({
  guestOnly = false,
  onSharing,
  memorySearch,
  onLeaveSharing,
  session,
  projectTargets,
  movingProject = false,
  t,
  onRename,
  taskTags = [],
  onToggleTaskTag = () => undefined,
  onManageTaskTags = () => undefined,
  onPin,
  onArchive,
  onPrefetchRemoval,
  onDelete,
  onMoveSessionProject,
  onCopyToAnotherNode,
  onOpenProjectSettings,
  onCopyTaskLink,
  onCopyConversationMarkdown,
  onExportPortableSession,
  onExportHtml,
  exportHtmlPending,
  onClone,
  onStartSideChat,
  sideChats,
  onSelectSideChat,
  onLearnFromSession,
  reportFeedback,
  onSplitSession,
  onOpenSessionWindow,
  onOpenCodeHostPullRequest,
  codeHostLoginOwner
}: SessionHeaderActionsMenuProps): JSX.Element {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const canMoveProject = !session.archived && session.remoteWorkspace === undefined && onMoveSessionProject !== undefined;
  const canCopyToAnotherNode = !session.archived && onCopyToAnotherNode !== undefined;
  const canMove = canMoveProject || canCopyToAnotherNode;

  const close = (): void => {
    detailsRef.current?.removeAttribute("open");
    setMenuOpen(false);
    setProjectMenuOpen(false);
  };
  const run = (action: () => void): void => {
    close();
    action();
  };
  const move = (placement: SessionProjectNavigationPlacement): void => {
    close();
    onMoveSessionProject?.(placement);
  };

  useEffect(() => {
    if (!menuOpen) return;
    const details = detailsRef.current;
    const ownerDocument = details?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (details === null || details === undefined || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const closeOutside = (event: globalThis.PointerEvent): void => {
      const node = event.target;
      if (node instanceof Node && details.contains(node)) return;
      close();
    };
    const closeForViewportChange = (event: Event): void => {
      const target = event.target;
      if (event.type === "scroll" && target instanceof Node && details.contains(target)) return;
      close();
    };
    ownerDocument.addEventListener("pointerdown", closeOutside, true);
    ownerDocument.addEventListener("scroll", closeForViewportChange, true);
    ownerWindow.addEventListener("resize", closeForViewportChange);
    return () => {
      ownerDocument.removeEventListener("pointerdown", closeOutside, true);
      ownerDocument.removeEventListener("scroll", closeForViewportChange, true);
      ownerWindow.removeEventListener("resize", closeForViewportChange);
    };
  }, [menuOpen]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (projectMenuOpen) {
        setProjectMenuOpen(false);
      } else {
        close();
        detailsRef.current?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      close();
      detailsRef.current?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
      return;
    }
    if (projectMenuOpen && event.key === "ArrowLeft") {
      event.preventDefault();
      setProjectMenuOpen(false);
      return;
    }
    if (!projectMenuOpen && event.key === "ArrowRight" && (event.currentTarget.ownerDocument.activeElement as HTMLElement | null)?.classList.contains("session-menu__submenu-trigger")) {
      event.preventDefault();
      setProjectMenuOpen(true);
      return;
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled]), [role='menuitemcheckbox']:not([disabled])")];
    const activeIndex = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
    const nextIndex = event.key === "ArrowDown"
      ? (activeIndex + 1 + items.length) % items.length
      : event.key === "ArrowUp"
        ? (activeIndex - 1 + items.length) % items.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : undefined;
    if (nextIndex === undefined || items.length === 0) return;
    event.preventDefault();
    items[nextIndex]?.focus({ preventScroll: true });
  };

  return <><CodeHostTaskPullRequest pullRequests={session.codeHostPullRequests} t={t} onOpen={onOpenCodeHostPullRequest} owner={codeHostLoginOwner} /><details
    ref={detailsRef}
    className="header-menu session-header-menu"
    onToggle={(event) => {
      setMenuOpen(event.currentTarget.open);
      if (event.currentTarget.open) onPrefetchRemoval?.();
      if (!event.currentTarget.open) setProjectMenuOpen(false);
    }}
  >
    <TipSummary
      label={t("a11y.sessionActions", { name: session.name })}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      aria-controls={menuOpen ? menuId : undefined}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const details = event.currentTarget.parentElement as HTMLDetailsElement | null;
        if (details !== null) details.open = true;
        event.currentTarget.ownerDocument.defaultView?.requestAnimationFrame(() => {
          const items = detailsRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled]), [role='menuitemcheckbox']:not([disabled])");
          const item = event.key === "ArrowUp" ? items?.item((items?.length ?? 1) - 1) : items?.item(0);
          item?.focus({ preventScroll: true });
        });
      }}
    ><Ellipsis aria-hidden="true" /></TipSummary>
    <div
      id={menuId}
      className="menu-popover menu-popover--right session-header-menu__popover"
      role="menu"
      aria-label={projectMenuOpen ? t("session.moveToProject") : t("a11y.sessionActions", { name: session.name })}
      onKeyDown={onMenuKeyDown}
    >
      {guestOnly ? <button data-task-sharing-leave type="button" role="menuitem" className="danger-text" disabled={onLeaveSharing === undefined} onClick={() => { if (onLeaveSharing) run(onLeaveSharing); }}>{t("taskSharing.leave")}</button> : projectMenuOpen ? <>
        <button type="button" role="menuitem" className="session-header-menu__back" onClick={() => setProjectMenuOpen(false)}>
          <ChevronLeft aria-hidden="true" />
          <span>{t("session.moveToProject")}</span>
        </button>
        <div className="menu-separator" role="separator" />
        {canMoveProject && <>
          <div className="session-header-menu__projects">
            {projectTargets.map((target) => <button
              key={target.id}
              type="button"
              role="menuitem"
              disabled={session.projectId === target.id || movingProject}
              aria-current={session.projectId === target.id ? "true" : undefined}
              onClick={() => move({ kind: "project", projectId: target.id })}
            >
              <FolderKanban aria-hidden="true" />
              <span>{target.name}</span>
              {session.projectId === target.id && <Check aria-hidden="true" />}
            </button>)}
            {projectTargets.length === 0 && <small className="session-project-menu__empty">{t("session.noProjectsAvailable")}</small>}
          </div>
          <div className="menu-separator" role="separator" />
          <button
            type="button"
            role="menuitem"
            disabled={session.projectId === undefined || movingProject}
            aria-current={session.projectId === undefined ? "true" : undefined}
            onClick={() => move({ kind: "dialogue" })}
          >
            <MessageSquare aria-hidden="true" />
            <span>{t("session.moveToDialogue")}</span>
            {session.projectId === undefined && <Check aria-hidden="true" />}
          </button>
        </>}
        {canCopyToAnotherNode && <>
          {canMoveProject && <div className="menu-separator" role="separator" />}
          <button type="button" role="menuitem" onClick={() => run(onCopyToAnotherNode)}>
            <Copy aria-hidden="true" />
            <span>{t("session.moveToAnotherNode")}</span>
          </button>
        </>}
      </> : <>
        <ExtensionHostUiSlot position="session.menu" t={t} onInvoke={() => {
          close();
          detailsRef.current?.querySelector("summary")?.focus({ preventScroll: true });
        }} />
        {onSharing !== undefined && <button data-task-sharing-manage type="button" role="menuitem" onClick={() => run(onSharing)}><ExternalLink aria-hidden="true" />{t("taskSharing.manage")}</button>}
        {memorySearch && <button type="button" role="menuitem" onClick={() => run(memorySearch.open)}><BookOpen aria-hidden />{memorySearch.label}</button>}
        {!session.archived && <button type="button" role="menuitem" onClick={() => run(onPin)}>
          <Pin aria-hidden="true" />
          {session.pinned ? t("session.unpin") : t("session.pin")}
        </button>}
        <button type="button" role="menuitem" onClick={() => run(onRename)}>
          <Pencil aria-hidden="true" />
          {t("session.rename")}
        </button>
        {taskTags.length > 0 && <>
          <div className="menu-separator" role="separator" />
          <div className="task-tag-menu-swatches" role="group" aria-label={t("taskTags.title")}>{taskTags.slice(0, 7).map((tag) => {
            const attached = session.taskTags?.some((candidate) => candidate.id === tag.id) === true;
            return <button key={tag.id} type="button" role="menuitemcheckbox" aria-checked={attached} aria-label={taskTagDisplayName(tag, t)} title={taskTagDisplayName(tag, t)} className="task-tag-menu-swatch" onClick={() => run(() => onToggleTaskTag(tag.id, !attached))}>
              <TaskTagDot tag={tag} t={t} />{attached && <Check aria-hidden="true" />}
            </button>;
          })}</div>
        </>}
        <button type="button" role="menuitem" onClick={() => run(onManageTaskTags)}><Tags aria-hidden="true" /><span>{t("taskTags.manage")}</span></button>
        {canMove && <button
          type="button"
          role="menuitem"
          className="session-menu__submenu-trigger"
          disabled={movingProject}
          aria-haspopup="menu"
          aria-expanded="false"
          onClick={() => setProjectMenuOpen(true)}
        >
          <FolderKanban aria-hidden="true" />
          <span>{movingProject ? t("session.movingProject") : t("session.moveToProject")}</span>
          <ChevronRight aria-hidden="true" />
        </button>}
        <div className="menu-separator" role="separator" />
        {onCopyTaskLink !== undefined && <button type="button" role="menuitem" onClick={() => run(onCopyTaskLink)}>
          <Copy aria-hidden="true" />
          {t("session.copyTaskLink")}
        </button>}
        {onCopyConversationMarkdown !== undefined && <button type="button" role="menuitem" onClick={() => run(onCopyConversationMarkdown)}>
          <Copy aria-hidden="true" />
          {t("session.copyConversationMarkdown")}
        </button>}
        {onExportPortableSession !== undefined && <button type="button" role="menuitem" onClick={() => run(onExportPortableSession)}>
          <FileOutput aria-hidden="true" />
          {t("session.exportPortable")}
        </button>}
        {onExportHtml !== undefined && <button type="button" role="menuitem" disabled={exportHtmlPending} aria-busy={exportHtmlPending} onClick={(event) => { const ownerDocument = event.currentTarget.ownerDocument; run(() => onExportHtml(ownerDocument)); }}>
          <Download aria-hidden="true" />
          {t("session.export")}
        </button>}
        {onClone !== undefined && <button type="button" role="menuitem" onClick={() => run(onClone)}>
          <GitBranch aria-hidden="true" />
          {t("session.clone")}
        </button>}
        {onStartSideChat !== undefined && <button type="button" role="menuitem" onClick={() => run(onStartSideChat)}>
          <MessageSquare aria-hidden="true" />{t("session.sideChat")}
        </button>}
        {sideChats?.map((child) => <button key={child.id} type="button" role="menuitem" onClick={() => run(() => onSelectSideChat?.(child.id))}>
          <MessageSquare aria-hidden="true" />{child.name}
        </button>)}
        {onLearnFromSession !== undefined && <button type="button" role="menuitem" onClick={() => run(onLearnFromSession)}>
          <Sparkles aria-hidden="true" />
          {t("skills.learning.fromSession")}
        </button>}
        {reportFeedback && <button type="button" role="menuitem" onClick={() => run(reportFeedback.open)}>
          <MessageSquare aria-hidden="true" />{reportFeedback.label}
        </button>}
        {!session.archived && onSplitSession !== undefined && <>
          <button type="button" role="menuitem" onClick={() => run(() => onSplitSession("right"))}>
            <PanelRight aria-hidden="true" />
            {t("session.splitRight")}
          </button>
          <button type="button" role="menuitem" onClick={() => run(() => onSplitSession("bottom"))}>
            <Rows2 aria-hidden="true" />
            {t("session.splitDown")}
          </button>
        </>}
        {!session.archived && onOpenSessionWindow !== undefined && <button type="button" role="menuitem" onClick={() => run(onOpenSessionWindow)}>
          <ExternalLink aria-hidden="true" />
          {t("session.openNewWindow")}
        </button>}
        <div className="menu-separator" role="separator" />
        {!session.archived && session.projectId !== undefined && session.remoteWorkspace === undefined && onOpenProjectSettings !== undefined && <>
          <button type="button" role="menuitem" onClick={() => run(() => onOpenProjectSettings(session.projectId!))}>
            <Settings aria-hidden="true" />
            {t("session.projectSettings")}
          </button>
          <div className="menu-separator" role="separator" />
        </>}
        {(() => {
          const archiveBlocker = peerWorktreeArchiveBlocker(session, !session.archived);
          return <button
            type="button"
            role="menuitem"
            disabled={archiveBlocker !== undefined}
            title={archiveBlocker === undefined ? undefined : t(archiveBlocker)}
            onClick={() => run(onArchive)}
          >
            {session.archived ? <Undo2 aria-hidden="true" /> : <Archive aria-hidden="true" />}
            {session.archived ? t("session.unarchive") : t("session.archive")}
          </button>;
        })()}
        <button type="button" role="menuitem" className="danger-text" onClick={() => run(onDelete)}>
          <Trash2 aria-hidden="true" />
          {t("session.delete")}
        </button>
      </>}
    </div>
  </details></>;
}
