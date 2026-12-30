import { ArtifactDownloadButton } from "./ArtifactDownloadButton.js";
import { pluginCreatorDraft } from "../builtin-skill-intent.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { registerWorkspaceHtmlPreviewSurface } from "../workspace-html-auto-reload.js";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, JSX, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, WheelEvent as ReactWheelEvent } from "react";
import {
  AlertTriangle,
  Boxes,
  Braces,
  CheckCircle2,
  ChevronLeft,
  Download,
  ExternalLink,
  FolderPlus,
  Globe2,
  Image as ImageIcon,
  LayoutDashboard,
  Menu,
  MessageSquarePlus,
  PackageCheck,
  Play,
  RefreshCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wrench,
  X
} from "lucide-react";
import type { AppController, ToolsTab } from "../controller.js";
import { useLiveBrowserTakeover, withLiveBrowserTakeover } from "../browser-takeover-expiry.js";
import { browserPageKey } from "../browser-page-key.js";
import type { AppSnapshot, BrowserActivityView, BrowserCommentDraftItem, BrowserCommentInspectionInputView, BrowserCommentPlacementView, BrowserCommentStyleChangeView, BrowserCommentTargetView, BrowserPageView, BrowserSettingsView, BrowserTakeoverActionView, BrowserTakeoverKeyModifierView, BrowserTakeoverKeyView, BrowserTransferView, BrowserView, ExtensionCatalogEntryView, McpServerView, NewSessionLocalDraft, PendingExtensionSuggestionView, ResourceView, SessionView, TimelineItemView } from "../model.js";
import { nextBrowserCommentMarker, sanitizeBrowserCommentPageUrl } from "../browser-comment-draft.js";
import {
  appendBrowserCommentDraftTarget,
  newSessionBrowserCommentDraftTarget,
  readBrowserCommentDraftTarget,
  sessionBrowserCommentDraftTarget,
  type BrowserCommentDraftTarget
} from "../browser-comment-draft-target.js";
import { resourceKindsForBackend } from "../resource-capabilities.js";
import { resourceSourceKindLabel, resourceStateLabel } from "../resource-presentation.js";
import { randomUuid } from "../web-crypto.js";
import { pendingExtensionSuggestionContext } from "../new-session-suggestion-context.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { BrowserChrome, type BrowserChromeHandle } from "./BrowserChrome.js";
import { BrowserCommentPopover, emptyBrowserCommentEditorDraft, hasBrowserCommentDesignDraft, hasBrowserCommentEditorDraft, type BrowserCommentDesignPreview, type BrowserCommentEditorDraft } from "./BrowserCommentPopover.js";
import { BrowserLostPageCard, BrowserPageRail, type BrowserPageSelection } from "./BrowserPageRail.js";
import {
  ExtensionPackageBatchDialog,
  ExtensionPackageDialog,
  ExtensionPackageExportDialog,
  ExtensionPackageRemovalDialog,
  type ExtensionPackageIntent
} from "./ExtensionPackageDialogs.js";
import { ExtensionSourceDialog } from "./ExtensionSourceDialog.js";
import { resolveComposerAttachmentPolicy } from "./composer-behavior.js";
import type { RunAction, Translator } from "./types.js";
import { Button, CheckboxControl, EmptyState, IconButton, Modal, Pill, StatusDot, cx, formatRelativeTime, SelectControl } from "./ui.js";
import { moveTablistSelection } from "./tablist-navigation.js";
import { ExtensionMainViewPage, extensionMainViewReady } from "./ExtensionMainViewPage.js";
import { ExtensionControlReview } from "./ExtensionControlReview.js";
import { ExtensionHostSettings } from "./ExtensionHostSettings.js";
import { ExtensionLibrarySection } from "./ExtensionLibrarySection.js";
import { ExtensionNetworkSection } from "./ExtensionNetworkSection.js";
import { ExtensionOAuthSection } from "./ExtensionOAuthSection.js";
import { ExtensionTasksSection } from "./ExtensionTasksSection.js";
import { inspectorLayoutOwner, openInspectorExtension } from "./inspector-layout.js";
import { SkillTools } from "./SkillTools.js";
import { useExtensionSuggestionContinuation, type ExtensionSuggestionContinuationState } from "./use-extension-suggestion-continuation.js";
import { CatalogNodePicker, CatalogNodeUnavailable, useCatalogNodeSelection, type CatalogNodeSelection } from "./CatalogNodePicker.js";
import { ExtensionProjectScopePicker, useExtensionProjectScope } from "./ExtensionProjectScope.js";

interface ToolsPageProps {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly catalogProfileId?: string;
  readonly runtimeSessionId?: string;
  readonly selectedExtensionId?: string;
  readonly recommendationNonce?: string;
  readonly selectedTab?: ToolsTab;
  readonly locale: string;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onSelectExtension?: (extensionId: string | undefined) => void;
  readonly onSelectTab?: (tab: ToolsTab) => void;
  readonly onOpenNavigation: () => void;
}
export function ToolsPage(props: ToolsPageProps): JSX.Element {
  const catalogScope = useCatalogNodeSelection(props.controller, props.catalogProfileId);
  return <ToolsPageContent key={catalogScope.owner} {...props} catalogScope={catalogScope} />;
}
function ToolsPageContent({ controller, snapshot, runtimeSessionId, selectedExtensionId, recommendationNonce, selectedTab, locale, t, runAction, onSelectExtension, onSelectTab, onOpenNavigation, catalogScope }: ToolsPageProps & { readonly catalogScope: CatalogNodeSelection }): JSX.Element {
  const [tab, setTab] = useState<ToolsTab>(selectedExtensionId === undefined ? selectedTab ?? "browser" : "extensions");
  const [selectedExtension, setSelectedExtension] = useState(selectedExtensionId);
  const [removeResource, setRemoveResource] = useState<ResourceView>();
  const [newSessionDraft, setNewSessionDraft] = useState<NewSessionLocalDraft>();
  useEffect(() => {
    setTab(selectedExtensionId === undefined ? selectedTab ?? "browser" : "extensions");
    setSelectedExtension(selectedExtensionId);
  }, [selectedExtensionId, selectedTab]);
  const selectExtension = (extensionId: string | undefined): void => {
    setSelectedExtension(extensionId);
    onSelectExtension?.(extensionId);
  };
  const selectTab = (next: ToolsTab): void => {
    if (next === tab) return;
    setTab(next);
    if (next !== "extensions") setSelectedExtension(undefined);
    onSelectTab?.(next);
  };
  const activity = useMemo(() => [...snapshot.timelineBySession.values()].flat().filter((item) => item.tool !== undefined).sort((a, b) => b.createdAt - a.createdAt), [snapshot.timelineBySession]);
  const mcpBackends = snapshot.backends.filter((backend) => backend.capabilities.get("tool.mcp")?.supported === true);
  const browserSessions = useMemo(() => [...snapshot.sessions]
    .filter((session) => !session.archived && session.state !== "closed")
    .sort((left, right) => right.updatedAt - left.updatedAt), [snapshot.sessions]);
  const browserCommentSessions = useMemo(() => [...snapshot.sessions]
    .filter((session) => {
      if (session.archived || session.state === "closed") return false;
      const backend = snapshot.backends.find((candidate) => candidate.id === session.backendId);
      const bridgeRouted = snapshot.settings.visionBridge.enabled && session.model !== undefined
        && snapshot.settings.visionBridge.targetModels.some((target) => target.backendId === session.backendId && target.providerId === session.model?.providerId && target.modelId === session.model.modelId);
      return resolveComposerAttachmentPolicy(backend, session.model?.supportsImages === true || bridgeRouted).images;
    })
    .sort((left, right) => right.updatedAt - left.updatedAt), [snapshot.backends, snapshot.sessions, snapshot.settings.visionBridge]);
  useEffect(() => {
    if (tab !== "browser" || snapshot.browsers.length === 0) {
      setNewSessionDraft(undefined);
      return;
    }
    let current = true;
    void controller.readNewSessionDraft().then((draft) => {
      if (current) setNewSessionDraft(draft);
    }).catch(() => {
      if (current) setNewSessionDraft(undefined);
    });
    return () => { current = false; };
  }, [controller.readNewSessionDraft, controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, snapshot.browsers.length, tab]);
  const browserCommentTargets = useMemo(() => {
    const newTask = newSessionBrowserCommentDraftTarget(newSessionDraft, snapshot, t("browser.commentNewTaskDraft"));
    return [
      ...browserCommentSessions.map((session) => sessionBrowserCommentDraftTarget(session, session.name || t("session.unnamed"))),
      ...(newTask === undefined ? [] : [newTask])
    ];
  }, [browserCommentSessions, newSessionDraft, snapshot, t]);
  return (
    <main className="route-page">
      <header className="route-header">
        {!controller.state.preferences.navigationOpen && <IconButton className="mobile-panel-toggle" label={t("a11y.openNavigation")} onClick={onOpenNavigation}><Menu aria-hidden="true" /></IconButton>}
        <div><p className="eyebrow">{t("tools.eyebrow")}</p><h1>{t("tools.title")}</h1><p>{t("tools.subtitle")}</p></div>
        {tab === "extensions" || tab === "skills" ? <CatalogNodePicker scope={catalogScope} tab={tab} t={t} />
          : <Pill tone={snapshot.browsers.some((browser) => browser.state === "ready") ? "success" : "neutral"}>{t("tools.providerCount", { count: snapshot.browsers.length })}</Pill>}
      </header>
      <div className="route-tabs" role="tablist" aria-label={t("tools.title")} aria-orientation="horizontal">
        <TabButton id="browser" current={tab} onClick={selectTab}><Globe2 />{t("tools.browser")}</TabButton>
        <TabButton id="extensions" current={tab} onClick={selectTab}><Boxes />{t("extensions.title")}<span>{catalogScope.ready ? snapshot.extensions.length : "—"}</span></TabButton>
        <TabButton id="skills" current={tab} onClick={selectTab}><Sparkles />{t("skills.title")}<span>{catalogScope.ready ? snapshot.resources.filter((resource) => resource.kind === "skill" && resource.state !== "removed").length : "—"}</span></TabButton>
        <TabButton id="resources" current={tab} onClick={selectTab}><Braces />{t("tools.resources")}<span>{snapshot.resources.length}</span></TabButton>
        <TabButton id="mcp" current={tab} onClick={selectTab}><Boxes />{t("tools.mcp")}</TabButton>
        <TabButton id="activity" current={tab} onClick={selectTab}><Wrench />{t("tools.activity")}<span>{activity.length}</span></TabButton>
      </div>
      <div id="tools-tabpanel" className="route-page__content" role="tabpanel" aria-labelledby={`tools-tab-${tab}`}>
        {tab === "browser" && <BrowserTools controller={controller} browsers={snapshot.browsers} browserSettings={snapshot.settings.browsers} sessions={browserSessions} commentTargets={browserCommentTargets} locale={locale} t={t} runAction={runAction} />}
        {(tab === "extensions" || tab === "skills") && !catalogScope.ready && <CatalogNodeUnavailable scope={catalogScope} tab={tab} t={t} />}
        {tab === "extensions" && catalogScope.ready && <ExtensionTools controller={controller} snapshot={snapshot} runtimeSessionId={runtimeSessionId} selectedId={selectedExtension} recommendationNonce={recommendationNonce} locale={locale} t={t} runAction={runAction} onSelect={selectExtension} />}
        {tab === "skills" && catalogScope.ready && <SkillTools controller={controller} backends={snapshot.backends} targets={snapshot.targets} resources={snapshot.resources} locale={locale} t={t} />}
        {tab === "resources" && <ResourcesTools controller={controller} backends={snapshot.backends} targets={snapshot.targets} resources={snapshot.resources} t={t} runAction={runAction} onRemove={setRemoveResource} />}
        {tab === "mcp" && <McpTools controller={controller} backends={mcpBackends} servers={snapshot.settings.mcpServers} t={t} runAction={runAction} />}
        {tab === "activity" && <ActivityTools activity={activity} locale={locale} t={t} />}
      </div>
      <Modal danger open={removeResource !== undefined} title={t("tools.removeTitle", { name: removeResource?.name ?? t("tools.resources") })} description={t("tools.removeBody")} size="small" onClose={() => setRemoveResource(undefined)}>
        <div className="modal__actions"><Button onClick={() => setRemoveResource(undefined)}>{t("common.cancel")}</Button><Button tone="danger" onClick={() => { const resource = removeResource; setRemoveResource(undefined); if (resource !== undefined) runAction(`remove-resource:${resource.id}`, () => controller.removeResource(resource.id)); }}><Trash2 aria-hidden="true" />{t("common.remove")}</Button></div>
      </Modal>
    </main>
  );
}

function TabButton({ id, current, onClick, children }: { readonly id: ToolsTab; readonly current: ToolsTab; readonly onClick: (id: ToolsTab) => void; readonly children: ReactNode }): JSX.Element {
  return <button type="button" role="tab" id={`tools-tab-${id}`} aria-controls="tools-tabpanel" aria-selected={current === id} tabIndex={current === id ? 0 : -1} className={current === id ? "is-active" : ""} onClick={() => onClick(id)} onKeyDown={(event) => moveTablistSelection(event, "horizontal")}>{children}</button>;
}

function BrowserTools({ controller, browsers, browserSettings, sessions, commentTargets, locale, t, runAction }: { readonly controller: AppController; readonly browsers: readonly BrowserView[]; readonly browserSettings: readonly BrowserSettingsView[]; readonly sessions: readonly SessionView[]; readonly commentTargets: readonly BrowserCommentDraftTarget[]; readonly locale: string; readonly t: Translator; readonly runAction: RunAction }): JSX.Element {
  const [selected, setSelected] = useState<BrowserPageSelection>();
  const [captured, setCaptured] = useState<Readonly<Record<string, string>>>({});
  const storeCapture = (browserId: string, pageId: string, blobId: string): void => {
    setCaptured(current => ({ ...current, [browserPageKey(browserId, pageId)]: blobId }));
  };
  const capture = (browserId: string, pageId: string): void => {
    runAction(`browser-capture:${browserPageKey(browserId, pageId)}`, async () => {
      const blobId = await controller.captureBrowserScreenshot(browserId, pageId, false);
      storeCapture(browserId, pageId, blobId);
    });
  };
  if (browsers.length === 0) return <EmptyState icon={<Globe2 />} title={t("tools.noBrowser")} body={t("tools.browserHelp")} />;
  return <div className="browser-provider-grid">{browsers.map((browser) => <BrowserToolCard
    key={browser.id}
    source={browser}
    allowUploads={browserSettings.find((settings) => settings.browserProviderId === browser.id)?.allowUploads === true}
    selected={selected}
    captured={captured}
    sessions={sessions}
    commentTargets={commentTargets}
    locale={locale}
    controller={controller}
    t={t}
    runAction={runAction}
    onSelect={setSelected}
    onCapture={capture}
    onStoreCapture={storeCapture}
  />)}</div>;
}

function BrowserToolCard({ source, allowUploads, selected, captured, sessions, commentTargets, locale, controller, t, runAction, onSelect, onCapture, onStoreCapture }: {
  readonly source: BrowserView;
  readonly allowUploads: boolean;
  readonly selected?: BrowserPageSelection;
  readonly captured: Readonly<Record<string, string>>;
  readonly sessions: readonly SessionView[];
  readonly commentTargets: readonly BrowserCommentDraftTarget[];
  readonly locale: string;
  readonly controller: AppController;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onSelect: (selection: BrowserPageSelection | undefined) => void;
  readonly onCapture: (browserId: string, pageId: string) => void;
  readonly onStoreCapture: (browserId: string, pageId: string, blobId: string) => void;
}): JSX.Element {
  const browser = withLiveBrowserTakeover(source, useLiveBrowserTakeover(source.takeover));
  const profile = controller.state.activeProfile;
  const page = browser.pages.find((candidate) => candidate.id === selected?.pageId && browser.id === selected.browserId)
    ?? browser.pages.find((candidate) => candidate.id === browser.activePageId)
    ?? browser.pages[0];
  return <article className="browser-provider">
      <header><div><StatusDot state={browser.state} label={browser.state} /><span><h2>{browser.name}</h2><p>{t("browser.generation", { generation: browser.generation.toString() })}</p></span></div><div className="browser-provider__status"><Pill tone={browser.state === "ready" ? "success" : browser.state === "error" ? "danger" : "warning"}>{browser.state}</Pill>{browser.takeover !== undefined && <Pill tone={browser.takeover.state === "active" ? "accent" : "warning"}>{t("browser.takeoverState", { state: browser.takeover.state })}</Pill>}</div></header>
      <div className="browser-provider__layout">
        <BrowserPageRail browser={browser} selectedPageId={page?.id} sessions={sessions} controller={controller} t={t} runAction={runAction} onSelect={onSelect} />
        {page?.recoverable === true ? <BrowserLostPageCard page={page} t={t} /> : <BrowserCanvas browser={browser} page={page} allowUploads={allowUploads} screenshotBlobId={page === undefined ? undefined : captured[browserPageKey(browser.id, page.id)] ?? page.screenshotBlobId} targets={commentTargets} locale={locale} t={t} controller={controller} runAction={runAction} onCapture={onCapture} onStoreCapture={onStoreCapture} onUpload={(browserId, pageId, documentId, file) => {
          runAction(`browser-upload:${browserPageKey(browserId, pageId)}`, () => controller.uploadBrowserFile(browserId, pageId, documentId, file));
        }} onAction={async (browserId, pageId, action) => {
          const blobId = await controller.performBrowserTakeoverAction(browserId, pageId, action);
          onStoreCapture(browserId, pageId, blobId);
        }} />}
      </div>
      {page !== undefined && <BrowserLedger key={JSON.stringify([browser.id, browser.generation.toString(), page.id])}
        controller={controller} browser={browser} page={page} locale={locale} t={t} runAction={runAction} />}
      <BrowserDownloadHistory key={JSON.stringify([profile?.id, profile?.origin, profile?.serverId, profile?.endpointPublicKey, controller.state.connectionGeneration])}
        controller={controller} browser={browser} locale={locale} t={t} />
      <footer><Button onClick={() => runAction(`browser-restart:${browser.id}`, () => controller.restartBrowser(browser.id))}><RefreshCcw aria-hidden="true" />{t("browser.recover")}</Button>{browser.takeover?.state === "active" && browser.takeover.connectionId === controller.state.activeProfile?.id && <Button tone="primary" onClick={() => runAction(`browser-release:${browser.id}`, () => controller.endBrowserTakeover(browser.id))}>{t("browser.release")}</Button>}</footer>
    </article>;
}

interface PreparedBrowserComment {
  readonly draftTarget: BrowserCommentDraftTarget;
  readonly markerNumber: number;
  readonly target: BrowserCommentTargetView;
  readonly targetToken?: string;
}

type BrowserCommentSaveOutcome = "aborted" | "committed-continuing" | "committed-stopped";

type BrowserCommentSelectionInputView =
  | Omit<Extract<BrowserCommentInspectionInputView, { readonly intent: "existingText" }>, "markerNumber">
  | Omit<Extract<BrowserCommentInspectionInputView, { readonly intent: "element" }>, "markerNumber">
  | Omit<Extract<BrowserCommentInspectionInputView, { readonly intent: "region" }>, "markerNumber">;

export function BrowserCanvas({ browser, page, allowUploads, screenshotBlobId, targets, locale, t, controller, runAction, onCapture, onStoreCapture, onUpload, onAction }: { readonly browser: BrowserView; readonly page?: BrowserPageView; readonly allowUploads: boolean; readonly screenshotBlobId?: string; readonly targets: readonly BrowserCommentDraftTarget[]; readonly locale: string; readonly t: Translator; readonly controller: AppController; readonly runAction: RunAction; readonly onCapture: (browserId: string, pageId: string) => void; readonly onStoreCapture: (browserId: string, pageId: string, blobId: string) => void; readonly onUpload: (browserId: string, pageId: string, documentId: string, file: File) => void; readonly onAction: (browserId: string, pageId: string, action: BrowserTakeoverActionView) => Promise<void> }): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const connection = authenticatedConnectionKey(controller.state);
  const occurrence = { connection, browserId: browser.id, generation: browser.generation, controller, t };
  const occurrenceRef = useRef(occurrence);
  occurrenceRef.current = occurrence;
  useEffect(() => {
    if (page === undefined || rootRef.current === null) return;
    return registerWorkspaceHtmlPreviewSurface(browser.id, page.id, rootRef.current);
  }, [browser.id, page?.id]);
  const uploadInput = useRef<HTMLInputElement>(null);
  const uploadIntent = useRef<{ browserId: string; pageId: string; documentId: string; connectionId: string; serverId: string } | undefined>(undefined);
  const chromeRef = useRef<BrowserChromeHandle>(null);
  const navigationGenerationRef = useRef(0);
  const commentEpochRef = useRef(0);
  const commentPreviewChainRef = useRef<Promise<void>>(Promise.resolve());
  const copyResetRef = useRef<number | undefined>(undefined);
  const [navigationPending, setNavigationPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [commentMode, setCommentMode] = useState(false);
  const [commentPreparing, setCommentPreparing] = useState(false);
  const [commentSaving, setCommentSaving] = useState(false);
  const [commentError, setCommentError] = useState<string>();
  const [commentEditor, setCommentEditor] = useState<BrowserCommentEditorDraft>(emptyBrowserCommentEditorDraft);
  const commentEditorRef = useRef(commentEditor);
  commentEditorRef.current = commentEditor;
  const [preparedComment, setPreparedComment] = useState<PreparedBrowserComment>();
  const [commentPlacements, setCommentPlacements] = useState<readonly BrowserCommentPlacementView[]>([]);
  const commentPlacementsRef = useRef(commentPlacements);
  commentPlacementsRef.current = commentPlacements;
  const preparedCommentRef = useRef(preparedComment);
  preparedCommentRef.current = preparedComment;
  const [targetKey, setTargetKey] = useState<string | undefined>(targets[0]?.key);
  const draftTarget = targets.find((target) => target.key === targetKey);
  useEffect(() => {
    if (targetKey !== undefined && targets.some((target) => target.key === targetKey)) return;
    const pending = preparedCommentRef.current;
    if (pending?.targetToken !== undefined && page !== undefined) {
      void occurrenceRef.current.controller.updateBrowserCommentDesign(browser.id, page.id, {
        action: "reset",
        targetToken: pending.targetToken
      }).catch(() => undefined);
    }
    setTargetKey(targets[0]?.key);
    setPreparedComment(undefined);
    if (targets.length === 0) {
      commentEpochRef.current += 1;
      setCommentMode(false);
      setCommentEditor(emptyBrowserCommentEditorDraft());
    }
  }, [browser.id, page?.id, targetKey, targets]);
  useEffect(() => () => {
    if (copyResetRef.current !== undefined) window.clearTimeout(copyResetRef.current);
  }, []);
  useLayoutEffect(() => {
    navigationGenerationRef.current += 1;
    commentEpochRef.current += 1;
    commentPreviewChainRef.current = Promise.resolve();
    setNavigationPending(false);
    setCopied(false);
    setCommentMode(false);
    setCommentPreparing(false);
    setCommentSaving(false);
    setCommentError(undefined);
    setPreparedComment(undefined);
    setCommentEditor(emptyBrowserCommentEditorDraft());
    setCommentPlacements([]);
    if (copyResetRef.current !== undefined) {
      window.clearTimeout(copyResetRef.current);
      copyResetRef.current = undefined;
    }
    return () => {
      navigationGenerationRef.current += 1;
      commentEpochRef.current += 1;
    };
  }, [connection, browser.id, browser.generation, page?.id, page?.url]);
  useEffect(() => {
    const pageId = page?.id;
    if (connection === undefined || pageId === undefined) return;
    return () => {
      const current = occurrenceRef.current;
      if (current.connection !== connection || (current.browserId === browser.id && current.generation !== browser.generation)) return;
      void current.controller.updateBrowserCommentDesign(browser.id, pageId, { action: "resetAll" }).catch(() => undefined);
    };
  }, [browser.id, browser.generation, connection, page?.id]);
  const ownsPageTakeover = page !== undefined
    && browser.takeover?.state === "active"
    && browser.takeover.connectionId === controller.state.activeProfile?.id
    && browser.takeover.pageId === page.id
    && browser.takeover.generation === browser.generation;
  const runChromeAction = (action: BrowserTakeoverActionView): void => {
    if (page === undefined) return;
    if (commentMode && (action.kind === "navigate" || (action.kind === "navigationCommand" && action.command !== "stop"))) {
      commentEpochRef.current += 1;
      setCommentMode(false);
      setCommentPreparing(false);
      setCommentSaving(false);
      setCommentError(undefined);
      setPreparedComment(undefined);
      setCommentPlacements([]);
      void controller.updateBrowserCommentDesign(browser.id, page.id, { action: "resetAll" }).catch(() => undefined);
    }
    const token = ++navigationGenerationRef.current;
    if (action.kind === "navigationCommand" && action.command === "stop") {
      setNavigationPending(false);
    } else {
      setNavigationPending(true);
    }
    runAction(`browser-chrome:${browserPageKey(browser.id, page.id)}:${action.kind}`, async () => {
      try {
        await onAction(browser.id, page.id, action);
      } finally {
        if (navigationGenerationRef.current === token) setNavigationPending(false);
      }
    });
  };
  const browserShortcutGuard = (event: KeyboardEvent): boolean => {
    if (!ownsPageTakeover || page === undefined || commentMode) return false;
    const target = event.target instanceof Element ? event.target : null;
    if (target !== null && rootRef.current?.contains(target) !== true) return false;
    return !(target instanceof HTMLInputElement
      || target instanceof HTMLTextAreaElement
      || (target !== null && target.closest("[contenteditable='true']") !== null));
  };
  const shortcutOverrides = controller.state.preferences.appShortcutOverrides;
  useAppShortcut("browser-focus-url", shortcutOverrides, (event) => {
    if (!browserShortcutGuard(event)) return false;
    chromeRef.current?.focusOmnibox();
    return true;
  }, { enabled: ownsPageTakeover });
  useAppShortcut("browser-back", shortcutOverrides, (event) => {
    if (!browserShortcutGuard(event) || page?.canGoBack !== true) return false;
    runChromeAction({ kind: "navigationCommand", command: "back" });
    return true;
  }, { enabled: ownsPageTakeover });
  useAppShortcut("browser-forward", shortcutOverrides, (event) => {
    if (!browserShortcutGuard(event) || page?.canGoForward !== true) return false;
    runChromeAction({ kind: "navigationCommand", command: "forward" });
    return true;
  }, { enabled: ownsPageTakeover });
  useAppShortcut("browser-reload", shortcutOverrides, (event) => {
    if (!browserShortcutGuard(event)) return false;
    runChromeAction({ kind: "navigationCommand", command: "reload" });
    return true;
  }, { enabled: ownsPageTakeover });

  const saveBrowserComment = async (
    prepared: PreparedBrowserComment,
    rawComment: string,
    styleChanges: readonly BrowserCommentStyleChangeView[] = [],
    expectedEpoch = commentEpochRef.current
  ): Promise<BrowserCommentSaveOutcome> => {
    if (page === undefined || commentEpochRef.current !== expectedEpoch) return "aborted";
    const draft = await readBrowserCommentDraftTarget(controller, prepared.draftTarget);
    if (commentEpochRef.current !== expectedEpoch) return "aborted";
    const markerNumber = prepared.markerNumber;
    const pageUrl = sanitizeBrowserCommentPageUrl(page.url);
    const placements = await controller.updateBrowserCommentDesign(browser.id, page.id, {
      action: "reconcile",
      validMarkerNumbers: (draft?.browserComments ?? []).map((item) => item.markerNumber)
    });
    if (!placements.some((placement) => placement.pending && placement.markerNumber === markerNumber)) {
      throw new Error("The selected Browser annotation is no longer pending on this page.");
    }
    if (commentEpochRef.current !== expectedEpoch) return "aborted";
    const freshBlobId = await controller.captureBrowserScreenshot(browser.id, page.id, false);
    let screenshot: File;
    const lease = controller.acquireArtifactUrl(freshBlobId);
    try {
      const source = await lease.url;
      if (commentEpochRef.current !== expectedEpoch) return "aborted";
      screenshot = await annotateBrowserScreenshotUrl(source, placements);
      if (commentEpochRef.current !== expectedEpoch) return "aborted";
      onStoreCapture(browser.id, page.id, freshBlobId);
    } finally { lease.release(); }
    if (commentEpochRef.current !== expectedEpoch) return "aborted";
    const item: BrowserCommentDraftItem = {
      id: randomUuid(),
      markerNumber,
      pageUrl,
      target: prepared.target,
      comment: rawComment.trim().slice(0, 8_000),
      screenshot: { id: randomUuid(), kind: "image", file: screenshot },
      ...(styleChanges.length === 0 ? {} : { styleChanges })
    };
    await appendBrowserCommentDraftTarget(controller, prepared.draftTarget, item);
    if (commentEpochRef.current !== expectedEpoch) return "committed-stopped";
    let continuation = true;
    if (prepared.targetToken !== undefined) {
      try {
        await controller.updateBrowserCommentDesign(browser.id, page.id, {
          action: "commit",
          targetToken: prepared.targetToken,
          markerNumber
        });
      } catch {
        continuation = false;
        if (commentEpochRef.current === expectedEpoch) {
          await controller.updateBrowserCommentDesign(browser.id, page.id, { action: "resetAll" }).catch(() => undefined);
        }
      }
    }
    if (commentEpochRef.current !== expectedEpoch) return "committed-stopped";
    const livePlacements: readonly BrowserCommentPlacementView[] = continuation
      ? placements.map((placement) => placement.pending
          ? { markerNumber: placement.markerNumber, point: placement.point, viewport: placement.viewport, pending: false }
          : placement)
      : [];
    commentPlacementsRef.current = livePlacements;
    setCommentPlacements(livePlacements);
    return continuation ? "committed-continuing" : "committed-stopped";
  };

  const inspectAndPrepareBrowserComment = (
    input: BrowserCommentSelectionInputView,
    immediate: boolean,
    allowBeforeMode = false
  ): void => {
    const target = draftTarget;
    if ((!commentMode && !allowBeforeMode) || target === undefined || page === undefined) return;
    const epoch = ++commentEpochRef.current;
    const previous = preparedCommentRef.current;
    setCommentError(undefined);
    setCommentPreparing(true);
    setPreparedComment(undefined);
    void (async () => {
      if (previous?.targetToken !== undefined) {
        await controller.updateBrowserCommentDesign(browser.id, page.id, { action: "reset", targetToken: previous.targetToken });
        if (commentEpochRef.current !== epoch) return;
        setCommentPlacements((current) => current.filter((placement) => !placement.pending));
      }
      const draft = await readBrowserCommentDraftTarget(controller, target);
      if (commentEpochRef.current !== epoch) return;
      const markerNumber = nextBrowserCommentMarker(draft?.browserComments);
      const inspection = await controller.inspectBrowserCommentTarget(browser.id, page.id, { ...input, markerNumber } as BrowserCommentInspectionInputView);
      if (inspection.target === undefined || inspection.targetToken === undefined || commentEpochRef.current !== epoch) return;
      if (inspection.target.designBaseline === undefined && hasBrowserCommentDesignDraft(commentEditorRef.current)) {
        if (inspection.targetToken !== undefined) {
          await controller.updateBrowserCommentDesign(browser.id, page.id, { action: "reset", targetToken: inspection.targetToken });
        }
        return;
      }
      const prepared = {
        draftTarget: target,
        markerNumber,
        target: inspection.target,
        ...(inspection.targetToken === undefined ? {} : { targetToken: inspection.targetToken })
      } satisfies PreparedBrowserComment;
      if (immediate && !hasBrowserCommentEditorDraft(commentEditorRef.current)) {
        setCommentSaving(true);
        try {
          const outcome = await saveBrowserComment(prepared, "", [], epoch);
          if (outcome === "committed-stopped" && commentEpochRef.current === epoch) setCommentMode(false);
        } catch (cause) {
          if (prepared.targetToken !== undefined && commentEpochRef.current === epoch) {
            await controller.updateBrowserCommentDesign(browser.id, page.id, { action: "reset", targetToken: prepared.targetToken }).catch(() => undefined);
          }
          throw cause;
        }
      } else {
        setPreparedComment(prepared);
      }
    })().catch((cause: unknown) => {
      if (commentEpochRef.current === epoch) setCommentError(cause instanceof Error ? cause.message : t("browser.commentCaptureFailed"));
    }).finally(() => {
      if (commentEpochRef.current === epoch) {
        setCommentPreparing(false);
        setCommentSaving(false);
      }
    });
  };

  const prepareBrowserComment = (target: BrowserCommentTargetView, immediate: boolean): void => {
    if (target.kind === "text") return;
    inspectAndPrepareBrowserComment(target.kind === "element"
      ? { intent: "element", point: target.point, viewport: target.viewport }
      : { intent: "region", point: target.point, viewport: target.viewport, region: target.region }, immediate);
  };

  const abandonPreparedBrowserComment = (): void => {
    const prepared = preparedCommentRef.current;
    ++commentEpochRef.current;
    setPreparedComment(undefined);
    setCommentEditor(emptyBrowserCommentEditorDraft());
    setCommentPlacements((current) => current.filter((placement) => !placement.pending));
    if (prepared?.targetToken !== undefined && page !== undefined) {
      void controller.updateBrowserCommentDesign(browser.id, page.id, { action: "reset", targetToken: prepared.targetToken }).catch(() => undefined);
    }
  };

  const exitBrowserCommentMode = (): void => {
    ++commentEpochRef.current;
    setCommentMode(false);
    setPreparedComment(undefined);
    setCommentEditor(emptyBrowserCommentEditorDraft());
    setCommentPlacements([]);
    if (page !== undefined) void controller.updateBrowserCommentDesign(browser.id, page.id, { action: "resetAll" }).catch(() => undefined);
  };

  const previewBrowserCommentDesign = useCallback((preview: BrowserCommentDesignPreview): void => {
    const prepared = preparedCommentRef.current;
    const pageId = page?.id;
    if (prepared?.targetToken === undefined || pageId === undefined) return;
    const targetToken = prepared.targetToken;
    const epoch = commentEpochRef.current;
    commentPreviewChainRef.current = commentPreviewChainRef.current.catch(() => undefined).then(async () => {
      if (commentEpochRef.current !== epoch || preparedCommentRef.current?.targetToken !== targetToken) return;
      await occurrenceRef.current.controller.updateBrowserCommentDesign(browser.id, pageId, {
        action: "apply",
        targetToken,
        styles: preview.styles,
        ...(Object.prototype.hasOwnProperty.call(preview, "text") ? { text: preview.text } : {})
      });
    }).catch((cause: unknown) => {
      if (commentEpochRef.current === epoch) setCommentError(cause instanceof Error ? cause.message : occurrenceRef.current.t("browser.commentCaptureFailed"));
    });
  }, [browser.id, page?.id]);

  const submitBrowserComment = (text: string, styleChanges: readonly BrowserCommentStyleChangeView[]): void => {
    const prepared = preparedCommentRef.current;
    if (prepared === undefined || commentSaving) return;
    const epoch = commentEpochRef.current;
    setCommentError(undefined);
    setCommentSaving(true);
    runAction(`browser-comment:${page === undefined ? browser.id : browserPageKey(browser.id, page.id)}`, async () => {
      try {
        await commentPreviewChainRef.current;
        const outcome = await saveBrowserComment(prepared, text, styleChanges, epoch);
        if (outcome === "aborted" || commentEpochRef.current !== epoch) return;
        setPreparedComment(undefined);
        setCommentEditor(emptyBrowserCommentEditorDraft());
        if (outcome === "committed-stopped") setCommentMode(false);
      } catch (cause: unknown) {
        if (commentEpochRef.current === epoch) setCommentError(cause instanceof Error ? cause.message : t("browser.commentCaptureFailed"));
        throw cause;
      } finally {
        if (commentEpochRef.current === epoch) setCommentSaving(false);
      }
    });
  };

  if (page === undefined) return <div className="browser-canvas browser-canvas--empty"><ImageIcon aria-hidden="true" /><p>{t("browser.noPages")}</p></div>;
  const externalUrl = safeExternalUrl(page.url);
  const takeoverLive = browser.takeover !== undefined && ["requested", "active", "releasing"].includes(browser.takeover.state);
  const copyLink = (): void => runAction(`browser-copy-link:${browserPageKey(browser.id, page.id)}`, async () => {
    await navigator.clipboard.writeText(page.url);
    setCopied(true);
    if (copyResetRef.current !== undefined) window.clearTimeout(copyResetRef.current);
    copyResetRef.current = window.setTimeout(() => setCopied(false), 1_500);
  });
  return <div ref={rootRef} className="browser-canvas"><BrowserChrome
    ref={chromeRef}
    url={page.url}
    enabled={ownsPageTakeover}
    loading={navigationPending || page.state === "loading"}
    canGoBack={page.canGoBack}
    canGoForward={page.canGoForward}
    externalUrl={externalUrl}
    copied={copied}
    commentSupported={ownsPageTakeover && targets.length > 0 && screenshotBlobId !== undefined}
    commentActive={commentMode}
    t={t}
    onNavigate={(url) => runChromeAction({ kind: "navigate", url })}
    onCommand={(command) => runChromeAction({ kind: "navigationCommand", command })}
    onCapture={() => onCapture(browser.id, page.id)}
    onCopyLink={copyLink}
    onComment={() => {
      if (commentMode) {
        exitBrowserCommentMode();
        return;
      }
      setCommentMode(true);
      setPreparedComment(undefined);
      setCommentPlacements([]);
      setCommentError(undefined);
      inspectAndPrepareBrowserComment({ intent: "existingText" }, false, true);
    }}
  />{screenshotBlobId === undefined ? <div className="browser-canvas__empty"><ImageIcon aria-hidden="true" /><p>{t("browser.noScreenshot")}</p></div> : <RemoteBrowserCanvas browserId={browser.id} blobId={screenshotBlobId} page={page} enabled={ownsPageTakeover && !commentMode} commentMode={commentMode} commentTarget={preparedComment?.target} commentMarker={preparedComment?.markerNumber} commentPlacements={commentPlacements} overlay={preparedComment === undefined ? undefined : <BrowserCommentPopover
    target={preparedComment.target}
    baseline={preparedComment.target.designBaseline}
    editor={commentEditor}
    saving={commentSaving}
    t={t}
    onChange={setCommentEditor}
    onSubmit={submitBrowserComment}
    onCancel={abandonPreparedBrowserComment}
    onPreview={previewBrowserCommentDesign}
    onReset={() => undefined}
  />} getUrl={controller.acquireArtifactUrl} t={t} runAction={runAction} onCommentTarget={prepareBrowserComment} onCommentExit={exitBrowserCommentMode} onAction={async (action) => {
    await onAction(browser.id, page.id, action);
    if (!commentMode || action.kind !== "scroll") return;
    const placements = await controller.updateBrowserCommentDesign(browser.id, page.id, {
      action: "reconcile",
      validMarkerNumbers: commentPlacementsRef.current.filter((placement) => !placement.pending).map((placement) => placement.markerNumber)
    });
    commentPlacementsRef.current = placements;
    setCommentPlacements(placements);
  }} />}
  {commentMode && <section className="browser-comment-panel" aria-label={t("browser.comment")}>
    <header><MessageSquarePlus aria-hidden="true" /><span><strong>{t("browser.commentModeTitle")}</strong><small>{t("browser.commentModeHelp")}</small></span><IconButton label={t("browser.exitCommentMode")} onClick={exitBrowserCommentMode}><X aria-hidden="true" /></IconButton></header>
    <label><span>{t("browser.commentTargetTask")}</span><SelectControl value={targetKey ?? ""} disabled={commentPreparing || commentSaving} onChange={(event) => { abandonPreparedBrowserComment(); setTargetKey(event.target.value || undefined); }}><option value="" disabled>{t("browser.commentChooseTask")}</option>{targets.map((target) => <option key={target.key} value={target.key}>{target.label}</option>)}</SelectControl></label>
    {preparedComment === undefined && <p>{commentPreparing ? t("browser.commentPreparing") : t("browser.commentSelectTarget")}</p>}
    {commentError !== undefined && <p role="alert"><AlertTriangle aria-hidden="true" />{commentError}</p>}
    <Button tone="ghost" disabled={draftTarget === undefined} onClick={() => {
      if (draftTarget?.kind === "session") controller.navigate({ kind: "session", sessionId: draftTarget.sessionId });
      if (draftTarget?.kind === "newSession") controller.navigate({ kind: "newSession" });
    }}>{t("browser.commentOpenTask")}</Button>
  </section>}
  <div className="browser-canvas__takeover"><Pill tone={commentMode ? "accent" : ownsPageTakeover ? "accent" : "neutral"}>{commentMode ? t("browser.commentModeTitle") : ownsPageTakeover ? t("browser.remoteControlActive") : browser.takeover?.state === "active" ? t("browser.remoteControlUnavailable") : t("browser.remoteControlInactive")}</Pill>{browser.takeover?.state === "active" && browser.takeover.pageId !== page.id && <span>{t("browser.takeoverOtherPage")}</span>}</div>
  <div className="browser-canvas__footer">
    <span>{page.lastActivityAt === undefined ? t("browser.noActivity") : t("browser.activeAgo", { time: formatRelativeTime(page.lastActivityAt, locale) })}</span>
    <input ref={uploadInput} className="sr-only" type="file" tabIndex={-1} aria-hidden="true" onChange={(event) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      const intent = uploadIntent.current;
      uploadIntent.current = undefined;
      const profile = controller.state.activeProfile;
      if (file !== undefined && intent !== undefined && profile?.id === intent.connectionId && profile.serverId === intent.serverId) {
        onUpload(intent.browserId, intent.pageId, intent.documentId, file);
      }
    }} />
    <Button disabled={!allowUploads || page.documentId === undefined}
      title={!allowUploads ? t("browser.uploadDisabled") : page.documentId === undefined ? t("browser.uploadPageUnavailable") : t("browser.uploadHelp")}
      onClick={() => {
        const profile = controller.state.activeProfile;
        if (profile === undefined || page.documentId === undefined) return;
        uploadIntent.current = { browserId: browser.id, pageId: page.id, documentId: page.documentId, connectionId: profile.id, serverId: profile.serverId };
        uploadInput.current?.click();
      }}><Upload aria-hidden="true" />{t("browser.upload")}</Button>
    {!takeoverLive && <Button tone="primary" onClick={() => runAction(`browser-takeover:${browserPageKey(browser.id, page.id)}`, () => controller.beginBrowserTakeover(browser.id, page.id))}><Play aria-hidden="true" />{t("browser.takeover")}</Button>}
  </div></div>;
}

function RemoteBrowserCanvas({ browserId, blobId, page, enabled, commentMode, commentTarget, commentMarker, commentPlacements, overlay, getUrl, t, runAction, onCommentTarget, onCommentExit, onAction }: { readonly browserId: string; readonly blobId: string; readonly page: BrowserPageView; readonly enabled: boolean; readonly commentMode: boolean; readonly commentTarget?: BrowserCommentTargetView; readonly commentMarker?: number; readonly commentPlacements: readonly BrowserCommentPlacementView[]; readonly overlay?: ReactNode; readonly getUrl: AppController["acquireArtifactUrl"]; readonly t: Translator; readonly runAction: RunAction; readonly onCommentTarget: (target: BrowserCommentTargetView, immediate: boolean) => void; readonly onCommentExit: () => void; readonly onAction: (action: BrowserTakeoverActionView) => Promise<void> }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pointerStartRef = useRef<{ readonly pointerId: number; readonly x: number; readonly y: number; readonly button: "primary" | "middle" | "secondary"; readonly clickCount: 1 | 2 } | undefined>(undefined);
  const commentStartRef = useRef<{ readonly pointerId: number; readonly x: number; readonly y: number; readonly region: boolean; readonly immediate: boolean } | undefined>(undefined);
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const pendingHoverRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined);
  const [source, setSource] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [textInput, setTextInput] = useState("");
  const [commentDrag, setCommentDrag] = useState<{ readonly startX: number; readonly startY: number; readonly endX: number; readonly endY: number }>();
  useEffect(() => () => {
    if (hoverTimerRef.current !== undefined) window.clearTimeout(hoverTimerRef.current);
  }, []);
  useEffect(() => {
    let current = true;
    const lease = getUrl(blobId);
    setSource(undefined);
    setFailed(false);
    void lease.url.then(url => {
      if (current) setSource(url);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; lease.release(); };
  }, [blobId, getUrl]);
  useEffect(() => {
    if (source === undefined) return;
    let current = true;
    const image = new Image();
    image.onload = () => {
      if (!current) return;
      const canvas = canvasRef.current;
      if (canvas === null) return;
      canvas.width = Math.max(1, image.naturalWidth);
      canvas.height = Math.max(1, image.naturalHeight);
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    };
    image.onerror = () => { if (current) setFailed(true); };
    image.src = source;
    return () => { current = false; image.onload = null; image.onerror = null; };
  }, [source]);
  const perform = (action: BrowserTakeoverActionView, allowDuringComment = false): void => {
    if ((!enabled && !(commentMode && allowDuringComment)) || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    runAction(`browser-remote:${browserPageKey(browserId, page.id)}`, async () => {
      try { await onAction(action); } finally { busyRef.current = false; setBusy(false); }
    });
  };
  const pointerPoint = (event: ReactPointerEvent<HTMLCanvasElement>): { readonly x: number; readonly y: number } | undefined => {
    return normalizedBrowserCanvasPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY);
  };
  const pointerDown = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    const point = pointerPoint(event);
    if (point === undefined) return;
    if (commentMode) {
      if (event.button !== 0 || commentTarget !== undefined) return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      commentStartRef.current = {
        pointerId: event.pointerId,
        x: point.x,
        y: point.y,
        region: event.shiftKey,
        immediate: event.ctrlKey || event.metaKey
      };
      setCommentDrag({ startX: point.x, startY: point.y, endX: point.x, endY: point.y });
      return;
    }
    if (!enabled || busy || ![0, 1, 2].includes(event.button)) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointerStartRef.current = {
      pointerId: event.pointerId,
      x: point.x,
      y: point.y,
      button: event.button === 1 ? "middle" : event.button === 2 ? "secondary" : "primary",
      clickCount: event.detail >= 2 ? 2 : 1
    };
  };
  const pointerUp = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    const commentStart = commentStartRef.current;
    commentStartRef.current = undefined;
    if (commentStart !== undefined && commentStart.pointerId === event.pointerId && commentMode) {
      const point = pointerPoint(event);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      setCommentDrag(undefined);
      if (point === undefined) return;
      event.preventDefault();
      onCommentTarget(browserCommentTargetFromCanvas(event.currentTarget, commentStart, point), commentStart.immediate || event.ctrlKey || event.metaKey);
      return;
    }
    const start = pointerStartRef.current;
    pointerStartRef.current = undefined;
    if (start === undefined || start.pointerId !== event.pointerId || !enabled) return;
    const point = pointerPoint(event);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (point === undefined) return;
    event.preventDefault();
    const moved = Math.hypot(point.x - start.x, point.y - start.y) >= 0.01;
    perform(moved
      ? { kind: "mouseDrag", startNormalizedX: start.x, startNormalizedY: start.y, endNormalizedX: point.x, endNormalizedY: point.y, button: start.button }
      : { kind: "mouseClick", normalizedX: point.x, normalizedY: point.y, button: start.button, clickCount: start.clickCount });
  };
  const pointerMove = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    const commentStart = commentStartRef.current;
    if (commentStart !== undefined && commentStart.pointerId === event.pointerId && commentMode) {
      const point = pointerPoint(event);
      if (point !== undefined) setCommentDrag({ startX: commentStart.x, startY: commentStart.y, endX: point.x, endY: point.y });
      return;
    }
    if (!enabled || pointerStartRef.current !== undefined) return;
    const point = normalizedBrowserCanvasPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY);
    if (point === undefined) return;
    pendingHoverRef.current = point;
    if (hoverTimerRef.current !== undefined) return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = undefined;
      const pending = pendingHoverRef.current;
      pendingHoverRef.current = undefined;
      if (pending !== undefined) perform({ kind: "mouseMove", normalizedX: pending.x, normalizedY: pending.y });
    }, 100);
  };
  const wheel = (event: ReactWheelEvent<HTMLCanvasElement>): void => {
    if ((!enabled && !commentMode) || busy) return;
    const deltaXCssPixels = clampBrowserScrollDelta(event.deltaX);
    const deltaYCssPixels = clampBrowserScrollDelta(event.deltaY);
    if (deltaXCssPixels === 0 && deltaYCssPixels === 0) return;
    event.preventDefault();
    perform({ kind: "scroll", deltaXCssPixels, deltaYCssPixels }, true);
  };
  const keyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>): void => {
    if (commentMode && event.key === "Escape") {
      event.preventDefault();
      onCommentExit();
      return;
    }
    const key = browserTakeoverKey(event.key);
    if (!enabled || busy || key === undefined) return;
    event.preventDefault();
    const modifiers = browserTakeoverModifiers(event);
    perform({ kind: "keyPress", key: browserKeyView(key), ...(modifiers.length === 0 ? {} : { modifiers }) });
  };
  const submitText = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const text = textInput.slice(0, 4_096);
    if (!enabled || busy || text.length === 0) return;
    perform({ kind: "textInput", text });
    setTextInput("");
  };
  if (failed) return <div className="browser-canvas__empty" role="alert"><p>{t("browser.screenshotUnavailable")}</p></div>;
  const hasProjectedPending = commentPlacements.some((placement) => placement.pending);
  return <section className={cx("remote-browser", enabled && "is-enabled", commentMode && "is-commenting", busy && "is-busy")} aria-label={commentMode ? t("browser.commentModeTitle") : t("browser.remoteControl")} aria-busy={busy}>
    <div className="remote-browser__viewport">{source === undefined && <span role="status">{t("browser.loadingScreenshot")}</span>}<div className="remote-browser__stage"><canvas ref={canvasRef} tabIndex={enabled || commentMode ? 0 : -1} role="img" aria-label={`${t("browser.remoteCanvas")}: ${page.title}`} aria-disabled={!enabled && !commentMode} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={(event) => { pointerStartRef.current = undefined; commentStartRef.current = undefined; setCommentDrag(undefined); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }} onContextMenu={(event) => { if (enabled || commentMode) event.preventDefault(); }} onWheel={wheel} onKeyDown={keyDown} />
      {commentDrag !== undefined && <span className="remote-browser__annotation-region is-draft" style={normalizedAnnotationRegionStyle(commentDrag)} />}
      {commentPlacements.map((placement) => <Fragment key={`${placement.markerNumber}:${placement.pending ? "pending" : "committed"}`}>
        {placement.pending && placement.region !== undefined && <span className="remote-browser__annotation-region" style={browserCommentPlacementRegionStyle(placement.region, placement.viewport)} />}
        {placement.pending && placement.textRegions?.map((region, index) => <span key={index} className="remote-browser__annotation-region is-text" style={browserCommentPlacementRegionStyle(region, placement.viewport)} />)}
        <span className="remote-browser__annotation-marker" style={browserCommentPlacementMarkerStyle(placement)}>{placement.markerNumber}</span>
      </Fragment>)}
      {!hasProjectedPending && commentTarget?.kind === "region" && <span className="remote-browser__annotation-region" style={browserCommentRegionStyle(commentTarget)} />}
      {!hasProjectedPending && commentTarget?.kind === "text" && commentTarget.textRegions?.map((region, index) => <span key={index} className="remote-browser__annotation-region is-text" style={browserCommentTextRegionStyle(commentTarget, region)} />)}
      {!hasProjectedPending && commentTarget !== undefined && commentMarker !== undefined && <span className="remote-browser__annotation-marker" style={browserCommentMarkerStyle(commentTarget)}>{commentMarker}</span>}
      {overlay}</div></div>
    <div className="remote-browser__controls" aria-disabled={!enabled}>
      <div className="remote-browser__scroll" aria-label={t("browser.scrollControls")}><Button disabled={!enabled || busy} onClick={() => perform({ kind: "scroll", deltaXCssPixels: 0, deltaYCssPixels: -640 })}>↑</Button><Button disabled={!enabled || busy} onClick={() => perform({ kind: "scroll", deltaXCssPixels: 0, deltaYCssPixels: 640 })}>↓</Button><Button disabled={!enabled || busy} onClick={() => perform({ kind: "scroll", deltaXCssPixels: -640, deltaYCssPixels: 0 })}>←</Button><Button disabled={!enabled || busy} onClick={() => perform({ kind: "scroll", deltaXCssPixels: 640, deltaYCssPixels: 0 })}>→</Button></div>
      <form onSubmit={submitText}><label><span>{t("browser.textInput")}</span><input value={textInput} maxLength={4_096} disabled={!enabled || busy} onChange={(event) => setTextInput(event.target.value.slice(0, 4_096))} /></label><Button tone="primary" disabled={!enabled || busy || textInput.length === 0} type="submit">{t("browser.sendText")}</Button></form>
    </div>
    <span className="sr-only" aria-live="polite">{busy ? t("browser.remoteActionBusy") : enabled ? t("browser.remoteActionReady") : t("browser.remoteControlUnavailable")}</span>
  </section>;
}

function BrowserLedger({ controller, browser, page, locale, t, runAction }: { readonly controller: AppController; readonly browser: BrowserView; readonly page: BrowserPageView; readonly locale: string; readonly t: Translator; readonly runAction: RunAction }): JSX.Element {
  const [activity, setActivity] = useState<readonly BrowserActivityView[]>([]);
  const [transfers, setTransfers] = useState<readonly BrowserTransferView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [cancelling, setCancelling] = useState(false);
  const refresh = useRef({ sequence: 0, pending: false });
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const ownsTakeover = browser.takeover?.state === "active" && browser.takeover.pageId === page.id
    && browser.takeover.generation === browser.generation && browser.takeover.connectionId === controller.state.activeProfile?.id;
  const load = useCallback(async (force = false) => {
    if (refresh.current.pending && !force) return;
    const sequence = ++refresh.current.sequence;
    refresh.current.pending = true;
    setError(undefined);
    try {
      const [nextActivity, nextTransfers] = await Promise.all([
        controllerRef.current.listBrowserActivity(browser.id, page.id),
        controllerRef.current.listBrowserTransfers(browser.id, page.id)
      ]);
      if (refresh.current.sequence === sequence) {
        setActivity(nextActivity);
        setTransfers(nextTransfers);
      }
    } catch (cause) {
      if (refresh.current.sequence === sequence) setError(cause instanceof Error ? cause.message : t("browser.ledgerFailed"));
    } finally {
      if (refresh.current.sequence === sequence) {
        refresh.current.pending = false;
        setLoading(false);
      }
    }
  }, [browser.id, page.id, t]);
  useEffect(() => {
    setLoading(true);
    void load();
    const timer = window.setInterval(() => void load(), ownsTakeover ? 1_000 : 4_000);
    return () => {
      window.clearInterval(timer);
      refresh.current.sequence += 1;
      refresh.current.pending = false;
    };
  }, [load, ownsTakeover]);
  const cancel = (transferId: string) => runAction(`browser-cancel-download:${transferId}`, async () => {
    setCancelling(true);
    try {
      await controller.cancelBrowserDownload(browser.id, page.id, transferId);
    } finally {
      await load(true);
      setCancelling(false);
    }
  });
  return <section className="browser-ledger" aria-label={t("browser.durableActivity")}>
    <header><div><h3>{t("browser.durableActivity")}</h3><p>{t("browser.durableActivityBody")}</p></div><Button tone="ghost" disabled={loading} onClick={() => { setLoading(true); void load(true); }}><RefreshCcw className={loading ? "spin" : undefined} aria-hidden="true" />{t("common.refresh")}</Button></header>
    {error !== undefined && <p className="browser-ledger__error" role="alert"><AlertTriangle aria-hidden="true" />{error}</p>}
    <div className="browser-ledger__columns">
      <section><h4>{t("browser.transfers")}</h4>{transfers.length === 0 ? <p className="muted">{loading ? t("common.loading") : t("browser.noTransfers")}</p>
        : <BrowserTransferList transfers={transfers} controller={controller} locale={locale} t={t}
          cancel={ownsTakeover ? { run: cancel, pending: cancelling } : undefined} />}</section>
      <section><h4>{t("browser.activityLog")}</h4>{activity.length === 0 ? <p className="muted">{loading ? t("common.loading") : t("browser.noDurableActivity")}</p> : <div className="browser-ledger__list">{activity.map((item) => <article key={item.id}><span className="browser-ledger__icon"><Globe2 aria-hidden="true" /></span><span><strong>{t(`browser.activity.${item.kind}`)}</strong><small>{item.description || formatRelativeTime(item.occurredAt, locale)}</small>{item.description && <small>{formatRelativeTime(item.occurredAt, locale)}</small>}</span></article>)}</div>}</section>
    </div>
  </section>;
}

function BrowserDownloadHistory({ controller, browser, locale, t }: {
  readonly controller: AppController; readonly browser: BrowserView; readonly locale: string; readonly t: Translator;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [transfers, setTransfers] = useState<readonly BrowserTransferView[]>();
  const [error, setError] = useState<string>();
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useEffect(() => {
    if (!open) return;
    let active = true;
    let loading = false;
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await controllerRef.current.listBrowserDownloads(browser.id);
        if (active) { setTransfers(result); setError(undefined); }
      } catch (cause) {
        if (active) {
          setTransfers(undefined);
          setError(cause instanceof Error ? cause.message : t("browser.downloadHistoryFailed"));
        }
      } finally { loading = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [browser.id, open, t]);
  const openPageIds = new Set(browser.pages.map(page => page.id));
  const downloads = transfers?.filter(transfer => !openPageIds.has(transfer.pageId));
  return <details className="browser-ledger browser-download-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("browser.downloadHistory")}</summary>
    {open && (error !== undefined ? <p className="browser-ledger__error" role="alert"><AlertTriangle aria-hidden="true" />{error}</p>
      : downloads === undefined || downloads.length === 0 ? <p className="muted">{t(downloads === undefined ? "common.loading" : "browser.noPastDownloads")}</p>
      : <BrowserTransferList transfers={downloads} controller={controller} locale={locale} t={t} />)}
  </details>;
}

function BrowserTransferList({ transfers, controller, locale, t, cancel }: {
  readonly transfers: readonly BrowserTransferView[]; readonly controller: AppController; readonly locale: string; readonly t: Translator;
  readonly cancel?: { readonly run: (transferId: string) => void; readonly pending: boolean };
}): JSX.Element {
  return <div className="browser-ledger__list">{transfers.map(transfer => {
    const { blobId, direction, fileName, state } = transfer;
    return <article key={transfer.id}>
      <span className="browser-ledger__icon">{direction === "upload" ? <Upload aria-hidden="true" /> : <Download aria-hidden="true" />}</span>
      <span><strong>{fileName}</strong><small>{t(`browser.direction.${direction}`)} · {formatBytes(transfer.byteSize)} · {formatRelativeTime(transfer.completedAt ?? transfer.startedAt, locale)}</small>
        {transfer.error !== undefined && <small className="danger-text">{transfer.error}</small>}</span>
      <Pill tone={state === "completed" ? "success" : state === "failed" ? "danger" : state === "running" ? "accent" : "neutral"}>
        {state === "cancelled" ? t("browser.transferCancelled") : state}
      </Pill>
      {direction === "download" && state === "running" && transfer.cancellable && cancel !== undefined && <Button tone="ghost"
        disabled={cancel.pending} aria-label={t("browser.cancelDownload", { name: fileName })}
        onClick={() => cancel.run(transfer.id)}>{t("common.cancel")}</Button>}
      {direction === "download" && state === "completed" && blobId !== undefined && <ArtifactDownloadButton tone="ghost"
        ownerKey={JSON.stringify([transfer.browserId, transfer.pageId, transfer.id, blobId])} connectionOwner={controller.downloadArtifact}
        label={t("common.download")} errorLabel={t("workspace.downloadUnavailable")}
        action={context => controller.downloadArtifact(blobId, fileName, context)} />}
    </article>;
  })}</div>;
}

function ResourcesTools({ controller, backends, targets, resources, t, runAction, onRemove }: { readonly controller: AppController; readonly backends: AppSnapshot["backends"]; readonly targets: AppSnapshot["targets"]; readonly resources: readonly ResourceView[]; readonly t: Translator; readonly runAction: RunAction; readonly onRemove: (resource: ResourceView) => void }): JSX.Element {
  if (resources.length === 0) return <EmptyState icon={<Braces />} title={t("tools.noResources")} body={t("tools.noResourcesBody")} />;
  return <div className="resource-grid">{resources.map((resource) => {
    const capabilityAllowsResource = resourceKindsForBackend(
      backends.find((backend) => backend.id === resource.backendId)
    ).includes(resource.kind);
    const approvalNeeded = ["discovered", "awaitingApproval"].includes(resource.state) || resource.requiresExtensionApproval;
    return <article className={cx("resource-card", resource.state === "error" && "resource-card--error")} key={resource.id}>
      <header><span className="resource-card__icon">{resource.kind === "package" ? <PackageCheck /> : <Braces />}</span><div><h2>{resource.name}</h2><p>{resource.kind} · {resource.scope}</p></div><Pill tone={resource.state === "loaded" ? "success" : resource.state === "error" ? "danger" : approvalNeeded || resource.state === "updateAvailable" ? "warning" : "neutral"}>{resourceStateLabel(resource.state, t)}</Pill></header>
      <dl>
        <div><dt>{t("common.source")}</dt><dd>{resourceSourceKindLabel(resource, t)}{resourceSourceKindLabel(resource, t) !== undefined ? " · " : ""}{resource.source}</dd></div>
        <div><dt>{t("common.runtime")}</dt><dd>{resource.state === "loaded" ? t("tools.reportedRuntime") : t("tools.notLoaded")}</dd></div>
        {resource.scope === "project" && <div><dt>{t("resource.reviewedRevision")}</dt><dd><code>{resource.discoveredRevision}</code></dd></div>}
        {resource.scope === "project" && <div><dt>{t("skills.project")}</dt><dd>{targets?.find((target) => target.id === resource.targetId && target.backendId === resource.backendId)?.name ?? resource.targetId}</dd></div>}
        {resource.scope === "project" && <div><dt>{t("resource.identity")}</dt><dd><code>{resource.id}</code></dd></div>}
      </dl>
      {resource.sourceKind === "remoteProject" && <p className="muted">{t("resource.remoteProjectBody")}</p>}
      {resource.error !== undefined && <p className="resource-card__error"><AlertTriangle aria-hidden="true" />{resource.error}</p>}
      <footer>
        {approvalNeeded && capabilityAllowsResource && <Button tone="primary" onClick={() => runAction(`approve-resource:${resource.id}`, () => controller.approveResource(resource.id, resource.discoveredRevision))}><ShieldCheck aria-hidden="true" />{t("resource.approve")}</Button>}
        {resource.state === "approved" && resource.scope !== "project" && capabilityAllowsResource && <Button onClick={() => runAction(`install-resource:${resource.id}`, async () => { await controller.installResource(resource.id); })}>{t("common.install")}</Button>}
        {resourceCanUpdate(resource) && capabilityAllowsResource && <Button onClick={() => runAction(`update-resource:${resource.id}`, async () => { await controller.updateResource(resource.id); })}>{t("common.update")}</Button>}
        {resourceCanToggle(resource) && (resource.enabled || capabilityAllowsResource) && <Button onClick={() => runAction(`toggle-resource:${resource.id}`, () => controller.setResourceEnabled(resource.id, !resource.enabled))}>{resource.enabled ? t("common.disable") : t("common.enable")}</Button>}
        <Button tone="ghost" className="danger-text" onClick={() => onRemove(resource)}><Trash2 aria-hidden="true" />{t("common.remove")}</Button>
      </footer>
    </article>;
  })}</div>;
}

function resourceCanToggle(resource: ResourceView): boolean {
  if (!resource.canToggle || resource.requiresExtensionApproval) return false;
  if (resource.scope === "project") return ["approved", "disabled", "loaded"].includes(resource.state);
  return ["installed", "disabled", "loaded", "updateAvailable"].includes(resource.state);
}

function resourceCanUpdate(resource: ResourceView): boolean {
  return ["installed", "loaded", "disabled", "updateAvailable"].includes(resource.state);
}

type ExtensionFacet = "installed" | "catalog" | "local" | "market";

function ExtensionArtwork({ extension }: { readonly extension: ExtensionCatalogEntryView }): JSX.Element {
  const [failed, setFailed] = useState<string>();
  const url = extension.iconUrl;
  return url && failed !== url ? <img src={url} alt="" onError={() => setFailed(url)} /> : <Boxes aria-hidden="true" />;
}

function ExtensionTools({ controller, snapshot, runtimeSessionId, selectedId, recommendationNonce, locale, t, runAction, onSelect }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly runtimeSessionId?: string;
  readonly selectedId?: string;
  readonly recommendationNonce?: string;
  readonly locale: string;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onSelect: (extensionId: string | undefined) => void;
}): JSX.Element {
  const projectScope = useExtensionProjectScope(controller);
  const catalogSessionId = projectScope.project === undefined ? runtimeSessionId : undefined;
  const [facet, setFacet] = useState<ExtensionFacet>("installed");
  const [category, setCategory] = useState("");
  const [suggestionPage, setSuggestionPage] = useState(0);
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<readonly ExtensionCatalogEntryView[]>([]);
  const [catalogRevision, setCatalogRevision] = useState(snapshot.extensionCatalogRevision);
  const [recovered, setRecovered] = useState(snapshot.extensionCatalogRecovered);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string>();
  const [detail, setDetail] = useState<ExtensionCatalogEntryView>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [mutationKey, setMutationKey] = useState<string>();
  const [setupOpen, setSetupOpen] = useState(false);
  const [authorSettings, setAuthorSettings] = useState<{ readonly extensionId: string; readonly owner: string }>();
  const authorSettingsOwner = JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId,
    controller.state.activeProfile?.origin, controller.state.activeProfile?.endpointPublicKey, controller.state.connectionGeneration]);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [packageIntent, setPackageIntent] = useState<ExtensionPackageIntent>();
  const [packageExport, setPackageExport] = useState<ExtensionCatalogEntryView>();
  const [packageRemoval, setPackageRemoval] = useState<ExtensionCatalogEntryView>();
  const [packageBatchOpen, setPackageBatchOpen] = useState(false);
  const controllerRef = useRef(controller); controllerRef.current = controller;
  const translatorRef = useRef(t); translatorRef.current = t;
  const launchCreator = (trigger: HTMLButtonElement) => runAction("plugin-creator", async () => {
    const source = controller;
    const key = (value: AppController) => JSON.stringify([value.state.activeProfile?.id, value.state.activeProfile?.serverId,
      value.state.activeProfile?.origin, value.state.connectionGeneration, value.state.connectionState]);
    const owner = key(source);
    const current = () => trigger.isConnected && trigger.ownerDocument.defaultView !== null && key(controllerRef.current) === owner;
    const original = await source.readNewSessionDraft();
    if (!current()) throw new Error(t("composer.inputUnavailable"));
    await source.saveNewSessionDraft(pluginCreatorDraft(original));
    if (!current()) throw new Error(t("composer.inputUnavailable"));
    source.navigate({ kind: "newSession" });
  });
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const detailRetryAbort = useRef<AbortController | undefined>(undefined);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const continuation = useExtensionSuggestionContinuation({
    controller,
    snapshot,
    nonce: recommendationNonce,
    selectedId
  });
  const packageContinuationExpected = useRef<PendingExtensionSuggestionView | undefined>(undefined);
  const continuationContextCurrent = continuation.state.pending !== undefined
    && pendingExtensionSuggestionContext(controller, snapshot, continuation.state.pending) === continuation.state.pending.contextKey;
  const setupOwnerKey = JSON.stringify([
    selectedId ?? "",
    controller.state.activeProfile?.serverId ?? "",
    controller.state.activeProfile?.id ?? "",
    controller.state.connectionState,
    controller.state.connectionGeneration ?? 0,
    snapshot.generation.toString(10)
  ]);
  useEffect(() => {
    setSetupOpen(false);
  }, [setupOwnerKey]);
  useEffect(() => {
    if (continuation.state.stage === "ready" || continuation.state.stage === "error" || continuation.state.stage === "expired") {
      setSetupOpen(false);
    }
  }, [continuation.state.stage]);

  useEffect(() => {
    const abort = new AbortController();
    const request = ++listRequest.current;
    setListLoading(true);
    setListError(undefined);
    const timer = window.setTimeout(() => {
      const filters = extensionFacetFilters(facet);
      void controllerRef.current.listExtensions({
        includeProjectDisabled: true,
        ...filters,
        ...(query.trim() === "" ? {} : { query: query.trim() }),
        ...(catalogSessionId === undefined ? {} : { sessionId: catalogSessionId }),
        signal: abort.signal
      }).then((catalog) => {
        if (abort.signal.aborted || request !== listRequest.current) return;
        setEntries(catalog.extensions);
        setCatalogRevision(catalog.revision);
        setRecovered(catalog.recoveredFromCorruption);
      }).catch((cause: unknown) => {
        if (!abort.signal.aborted && request === listRequest.current) setListError(extensionErrorMessage(cause, translatorRef.current));
      }).finally(() => {
        if (!abort.signal.aborted && request === listRequest.current) setListLoading(false);
      });
    }, query.trim() === "" ? 0 : 180);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [facet, query, refreshRevision, catalogSessionId, snapshot.extensionCatalogRevision, snapshot.generation]);

  const loadDetail = useCallback(async (extensionId: string, signal?: AbortSignal): Promise<ExtensionCatalogEntryView> => {
    const catalog = await controllerRef.current.getExtension(extensionId, catalogSessionId, signal, true);
    const next = catalog.extensions[0];
    if (next === undefined || next.id !== extensionId) throw new Error(translatorRef.current("extensions.detailUnavailable"));
    setCatalogRevision(catalog.revision);
    setRecovered(catalog.recoveredFromCorruption);
    return next;
  }, [catalogSessionId]);

  useEffect(() => {
    detailRetryAbort.current?.abort();
    detailRetryAbort.current = undefined;
    if (selectedId === undefined) {
      detailRequest.current += 1;
      setDetail(undefined);
      setDetailError(undefined);
      setDetailLoading(false);
      return;
    }
    const abort = new AbortController();
    const request = ++detailRequest.current;
    setDetailLoading(true);
    setDetailError(undefined);
    void loadDetail(selectedId, abort.signal).then((next) => {
      if (!abort.signal.aborted && request === detailRequest.current && selectedRef.current === selectedId) setDetail(next);
    }).catch((cause: unknown) => {
      if (!abort.signal.aborted && request === detailRequest.current && selectedRef.current === selectedId) setDetailError(extensionErrorMessage(cause, translatorRef.current));
    }).finally(() => {
      if (!abort.signal.aborted && request === detailRequest.current && selectedRef.current === selectedId) setDetailLoading(false);
    });
    return () => {
      abort.abort();
      detailRetryAbort.current?.abort();
    };
  }, [loadDetail, selectedId, snapshot.extensionCatalogRevision, snapshot.generation]);

  const refreshSelected = async (extensionId: string): Promise<ExtensionCatalogEntryView> => {
    const next = await loadDetail(extensionId);
    if (selectedRef.current === extensionId) {
      setDetail(next);
      setDetailError(undefined);
    }
    setRefreshRevision((value) => value + 1);
    return next;
  };
  const mutate = (key: string, extensionId: string, action: () => Promise<void>, suggestion?: {
    readonly expected: PendingExtensionSuggestionView;
    readonly previous: ExtensionCatalogEntryView;
  }): void => {
    if (mutationKey !== undefined) return;
    setMutationKey(key);
    runAction(key, async () => {
      try {
        await action();
        if (suggestion === undefined) await refreshSelected(extensionId);
        else await continuation.advanceAfterMutation(
          suggestion.expected,
          { kind: "catalogMutation", previous: suggestion.previous },
          () => refreshSelected(extensionId)
        );
      } catch (cause) {
        await refreshSelected(extensionId).catch(() => undefined);
        throw cause;
      } finally {
        setMutationKey((current) => current === key ? undefined : current);
      }
    });
  };
  const retryDetail = (): void => {
    const extensionId = selectedRef.current;
    if (extensionId === undefined) return;
    detailRetryAbort.current?.abort();
    const abort = new AbortController();
    detailRetryAbort.current = abort;
    const request = ++detailRequest.current;
    setDetailLoading(true);
    setDetailError(undefined);
    void loadDetail(extensionId, abort.signal).then((next) => {
      if (!abort.signal.aborted && request === detailRequest.current && selectedRef.current === extensionId) setDetail(next);
    }).catch((cause: unknown) => {
      if (!abort.signal.aborted && request === detailRequest.current && selectedRef.current === extensionId) setDetailError(extensionErrorMessage(cause, t));
    }).finally(() => {
      if (detailRetryAbort.current === abort) detailRetryAbort.current = undefined;
      if (!abort.signal.aborted && request === detailRequest.current && selectedRef.current === extensionId) setDetailLoading(false);
    });
  };
  const useCommand = (extension: ExtensionCatalogEntryView, command: ExtensionCatalogEntryView["commands"][number]): void => {
    const owner = extension.owner;
    if (owner.kind === "source") return;
    if (extension.setup.state !== "ready" && extension.setup.state !== "notRequired") {
      setSetupOpen(true);
      return;
    }
    if (!extension.enabled || !extension.useSupported || mutationKey !== undefined) return;
    const key = `use-extension:${extension.id}:${command.name}`;
    setMutationKey(key);
    runAction(key, async () => {
      try {
        await controller.savePendingExtensionUse({
          extensionId: extension.id,
          extensionRevision: extension.revision.toString(10),
          commandName: command.name,
          runtimeSessionId: command.sessionId,
          displayName: extension.name,
          owner: owner.kind === "resource"
            ? {
                kind: "resource",
                resourceId: owner.resourceId,
                discoveredRevision: owner.discoveredRevision,
                resourceRevision: owner.resourceRevision.toString(10)
              }
            : { kind: "mcp", serverId: owner.serverId, serverRevision: owner.serverRevision.toString(10) }
        });
        const resourceId = owner.kind === "resource" ? owner.resourceId : undefined;
        const resource = resourceId === undefined
          ? undefined
          : snapshot.resources.find((candidate) => candidate.id === resourceId);
        controller.navigate({ kind: "newSession", ...(resource?.targetId === undefined ? {} : { targetId: resource.targetId }) });
      } finally {
        setMutationKey((current) => current === key ? undefined : current);
      }
    });
  };

  const openPackage = (extension: ExtensionCatalogEntryView): void => {
    const ownerResourceId = extension.owner.kind === "resource" ? extension.owner.resourceId : undefined;
    const ownerBackendId = ownerResourceId === undefined
      ? undefined
      : snapshot.resources.find((resource) => resource.id === ownerResourceId)?.backendId;
    const sessionBackendId = runtimeSessionId === undefined
      ? undefined
      : snapshot.sessions.find((session) => session.id === runtimeSessionId)?.backendId;
    const capableBackends = snapshot.backends.filter((backend) => resourceKindsForBackend(backend).includes("package"));
    const pending = continuation.state.pending;
    const suggestionBackendId = continuationContextCurrent && continuation.state.stage === "install"
      && pending?.extensionId === extension.id
      && pending.extensionRevision === extension.revision.toString(10)
      ? capableBackends.find((backend) => backend.id === pending.backendId)?.id
      : undefined;
    if (continuation.state.stage === "install" && pending?.extensionId === extension.id && suggestionBackendId === undefined) return;
    const backendId = suggestionBackendId ?? ownerBackendId
      ?? capableBackends.find((backend) => backend.id === sessionBackendId)?.id
      ?? capableBackends[0]?.id
      ?? "";
    packageContinuationExpected.current = continuation.state.stage === "install"
      && pending?.extensionId === extension.id
      && pending.extensionRevision === extension.revision.toString(10)
      ? pending
      : undefined;
    setPackageIntent({
      extension,
      backendId,
      ...(suggestionBackendId === undefined ? {} : { fixedBackendId: suggestionBackendId })
    });
  };
  const categories = [...new Set(entries.flatMap(item => item.marketCategory ? [item.marketCategory] : []))].sort();
  const activeCategory = categories.includes(category) ? category : "";
  const visibleEntries = useMemo(() => {
    const filtered = activeCategory ? entries.filter(item => item.marketCategory === activeCategory) : entries;
    if (facet !== "installed") return filtered;
    const collator = new Intl.Collator(locale, { sensitivity: "base", numeric: true });
    const activity = (item: ExtensionCatalogEntryView) => Math.max(item.addedAt ?? 0, item.packageUpdatedAt ?? 0);
    return [...filtered].sort((a, b) => activity(b) - activity(a)
      || collator.compare(a.name.trim() || a.id, b.name.trim() || b.id)
      || Number(a.source !== "local") - Number(b.source !== "local"));
  }, [activeCategory, entries, facet, locale]);
  const suggestions = (facet === "catalog" || facet === "market") && !query.trim() && !listLoading
    ? visibleEntries.filter(item => item.owner.kind === "source" && !item.installed && item.installState === "available"
      && item.recommendations?.length) : [];
  const recommended = Array.from({ length: Math.min(3, suggestions.length) },
    (_, index) => suggestions[(3 * suggestionPage + index) % suggestions.length]!);
  const hasPackageUpdates = [...snapshot.extensions, ...entries].some((extension) => extension.owner.kind === "resource" && extension.update !== undefined);

  const selectedDetail = detail?.id === selectedId ? detail : undefined;
  const suggestionMutation = (
    stage: "enable" | "setup",
    previous: ExtensionCatalogEntryView
  ): { readonly expected: PendingExtensionSuggestionView; readonly previous: ExtensionCatalogEntryView } | undefined => {
    const pending = continuation.state.pending;
    return continuationContextCurrent && continuation.state.stage === stage && pending?.extensionId === previous.id
      && pending.extensionRevision === previous.revision.toString(10)
      ? { expected: pending, previous }
      : undefined;
  };
  const mutateSetup = (
    key: string,
    previous: ExtensionCatalogEntryView,
    action: () => Promise<void>
  ): void => {
    const suggestion = suggestionMutation("setup", previous);
    if (continuation.state.pending !== undefined && suggestion === undefined) return;
    mutate(key, previous.id, action, suggestion);
  };
  const continuationCanAct = selectedDetail !== undefined
    && continuationContextCurrent
    && continuation.state.pending?.extensionId === selectedDetail.id
    && continuation.state.pending.extensionRevision === selectedDetail.revision.toString(10)
    && (continuation.state.stage !== "install" || snapshot.backends.some((backend) => backend.id === continuation.state.pending?.backendId
      && resourceKindsForBackend(backend).includes("package")));
  const continuationLocksDetail = continuation.state.pending !== undefined;
  return <div className={cx("extension-browser", selectedId !== undefined && "has-selection")}>
    <section className="extension-browser__catalog" aria-label={t("extensions.catalog") }>
      <div className="extension-browser__controls">
        <ExtensionProjectScopePicker scope={projectScope} controller={controller} disabled={mutationKey !== undefined} t={t} />
        <label className="extension-search"><Search aria-hidden="true" /><span className="sr-only">{t("extensions.search")}</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("extensions.searchPlaceholder")} /></label>
        {categories.length > 0 && <SelectControl aria-label={t("extensions.category")} value={activeCategory}
          onChange={event => { setCategory(event.target.value); setSuggestionPage(0); }}>
          <option value="">{t("extensions.categories.all")}</option>
          {categories.map(value => <option key={value} value={value}>{value}</option>)}
        </SelectControl>}
        <div className="extension-catalog-actions"><Button tone="ghost" disabled={controller.state.connectionState !== "connected"} onClick={event => launchCreator(event.currentTarget)}><Sparkles aria-hidden="true" />{t("extensions.createPlugin")}</Button><div className="extension-facets" role="tablist" aria-label={t("extensions.filter") }>
          {(["installed", "catalog", "local", "market"] as const).map((value) => <button type="button" role="tab" aria-selected={facet === value} tabIndex={facet === value ? 0 : -1} className={facet === value ? "is-active" : ""} key={value} onKeyDown={(event) => moveTablistSelection(event, "horizontal")} onClick={() => { setFacet(value); setCategory(""); setSuggestionPage(0); }}>{t(`extensions.facet.${value}`)}</button>)}
        </div>{hasPackageUpdates && <Button tone="ghost" onClick={() => setPackageBatchOpen(true)}><PackageCheck aria-hidden="true" />{t("extensions.package.updateAll")}</Button>}<Button tone="ghost" onClick={() => setSourcesOpen(true)}><FolderPlus aria-hidden="true" />{t("extensions.sources.manage")}</Button>
        </div>
      </div>
      {recovered && <div className="extension-catalog-warning" role="alert"><AlertTriangle aria-hidden="true" /><span>{t("extensions.recovered")}</span></div>}
      {listLoading && <p className="extension-browser__status" role="status">{t("extensions.loading")}</p>}
      {listError !== undefined && <div className="extension-browser__status extension-browser__status--error" role="alert"><span>{listError}</span><Button onClick={() => setRefreshRevision((value) => value + 1)}><RefreshCcw aria-hidden="true" />{t("common.retry")}</Button></div>}
      {!listLoading && listError === undefined && entries.length === 0 && <EmptyState icon={<Boxes />} title={t("extensions.empty")} body={extensionEmptyBody(facet, t)} />}
      {listError === undefined && recommended.length > 0 && <section className="extension-recommendations" aria-label={t("extensions.suggested")}>
        <strong>{t("extensions.suggested")}</strong>
        {recommended.map(extension => <Button key={extension.id} tone="ghost" onClick={() => onSelect(extension.id)}>
          {extension.name}
        </Button>)}
        {suggestions.length > 3 && <Button tone="ghost" onClick={() => setSuggestionPage(page => page + 1)}>
          {t("extensions.suggested.next")}
        </Button>}
      </section>}
      {listError === undefined && visibleEntries.length > 0 && <div className="extension-card-list" aria-busy={listLoading}>{visibleEntries.map((extension) => <button
        type="button"
        className={cx("extension-card", selectedId === extension.id && "is-active")}
        key={extension.id}
        aria-pressed={selectedId === extension.id}
        onClick={() => onSelect(extension.id)}
      ><span className="extension-card__icon"><ExtensionArtwork extension={extension} /></span><span className="extension-card__copy"><strong>{extension.name}</strong><small>{extension.description || t("extensions.noDescription")}</small><span><Pill tone={extensionInstallTone(extension.installState)}>{extensionInstallLabel(extension.installState, t)}</Pill><em>{extension.source === "local" ? t("extensions.local") : t("extensions.market")}</em>{extension.marketCategory && <em>{extension.marketCategory}</em>}{extension.version !== undefined && <em>v{extension.version}</em>}</span></span>{extension.setup.state !== "notRequired" && <Pill tone={extension.setup.state === "ready" ? "success" : extension.setup.state === "failed" ? "danger" : "warning"}>{extensionSetupLabel(extension.setup.state, t)}</Pill>}</button>)}</div>}
      <p className="extension-browser__revision">{t("extensions.catalogRevision", { revision: catalogRevision.toString(10) })}</p>
    </section>
    <section className="extension-browser__detail" aria-label={t("extensions.detail") }>
      {selectedId === undefined && <EmptyState icon={<Boxes />} title={t("extensions.selectTitle")} body={t("extensions.selectBody")} />}
      {selectedId !== undefined && <button type="button" className="extension-detail__back" onClick={() => onSelect(undefined)}><ChevronLeft aria-hidden="true" />{t("common.back")}</button>}
      {recommendationNonce !== undefined && <ExtensionSuggestionContinuation
        state={continuation.state}
        busy={mutationKey !== undefined}
        canAct={continuationCanAct}
        t={t}
        onRetry={continuation.retry}
        onCancel={continuation.cancel}
        onInstall={() => { if (selectedDetail !== undefined) openPackage(selectedDetail); }}
        onEnable={() => {
          if (selectedDetail === undefined) return;
          mutate(
            `extension-enabled:${selectedDetail.id}`,
            selectedDetail.id,
            () => controller.setExtensionEnabled(selectedDetail.id, true, selectedDetail.revision),
            suggestionMutation("enable", selectedDetail)
          );
        }}
        onSetup={() => setSetupOpen(true)}
        onContinue={continuation.continueToNewTask}
      />}
      {detailLoading && <p className="extension-browser__status" role="status">{t("extensions.loadingDetail")}</p>}
      {detailError !== undefined && <div className="extension-browser__status extension-browser__status--error" role="alert"><span>{detailError}</span><Button onClick={retryDetail}><RefreshCcw aria-hidden="true" />{t("common.retry")}</Button></div>}
      {!detailLoading && detailError === undefined && selectedDetail !== undefined && <ExtensionDetail
        controller={controller}
        extension={selectedDetail}
        oauthRevision={snapshot.extensionOAuthRevision ?? 0n}
        projectSelected={projectScope.project !== undefined}
        projectReady={projectScope.ready}
        projectEnabled={selectedDetail.enabled && !projectScope.state?.disabledExtensionIds.includes(selectedDetail.id)}
        projectSupported={selectedDetail.owner.kind === "resource" && snapshot.resources.some(resource => resource.id === (selectedDetail.owner.kind === "resource" ? selectedDetail.owner.resourceId : "") && resource.targetId === undefined)}
        locale={locale}
        busy={mutationKey !== undefined || continuationLocksDetail}
        t={t}
        runAction={runAction}
        onEnabledChange={(enabled) => projectScope.ready && mutate(
          `extension-enabled:${selectedDetail.id}`,
          selectedDetail.id,
          async () => {
            try { await controller.setExtensionEnabled(selectedDetail.id, enabled, selectedDetail.revision, projectScope.project ? projectScope.state : undefined); }
            finally { projectScope.refresh(); }
          },
          enabled && !projectScope.project ? suggestionMutation("enable", selectedDetail) : undefined
        )}
        onSidebarChange={(visible) => mutate(`extension-sidebar:${selectedDetail.id}`, selectedDetail.id, () => controller.setExtensionSidebarVisible(selectedDetail.id, visible, selectedDetail.revision))}
        onRefreshUsage={retryDetail}
        onClearUsage={(generation) => mutate(`extension-usage-clear:${selectedDetail.id}`, selectedDetail.id,
          () => controller.clearExtensionUsage(selectedDetail.id, selectedDetail.revision, generation))}
        onSetup={() => setSetupOpen(true)}
        onNetworkChanged={async () => { await refreshSelected(selectedDetail.id); }}
        onUse={(command) => useCommand(selectedDetail, command)}
        onPackage={() => openPackage(selectedDetail)}
        onExport={() => setPackageExport(selectedDetail)}
        onRemove={() => setPackageRemoval(selectedDetail)}
        onOpenMainView={() => {
          openInspectorExtension(selectedDetail.id, undefined, inspectorLayoutOwner(controller.state.activeProfile));
        }}
        onOpenWindow={() => openInspectorExtension(selectedDetail.id, "window", inspectorLayoutOwner(controller.state.activeProfile))}
      />}
    </section>
    {selectedDetail?.installed && selectedDetail.settings && <Button tone="ghost" disabled={mutationKey !== undefined}
      onClick={() => setAuthorSettings({ extensionId: selectedDetail.id, owner: authorSettingsOwner })}>{t("extensions.authorSettings")}</Button>}
    <Modal open={authorSettings?.owner === authorSettingsOwner} title={t("extensions.authorSettings")} size="large"
      onClose={() => { setAuthorSettings(undefined); setRefreshRevision(value => value + 1); }}>
      {authorSettings?.owner === authorSettingsOwner && <div style={{ height: Math.max(360, selectedDetail?.settings?.height ?? 360) }}>
        <ExtensionMainViewPage controller={controller} extensionId={authorSettings.extensionId} t={t} settings embedded
          navigationOpen onOpenNavigation={() => undefined} onOpenIndependent={() => undefined}
          onOpenLibrary={() => setAuthorSettings(undefined)} />
      </div>}
    </Modal>
    <ExtensionSetupDialog
      extension={selectedDetail}
      open={setupOpen}
      busy={mutationKey !== undefined}
      t={t}
      onClose={() => setSetupOpen(false)}
      onBegin={() => selectedDetail !== undefined && mutateSetup(
        `extension-setup-begin:${selectedDetail.id}`,
        selectedDetail,
        () => controller.beginExtensionSetup(selectedDetail.id, selectedDetail.revision)
      )}
      onSubmit={(fieldId, value) => {
        if (selectedDetail?.setup.attemptId === undefined) return;
        mutateSetup(
          `extension-setup-field:${selectedDetail.id}:${fieldId}`,
          selectedDetail,
          () => controller.submitExtensionSetupInteraction(selectedDetail.id, selectedDetail.setup.attemptId!, fieldId, value, selectedDetail.revision)
        );
      }}
      onCredential={(fieldId, kind, secret) => {
        if (selectedDetail?.setup.attemptId === undefined) return;
        mutateSetup(
          `extension-setup-secret:${selectedDetail.id}:${fieldId}`,
          selectedDetail,
          () => controller.saveExtensionSetupCredential(selectedDetail.id, selectedDetail.setup.attemptId!, fieldId, kind, secret, selectedDetail.revision)
        );
      }}
      onComplete={() => {
        if (selectedDetail?.setup.attemptId === undefined) return;
        mutateSetup(
          `extension-setup-complete:${selectedDetail.id}`,
          selectedDetail,
          () => controller.completeExtensionSetup(selectedDetail.id, selectedDetail.setup.attemptId!, selectedDetail.revision)
        );
      }}
      onCancel={() => {
        if (selectedDetail?.setup.attemptId === undefined) return;
        mutateSetup(
          `extension-setup-cancel:${selectedDetail.id}`,
          selectedDetail,
          () => controller.cancelExtensionSetup(selectedDetail.id, selectedDetail.setup.attemptId!, selectedDetail.revision)
        );
      }}
      onRevoke={() => selectedDetail !== undefined && mutateSetup(
        `extension-setup-revoke:${selectedDetail.id}`,
        selectedDetail,
        () => controller.revokeExtensionSetup(selectedDetail.id, selectedDetail.revision)
      )}
    />
    <ExtensionPackageDialog
      controller={controller}
      backends={snapshot.backends}
      resources={snapshot.resources}
      intent={packageIntent}
      t={t}
      runAction={runAction}
      onClose={() => {
        packageContinuationExpected.current = undefined;
        setPackageIntent(undefined);
      }}
      onChanged={async (extensionId, preview) => {
        const expected = packageContinuationExpected.current;
        packageContinuationExpected.current = undefined;
        if (expected === undefined) await refreshSelected(extensionId);
        else {
          await controller.refresh().catch(() => undefined);
          await continuation.advanceAfterMutation(
            expected,
            { kind: "packageAdoption", preview },
            () => refreshSelected(extensionId)
          );
        }
      }}
    />
    <ExtensionPackageRemovalDialog
      controller={controller}
      extension={packageRemoval}
      t={t}
      runAction={runAction}
      onClose={() => setPackageRemoval(undefined)}
      onChanged={async () => {
        onSelect(undefined);
        setRefreshRevision((value) => value + 1);
      }}
    />
    <ExtensionPackageExportDialog
      controller={controller}
      extension={packageExport}
      t={t}
      runAction={runAction}
      onClose={() => setPackageExport(undefined)}
    />
    <ExtensionPackageBatchDialog
      controller={controller}
      resources={snapshot.resources}
      open={packageBatchOpen}
      t={t}
      runAction={runAction}
      onClose={() => setPackageBatchOpen(false)}
      onChanged={async () => {
        const current = selectedRef.current;
        if (current !== undefined) await refreshSelected(current).catch(() => undefined);
        else setRefreshRevision((value) => value + 1);
      }}
    />
    <ExtensionSourceDialog controller={controller} locale={locale} open={sourcesOpen} t={t} runAction={runAction} onClose={() => setSourcesOpen(false)} onCatalogChanged={() => setRefreshRevision((value) => value + 1)} />
  </div>;
}

function ExtensionSuggestionContinuation({ state, busy, canAct, t, onRetry, onCancel, onInstall, onEnable, onSetup, onContinue }: {
  readonly state: ExtensionSuggestionContinuationState;
  readonly busy: boolean;
  readonly canAct: boolean;
  readonly t: Translator;
  readonly onRetry: () => void;
  readonly onCancel: () => void;
  readonly onInstall: () => void;
  readonly onEnable: () => void;
  readonly onSetup: () => void;
  readonly onContinue: () => void;
}): JSX.Element | null {
  if (state.stage === "idle") return null;
  const message = state.stage === "install" ? t("extensions.recommendation.install")
    : state.stage === "enable" ? t("extensions.recommendation.enable")
      : state.stage === "setup" ? t("extensions.recommendation.setup")
        : state.stage === "ready" ? t("extensions.recommendation.ready")
          : state.stage === "expired" ? t("extensions.recommendation.changed")
            : state.stage === "error" ? state.error ?? t("extensions.error")
              : t("common.loading");
  const action = state.stage === "install" ? { label: t("extensions.package.install"), run: onInstall }
    : state.stage === "enable" ? { label: t("common.enable"), run: onEnable }
      : state.stage === "setup" ? { label: t("extensions.setup"), run: onSetup }
        : state.stage === "ready" ? { label: t("extensions.recommendation.continue"), run: onContinue }
          : undefined;
  const failed = state.stage === "error" || state.stage === "expired";
  return <section className={failed ? "extension-detail__error" : "extension-source-available"} aria-label={t("extensions.recommendation.title")}>
    {failed ? <AlertTriangle aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
    <div>
      <strong>{t("extensions.recommendation.title")}</strong>
      {state.pending !== undefined && <p>{state.pending.selectedLabel}</p>}
      <p role={failed ? "alert" : "status"}>{message}</p>
    </div>
    {state.stage === "error" && <Button disabled={busy} onClick={onRetry}><RefreshCcw aria-hidden="true" />{t("common.retry")}</Button>}
    {action !== undefined && <Button tone="primary" disabled={busy || !canAct || state.stage === "loading"} onClick={action.run}>{action.label}</Button>}
    {state.pending !== undefined && state.stage !== "expired" && <Button tone="ghost" disabled={busy || state.stage === "loading"} onClick={onCancel}>{t("common.cancel")}</Button>}
  </section>;
}

function ExtensionDetail({ controller, extension, oauthRevision, projectSelected, projectReady, projectEnabled, projectSupported, locale, busy, t, runAction, onEnabledChange, onSidebarChange, onRefreshUsage, onClearUsage, onSetup, onNetworkChanged, onUse, onPackage, onExport, onRemove, onOpenMainView, onOpenWindow }: {
  readonly controller: AppController;
  readonly extension: ExtensionCatalogEntryView;
  readonly oauthRevision: bigint;
  readonly projectSelected: boolean;
  readonly projectReady: boolean;
  readonly projectEnabled: boolean;
  readonly projectSupported: boolean;
  readonly locale: string;
  readonly busy: boolean;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onEnabledChange: (enabled: boolean) => void;
  readonly onSidebarChange: (visible: boolean) => void;
  readonly onRefreshUsage: () => void;
  readonly onClearUsage: (generation: bigint) => void;
  readonly onSetup: () => void;
  readonly onNetworkChanged: () => Promise<void>;
  readonly onUse: (command: ExtensionCatalogEntryView["commands"][number]) => void;
  readonly onPackage: () => void;
  readonly onExport: () => void;
  readonly onRemove: () => void;
  readonly onOpenMainView: () => void;
  readonly onOpenWindow: () => void;
}): JSX.Element {
  const sourceOwned = extension.owner.kind === "source";
  const effectiveEnabled = projectSelected ? projectReady ? projectEnabled : undefined : extension.enabled;
  return <article className="extension-detail">
    <header className="extension-detail__header"><span className="extension-detail__icon"><ExtensionArtwork extension={extension} /></span><div><p className="eyebrow">{extension.source === "local" ? t("extensions.local") : t("extensions.market")}{extension.marketCategory && " · " + extension.marketCategory}</p><h2>{extension.name}</h2><p>{extension.description || t("extensions.noDescription")}</p></div><Pill tone={sourceOwned ? extensionInstallTone(extension.installState) : effectiveEnabled ? "success" : "neutral"}>{sourceOwned ? extensionInstallLabel(extension.installState, t) : effectiveEnabled === undefined ? t("common.loading") : effectiveEnabled ? t("common.enabled") : t("common.disabled")}</Pill></header>
    {extension.error !== undefined && <p className="extension-detail__error" role="alert"><AlertTriangle aria-hidden="true" />{extension.error}</p>}
    <dl className="extension-detail__metadata"><div><dt>{t("extensions.version")}</dt><dd>{extension.version ?? t("common.unknown")}</dd></div><div><dt>{t("extensions.author")}</dt><dd>{extension.author ?? t("common.unknown")}</dd></div><div><dt>{t("common.state")}</dt><dd>{extensionInstallLabel(extension.installState, t)}</dd></div><div><dt>{t("extensions.owner")}</dt><dd>{extension.owner.kind === "resource" ? t("extensions.resourceOwner") : extension.owner.kind === "mcp" ? t("extensions.mcpOwner") : t("extensions.sourceOwner")}</dd></div></dl>
    {extension.usage && <ExtensionUsageSection key={`${extension.id}:${extension.revision}:${extension.usage.historyGeneration}`}
      usage={extension.usage} name={extension.name} locale={locale} busy={busy} t={t}
      onRefresh={onRefreshUsage} onClear={onClearUsage} />}
    {extension.mainView !== undefined && <section className="extension-main-view-actions"><LayoutDashboard aria-hidden="true" /><div><strong>{extension.mainView.title ?? t("extensions.mainView.title")}</strong><p>{extensionMainViewReady(extension) ? t("extensions.mainView.readyBody") : t("extensions.mainView.notReadyBody")}</p></div><Button tone="primary" disabled={busy || !extensionMainViewReady(extension)} onClick={onOpenMainView}>{t("extensions.mainView.open")}</Button><Button tone="ghost" disabled={busy || !extensionMainViewReady(extension)} onClick={onOpenWindow}><ExternalLink aria-hidden="true" />{t("extensions.mainView.openWindow")}</Button></section>}
    {extensionMainViewReady(extension) && <div className="extension-main-view-actions"><Button tone="ghost" disabled={busy} onClick={() => openInspectorExtension(extension.id, "sidebar", inspectorLayoutOwner(controller.state.activeProfile))}>{t("inspector.plugin.sidebar")}</Button><Button tone="ghost" disabled={busy} onClick={() => openInspectorExtension(extension.id, "reset", inspectorLayoutOwner(controller.state.activeProfile))}>{t("inspector.plugin.reset")}</Button></div>}
    {extension.library !== undefined && <ExtensionLibrarySection controller={controller} extension={extension} locale={locale} disabled={busy} t={t} />}
    {extension.owner.kind === "resource" && extension.installed && <ExtensionNetworkSection controller={controller} extension={extension} disabled={busy} t={t} onChanged={onNetworkChanged} />}
    {extension.owner.kind === "resource" && extension.installed && <ExtensionOAuthSection controller={controller} extension={extension} oauthRevision={oauthRevision} disabled={busy} t={t} onChanged={onNetworkChanged} />}
    {extension.owner.kind === "resource" && extension.installed && <ExtensionTasksSection key={JSON.stringify([extension.id, controller.state.activeProfile?.id, controller.state.activeProfile?.serverId,
      controller.state.connectionGeneration, controller.state.connectionState])} controller={controller} extension={extension} disabled={busy} t={t} runAction={runAction} />}
    {sourceOwned ? <section className="extension-source-available"><FolderPlus aria-hidden="true" /><div><strong>{t("extensions.sourceAvailable")}</strong><p>{t("extensions.sourceAvailableBody")}</p></div><Button tone="primary" disabled={busy} onClick={onPackage}><Download aria-hidden="true" />{t("extensions.package.install")}</Button></section> : <section className="extension-detail__settings" aria-label={t("extensions.configuration") }>
      <label><span><strong>{t(projectSelected ? "extensions.project.enabled" : "extensions.enabled")}</strong><small>{t(projectSelected ? !projectSupported ? "extensions.project.unsupported" : !extension.enabled ? "extensions.project.globallyDisabled" : "extensions.project.enabledBody" : "extensions.enabledBody")}</small></span><CheckboxControl checked={projectSelected ? projectReady && projectEnabled : extension.enabled} disabled={busy || projectSelected && (!projectReady || !projectSupported || !extension.enabled)} onChange={(event) => onEnabledChange(event.target.checked)} /></label>
      {extension.sidebarSupported && <label><span><strong>{t("extensions.showSidebar")}</strong><small>{t("extensions.showSidebarBody")}</small></span><CheckboxControl checked={extension.sidebarVisible} disabled={busy} onChange={(event) => onSidebarChange(event.target.checked)} /></label>}
      {extension.setup.state !== "notRequired" && <button type="button" disabled={busy} onClick={onSetup}><span><strong>{t("extensions.setup")}</strong><small>{extension.setup.error ?? extensionSetupLabel(extension.setup.state, t)}</small></span><Pill tone={extension.setup.state === "ready" ? "success" : extension.setup.state === "failed" ? "danger" : "warning"}>{extensionSetupLabel(extension.setup.state, t)}</Pill></button>}
    </section>}
    {extension.owner.kind === "resource" && <section className="extension-package-management">
      {extension.update !== undefined && <div className={cx("extension-package-update", extension.update.sourceReplacement && "is-replacement")}><RefreshCcw aria-hidden="true" /><span><strong>{extension.update.sourceReplacement ? t("extensions.package.replacementTitle") : t("extensions.install.updateAvailable")}</strong><small>{extension.version ?? t("common.unknown")} → {extension.update.availableVersion ?? t("common.unknown")}</small></span><Button tone={extension.update.sourceReplacement ? "danger" : "primary"} disabled={busy} onClick={onPackage}>{extension.update.sourceReplacement ? t("extensions.package.replace") : t("extensions.package.update")}</Button></div>}
      <Button tone="ghost" disabled={busy} onClick={onExport}><Download aria-hidden="true" />{t("extensions.export.open")}</Button>
      <Button tone="ghost" className="danger-text" disabled={busy} onClick={onRemove}><Trash2 aria-hidden="true" />{t("extensions.package.uninstall")}</Button>
    </section>}
    <ExtensionDetailSection title={t("extensions.commands")} empty={t("extensions.noCommands")} items={extension.commands.map((command) => <div className="extension-capability-row" key={`${command.sessionId}\u0000${command.name}`}><span><strong>/{command.name}</strong><small>{command.description}</small></span><Button tone="primary" disabled={busy || !extension.enabled || projectSelected && (!projectReady || !projectEnabled)} onClick={() => onUse(command)}><Play aria-hidden="true" />{extension.setup.state === "ready" || extension.setup.state === "notRequired" ? t("extensions.use") : t("extensions.configureToUse")}</Button></div>)} />
    <ExtensionDetailSection title={t("extensions.tools")} empty={t("extensions.noTools")} items={extension.tools.map((tool) => <div className="extension-capability-row" key={tool.name}><span><strong>{tool.name}</strong><small>{tool.description}</small></span>{tool.requiresPermission && <Pill tone="warning">{t("extensions.permissionRequired")}</Pill>}</div>)} />
    <ExtensionControlReview controller={controller} t={t} extension={extension} scope="settings"
      disabled={busy || projectSelected && (!projectReady || !projectEnabled)} refresh={onNetworkChanged} />
    <ExtensionHostSettings controller={controller} t={t} extension={extension}
      disabled={busy || projectSelected && (!projectReady || !projectEnabled)} />
    <ExtensionDetailSection title={t("extensions.permissions")} empty={t("extensions.noPermissions")} items={extension.permissions.map((permission) => <div className="extension-capability-row" key={permission.id}><span><strong>{permission.label}</strong><small>{permission.description}</small></span><Pill tone={permission.granted ? "success" : permission.required ? "warning" : "neutral"}>{permission.granted ? t("extensions.granted") : permission.required ? t("extensions.required") : t("extensions.optional")}</Pill></div>)} />
  </article>;
}

function ExtensionUsageSection({ usage, name, locale, busy, t, onRefresh, onClear }: {
  readonly usage: NonNullable<ExtensionCatalogEntryView["usage"]>;
  readonly name: string;
  readonly locale: string;
  readonly busy: boolean;
  readonly t: Translator;
  readonly onRefresh: () => void;
  readonly onClear: (generation: bigint) => void;
}): JSX.Element {
  const [confirm, setConfirm] = useState(false);
  const lastUsed = usage.lastUsedAt === undefined ? undefined : new Date(usage.lastUsedAt);
  return <section className="extension-detail__section" aria-label={t("extensions.usage.title")}>
    <h3>{t("extensions.usage.title")}</h3>
    <div>
      <div className="extension-capability-row"><span><strong>{t("extensions.usage.lastUsed")}</strong></span>
        {lastUsed === undefined ? <span>{t("extensions.usage.never")}</span>
          : <time dateTime={lastUsed.toISOString()}>{new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(lastUsed)}</time>}
      </div>
      <div className="extension-capability-row"><span><strong>{t("extensions.usage.callsLast7Days")}</strong></span>
        <span>{usage.callsLast7Days.toLocaleString(locale)}</span>
      </div>
      <div className="extension-capability-row">
        <Button tone="ghost" disabled={busy} onClick={onRefresh}><RefreshCcw aria-hidden="true" />{t("common.refresh")}</Button>
        <Button tone="ghost" className="danger-text" disabled={busy} onClick={() => setConfirm(true)}><Trash2 aria-hidden="true" />{t("extensions.usage.clear")}</Button>
      </div>
    </div>
    <Modal danger open={confirm} title={t("extensions.usage.confirmTitle", { name })} onClose={() => setConfirm(false)}>
      <p>{t("extensions.usage.confirmBody")}</p>
      <div className="modal__actions">
        <Button onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
        <Button tone="danger" disabled={busy} onClick={() => { setConfirm(false); onClear(usage.historyGeneration); }}>{t("extensions.usage.clear")}</Button>
      </div>
    </Modal>
  </section>;
}

function ExtensionDetailSection({ title, empty, items }: { readonly title: string; readonly empty: string; readonly items: readonly ReactNode[] }): JSX.Element {
  return <section className="extension-detail__section"><h3>{title}</h3>{items.length === 0 ? <p className="muted">{empty}</p> : <div>{items}</div>}</section>;
}

function ExtensionSetupDialog({ extension, open, busy, t, onClose, onBegin, onSubmit, onCredential, onComplete, onCancel, onRevoke }: {
  readonly extension?: ExtensionCatalogEntryView;
  readonly open: boolean;
  readonly busy: boolean;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onBegin: () => void;
  readonly onSubmit: (fieldId: string, value: string | boolean) => void;
  readonly onCredential: (fieldId: string, kind: "apiKey" | "oauth" | "headerSecret", secret: string) => void;
  readonly onComplete: () => void;
  readonly onCancel: () => void;
  readonly onRevoke: () => void;
}): JSX.Element {
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [credentialKinds, setCredentialKinds] = useState<Readonly<Record<string, "apiKey" | "oauth" | "headerSecret">>>({});
  useEffect(() => { setValues({}); setCredentialKinds({}); }, [extension?.id, extension?.setup.attemptId]);
  if (extension === undefined) return <></>;
  const setup = extension.setup;
  const startable = setup.state === "required" || setup.state === "cancelled" || setup.state === "failed";
  const complete = setup.fields.every((field) => !field.required || field.configured);
  return <Modal open={open} title={t("extensions.setupTitle", { name: extension.name })} description={t("extensions.setupBody")} size="medium" onClose={onClose}>
    <div className="extension-setup" aria-busy={busy}>
      <div className="extension-setup__state"><Pill tone={setup.state === "ready" ? "success" : setup.state === "failed" ? "danger" : setup.state === "cancelled" ? "neutral" : "warning"}>{extensionSetupLabel(setup.state, t)}</Pill>{setup.attemptId !== undefined && <span>{t("extensions.setupRevision", { revision: setup.revision.toString(10) })}</span>}</div>
      {setup.error !== undefined && <p className="extension-detail__error" role="alert"><AlertTriangle aria-hidden="true" />{setup.error}</p>}
      {startable && <div className="extension-setup__intro"><p>{t(setup.state === "failed" ? "extensions.setupFailedBody" : setup.state === "cancelled" ? "extensions.setupCancelledBody" : "extensions.setupRequiredBody")}</p><Button tone="primary" disabled={busy} onClick={onBegin}>{setup.state === "required" ? t("extensions.beginSetup") : t("common.retry")}</Button></div>}
      {setup.state === "inProgress" && <div className="extension-setup__fields">{setup.fields.map((field) => {
        const value = values[field.id] ?? "";
        if (field.selectedModel !== undefined) {
          const label = t("extensions.localEngineModel", { engine: field.id.slice("task-engine-model:".length) });
          return <div key={field.id} className="extension-setup__field"><label>
            <strong>{label}</strong>
            <small>{t(field.options.length ? "extensions.localModelNotice" : "extensions.noLocalModels")}</small>
            <SelectControl aria-label={label} value={field.selectedModel} disabled={busy || !field.options.length}
              onChange={event => onSubmit(field.id, event.target.value)}>
              <option value="">{t("extensions.noModelAccess")}</option>
              {field.options.map(option => <option value={option} key={option}>{option}</option>)}
            </SelectControl>
          </label></div>;
        }
        if (field.kind === "confirmation") return <label className="extension-setup__confirmation" key={field.id}><CheckboxControl checked={field.configured} disabled={busy} onChange={(event) => onSubmit(field.id, event.target.checked)} /><span><strong>{field.label}</strong><small>{field.description}</small></span></label>;
        const secret = field.kind === "secret" || field.kind === "oauth";
        const kind = field.kind === "oauth" ? "oauth" : credentialKinds[field.id] ?? "apiKey";
        return <div className="extension-setup__field" key={field.id}><label><span><strong>{field.label}</strong>{field.configured && <Pill tone="success">{t("extensions.configured")}</Pill>}</span><small>{field.description}</small>{field.options.length > 0
          ? <SelectControl value={value} disabled={busy} onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))}><option value="">{t("extensions.chooseValue")}</option>{field.options.map((option) => <option value={option} key={option}>{option}</option>)}</SelectControl>
          : <input type={secret ? "password" : "text"} autoComplete="off" value={value} disabled={busy} onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))} />}</label>{field.kind === "secret" && <SelectControl aria-label={t("extensions.credentialKind", { name: field.label })} value={kind} disabled={busy} onChange={(event) => setCredentialKinds((current) => ({ ...current, [field.id]: event.target.value as "apiKey" | "oauth" | "headerSecret" }))}><option value="apiKey">{t("extensions.apiKey")}</option><option value="headerSecret">{t("extensions.headerSecret")}</option><option value="oauth">{t("extensions.oauthToken")}</option></SelectControl>}<Button disabled={busy || value.trim() === ""} onClick={() => {
            if (!secret) {
              onSubmit(field.id, value);
              return;
            }
            setValues((current) => ({ ...current, [field.id]: "" }));
            onCredential(field.id, kind, value);
          }}>{t("common.save")}</Button></div>;
      })}</div>}
      {setup.state === "ready" && <div className="extension-setup__intro"><CheckCircle2 aria-hidden="true" /><div>
        <p>{t("extensions.setupReadyBody")}</p>
        {setup.fields.map(field => field.selectedModel !== undefined && <p key={field.id}>
          <strong>{t("extensions.localEngineModel", { engine: field.id.slice("task-engine-model:".length) })}</strong>{" "}
          {field.selectedModel || t("extensions.noModelAccess")}
        </p>)}
      </div></div>}
      <div className="modal__actions">
        <Button disabled={busy} onClick={onClose}>{t("common.close")}</Button>
        {setup.state === "inProgress" && <Button disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>}
        {setup.state === "inProgress" && <Button tone="primary" disabled={busy || !complete} onClick={onComplete}>{t("extensions.completeSetup")}</Button>}
        {setup.state === "ready" && <Button tone="danger" disabled={busy} onClick={onRevoke}>{t("extensions.revokeSetup")}</Button>}
      </div>
    </div>
  </Modal>;
}

function extensionFacetFilters(facet: ExtensionFacet): { readonly installed?: boolean; readonly source?: ExtensionCatalogEntryView["source"] } {
  if (facet === "installed") return { installed: true };
  if (facet === "local") return { source: "local" };
  if (facet === "market") return { source: "market" };
  return {};
}

function extensionEmptyBody(facet: ExtensionFacet, t: Translator): string {
  if (facet === "installed") return t("extensions.emptyInstalled");
  if (facet === "local") return t("extensions.emptyLocal");
  if (facet === "market") return t("extensions.emptyMarket");
  return t("extensions.emptyCatalog");
}

function extensionInstallTone(state: ExtensionCatalogEntryView["installState"]): "success" | "danger" | "warning" | "neutral" {
  if (state === "installed") return "success";
  if (state === "error") return "danger";
  if (state === "installing" || state === "updateAvailable") return "warning";
  return "neutral";
}

function extensionInstallLabel(state: ExtensionCatalogEntryView["installState"], t: Translator): string {
  return t(`extensions.install.${state}`);
}

function extensionSetupLabel(state: ExtensionCatalogEntryView["setup"]["state"], t: Translator): string {
  return t(`extensions.setup.${state}`);
}

function extensionErrorMessage(cause: unknown, t: Translator): string {
  return cause instanceof Error && cause.message.trim() !== "" ? cause.message : t("extensions.error");
}

function McpTools({ controller, backends, servers, t, runAction }: { readonly controller: AppController; readonly backends: AppSnapshot["backends"]; readonly servers: readonly McpServerView[]; readonly t: Translator; readonly runAction: RunAction }): JSX.Element {
  if (backends.length === 0 && servers.length === 0) return <EmptyState icon={<Boxes />} title={t("tools.mcpUnavailable")} body={t("tools.mcpUnavailableBody")} />;
  return <div className="mcp-overview"><section className="security-callout"><ShieldCheck aria-hidden="true" /><div><h2>{t("tools.secretRouting")}</h2><p>{t("tools.secretRoutingBody")}</p></div></section>{servers.length === 0 ? <p className="muted">{t("settings.noMcp")}</p> : <div className="settings-list">{servers.map((server) => <article key={server.id}><div><StatusDot state={server.state} label={server.state} /><span><strong>{server.name}</strong><small>{server.transport} · {server.endpoint || t("settings.managedLoopback")} · {t("settings.toolsGeneration", { tools: server.toolCount, generation: server.generation.toString() })}</small>{server.error !== undefined && <small className="danger-text">{server.error}</small>}</span></div><div><Pill tone={mcpServerTone(server.state)}>{server.state}</Pill><Button onClick={() => runAction(`restart-mcp:${server.id}`, () => controller.restartMcpServer(server.id))}><RefreshCcw aria-hidden="true" />{t("common.restart")}</Button></div></article>)}</div>}<h3 className="settings-subheading">{t("tools.mcpRuntimeBackends")}</h3>{backends.length === 0 ? <p className="muted">{t("tools.mcpUnavailableBody")}</p> : <div className="settings-list">{backends.map((backend) => <article key={backend.id}><div><StatusDot state={backend.health} label={backend.health} /><span><strong>{backend.name}</strong><small>tool.mcp · v{backend.version}</small></span></div><Pill tone={backend.health === "healthy" ? "success" : "warning"}>{backend.health}</Pill></article>)}</div>}<p className="muted">{t("tools.mcpGenerationHelp")}</p></div>;
}

export function mcpServerTone(state: McpServerView["state"]): "success" | "danger" | "warning" | "neutral" {
  if (state === "connected") return "success";
  if (state === "error") return "danger";
  if (state === "disabled") return "neutral";
  return "warning";
}

function ActivityTools({ activity, locale, t }: { readonly activity: readonly TimelineItemView[]; readonly locale: string; readonly t: Translator }): JSX.Element {
  if (activity.length === 0) return <EmptyState icon={<Wrench />} title={t("tools.noActivity")} body={t("tools.noActivityBody")} />;
  return <div className="activity-table" role="table" aria-label={t("tools.activity")}><div className="activity-table__head" role="row"><span>{t("timeline.tool")}</span><span>{t("common.input")}</span><span>{t("common.state")}</span><span>{t("common.time")}</span></div>{activity.map((item) => <div role="row" key={item.id}><span><Wrench aria-hidden="true" /><strong>{item.tool?.name}</strong></span><span>{item.tool?.input}</span><span><Pill tone={item.tool?.state === "failed" ? "danger" : item.tool?.state === "succeeded" ? "success" : "neutral"}>{item.tool?.state}</Pill></span><span>{formatRelativeTime(item.createdAt, locale)}</span></div>)}</div>;
}

export function normalizedBrowserCanvasPoint(rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }, clientX: number, clientY: number): { readonly x: number; readonly y: number } | undefined {
  if (![rect.left, rect.top, rect.width, rect.height, clientX, clientY].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return undefined;
  return {
    x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
  };
}

export function browserCommentTargetFromCanvas(
  canvas: { readonly width: number; readonly height: number },
  start: { readonly x: number; readonly y: number; readonly region: boolean },
  end: { readonly x: number; readonly y: number }
): BrowserCommentTargetView {
  const viewport = { width: Math.max(1, canvas.width), height: Math.max(1, canvas.height) };
  const point = { x: end.x * viewport.width, y: end.y * viewport.height };
  const moved = Math.hypot(end.x - start.x, end.y - start.y) >= 0.01;
  if (!start.region || !moved) return { kind: "element", point, viewport };
  const left = Math.min(start.x, end.x) * viewport.width;
  const top = Math.min(start.y, end.y) * viewport.height;
  return {
    kind: "region",
    point,
    viewport,
    region: {
      x: left,
      y: top,
      width: Math.abs(end.x - start.x) * viewport.width,
      height: Math.abs(end.y - start.y) * viewport.height
    }
  };
}

function drawBrowserCommentAnnotation(context: CanvasRenderingContext2D, placement: BrowserCommentPlacementView, scale: number): void {
  const markerRadius = 11 * scale;
  context.save();
  context.strokeStyle = "#ff9800";
  context.fillStyle = "rgba(255, 152, 0, 0.12)";
  context.lineWidth = 2 * scale;
  if (placement.pending && placement.region !== undefined) {
    context.fillRect(placement.region.x, placement.region.y, placement.region.width, placement.region.height);
    context.strokeRect(placement.region.x, placement.region.y, placement.region.width, placement.region.height);
  } else if (placement.pending && placement.textRegions !== undefined) {
    context.fillStyle = "rgba(255, 152, 0, 0.28)";
    for (const region of placement.textRegions) {
      context.fillRect(region.x, region.y, region.width, region.height);
    }
  }
  const x = placement.point.x;
  const y = placement.point.y;
  context.shadowColor = "rgba(0, 0, 0, 0.35)";
  context.shadowBlur = 4 * scale;
  context.shadowOffsetY = 1 * scale;
  context.beginPath();
  context.arc(x, y, markerRadius + 2 * scale, 0, Math.PI * 2);
  context.fillStyle = "#ffffff";
  context.fill();
  context.shadowColor = "transparent";
  context.beginPath();
  context.arc(x, y, markerRadius, 0, Math.PI * 2);
  context.fillStyle = "#ff9800";
  context.fill();
  context.fillStyle = "#0d0d0d";
  context.font = `600 ${12 * scale}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(String(placement.markerNumber), x, y);
  context.restore();
}

async function annotateBrowserScreenshotUrl(
  url: string,
  placements: readonly BrowserCommentPlacementView[]
): Promise<File> {
  const image = await loadBrowserScreenshotImage(url);
  const output = document.createElement("canvas");
  output.width = Math.max(1, image.naturalWidth);
  output.height = Math.max(1, image.naturalHeight);
  const context = output.getContext("2d");
  if (context === null) throw new Error("The Browser annotation canvas is unavailable.");
  context.drawImage(image, 0, 0, output.width, output.height);
  for (const placement of placements) {
    const scaleX = output.width / placement.viewport.width;
    const scaleY = output.height / placement.viewport.height;
    const scaledPlacement = scaleBrowserCommentPlacement(placement, output.width, output.height);
    drawBrowserCommentAnnotation(context, scaledPlacement, Math.min(scaleX, scaleY));
  }
  const markerNumber = placements.find((placement) => placement.pending)?.markerNumber ?? placements.at(-1)?.markerNumber ?? 1;
  return new File([await canvasPngBlob(output)], `browser-comment-${markerNumber}.png`, { type: "image/png", lastModified: Date.now() });
}

export function scaleBrowserCommentPlacement(
  placement: BrowserCommentPlacementView,
  width: number,
  height: number
): BrowserCommentPlacementView {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const scaleX = safeWidth / placement.viewport.width;
  const scaleY = safeHeight / placement.viewport.height;
  return {
    ...placement,
    point: { x: placement.point.x * scaleX, y: placement.point.y * scaleY },
    viewport: { width: safeWidth, height: safeHeight },
    ...(placement.region === undefined ? {} : { region: {
      x: placement.region.x * scaleX,
      y: placement.region.y * scaleY,
      width: placement.region.width * scaleX,
      height: placement.region.height * scaleY
    } }),
    ...(placement.textRegions === undefined ? {} : { textRegions: placement.textRegions.map((region) => ({
      x: region.x * scaleX,
      y: region.y * scaleY,
      width: region.width * scaleX,
      height: region.height * scaleY
    })) })
  };
}

function loadBrowserScreenshotImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The Browser screenshot could not be decoded."));
    image.src = url;
  });
}

function canvasPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (blob === null) reject(new Error("The Browser annotation could not be encoded."));
    else resolve(blob);
  }, "image/png"));
}

function normalizedAnnotationRegionStyle(region: { readonly startX: number; readonly startY: number; readonly endX: number; readonly endY: number }) {
  return {
    left: `${Math.min(region.startX, region.endX) * 100}%`,
    top: `${Math.min(region.startY, region.endY) * 100}%`,
    width: `${Math.abs(region.endX - region.startX) * 100}%`,
    height: `${Math.abs(region.endY - region.startY) * 100}%`
  };
}

function browserCommentRegionStyle(target: Extract<BrowserCommentTargetView, { readonly kind: "region" }>) {
  return {
    left: `${target.region.x / target.viewport.width * 100}%`,
    top: `${target.region.y / target.viewport.height * 100}%`,
    width: `${target.region.width / target.viewport.width * 100}%`,
    height: `${target.region.height / target.viewport.height * 100}%`
  };
}

function browserCommentTextRegionStyle(
  target: Extract<BrowserCommentTargetView, { readonly kind: "text" }>,
  region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
) {
  return {
    left: `${region.x / target.viewport.width * 100}%`,
    top: `${region.y / target.viewport.height * 100}%`,
    width: `${region.width / target.viewport.width * 100}%`,
    height: `${region.height / target.viewport.height * 100}%`
  };
}

function browserCommentMarkerStyle(target: BrowserCommentTargetView) {
  return {
    left: `${target.point.x / target.viewport.width * 100}%`,
    top: `${target.point.y / target.viewport.height * 100}%`
  };
}

function browserCommentPlacementRegionStyle(
  region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number }
) {
  return {
    left: `${region.x / viewport.width * 100}%`,
    top: `${region.y / viewport.height * 100}%`,
    width: `${region.width / viewport.width * 100}%`,
    height: `${region.height / viewport.height * 100}%`
  };
}

function browserCommentPlacementMarkerStyle(placement: BrowserCommentPlacementView) {
  return {
    left: `${placement.point.x / placement.viewport.width * 100}%`,
    top: `${placement.point.y / placement.viewport.height * 100}%`
  };
}

type BrowserNamedKeyView = "enter" | "tab" | "escape" | "backspace" | "delete" | "arrowUp" | "arrowDown" | "arrowLeft" | "arrowRight" | "home" | "end" | "pageUp" | "pageDown" | "space";
type LowercaseLetterOrDigit = Exclude<BrowserTakeoverKeyView, BrowserNamedKeyView>;
type BrowserDomKey = "Enter" | "Tab" | "Escape" | "Backspace" | "Delete" | "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End" | "PageUp" | "PageDown" | "Space" | LowercaseLetterOrDigit;

export function browserTakeoverKey(key: string, modifiers: { readonly ctrlKey?: boolean; readonly metaKey?: boolean; readonly altKey?: boolean; readonly shiftKey?: boolean } = {}): BrowserDomKey | undefined {
  void modifiers;
  if (key === " ") return "Space";
  if (/^[a-z0-9]$/iu.test(key)) return key.toLowerCase() as LowercaseLetterOrDigit;
  return ["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(key) ? key as BrowserDomKey : undefined;
}

export function browserTakeoverModifiers(modifiers: { readonly ctrlKey?: boolean; readonly metaKey?: boolean; readonly altKey?: boolean; readonly shiftKey?: boolean }): readonly BrowserTakeoverKeyModifierView[] {
  const result: BrowserTakeoverKeyModifierView[] = [];
  if (modifiers.altKey === true) result.push("alt");
  if (modifiers.ctrlKey === true) result.push("control");
  if (modifiers.metaKey === true) result.push("meta");
  if (modifiers.shiftKey === true) result.push("shift");
  return result;
}

export function clampBrowserScrollDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-10_000, Math.min(10_000, Math.trunc(value)));
}

function browserKeyView(key: BrowserDomKey): BrowserTakeoverKeyView {
  return ({
    Enter: "enter",
    Tab: "tab",
    Escape: "escape",
    Backspace: "backspace",
    Delete: "delete",
    ArrowUp: "arrowUp",
    ArrowDown: "arrowDown",
    ArrowLeft: "arrowLeft",
    ArrowRight: "arrowRight",
    Home: "home",
    End: "end",
    PageUp: "pageUp",
    PageDown: "pageDown",
    Space: "space"
  } as const)[key as Exclude<BrowserDomKey, LowercaseLetterOrDigit>] ?? key as BrowserTakeoverKeyView;
}

function safeExternalUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function formatBytes(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KiB`;
  if (value < 1_073_741_824) return `${(value / 1_048_576).toFixed(1)} MiB`;
  return `${(value / 1_073_741_824).toFixed(1)} GiB`;
}
