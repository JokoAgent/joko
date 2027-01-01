import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SelectedReply } from "./SelectionQuoteButton.js";
import type { ExtensionHostUiPosition, ExtensionRemoteStatusOwner, ExtensionTaskPage } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { InteractionView, ExtensionCatalogEntryView, ExtensionHostPresentation, ExtensionHostUiOpenView, ExtensionHostUiOptionView, ExtensionHostUiView, ExtensionLiveStatusView, SessionView } from "../model.js";
import { ExtensionControlReview, needsExtensionControlReview } from "./ExtensionControlReview.js";
import { ExtensionHostSettings } from "./ExtensionHostSettings.js";
import { ExtensionMessageActions, ExtensionReplyContext, useReplyActions } from "./ExtensionMessageActions.js";
import { ExtensionMainViewPage } from "./ExtensionMainViewPage.js";
import type { Translator } from "./types.js";
import { Button, Modal, Pill } from "./ui.js";
import "./extension-host-ui.css";

type Contribution = ExtensionHostUiView["contributions"][number];
type CatalogItem = ExtensionCatalogEntryView & { readonly hostUi: ExtensionHostUiView };
type Selection = {
  readonly owner: string;
  readonly extensionId: string;
  readonly revision: bigint;
  readonly contributionId: string;
  readonly statusSubscriptionId?: string;
  readonly document: Document;
  readonly presentation?: ExtensionHostPresentation;
  readonly selectedText?: string;
};
const PET_PLACEMENT = { kind: "composerPet" } as const;

const WaitingForApproval = createContext(false);
type PendingTool = { readonly owner: string; readonly id: string; readonly revision: bigint };
const HostUiContext = createContext<{
  readonly pending: readonly PendingTool[];
  readonly duringTool: <T>(id: string, revision: bigint, invoke: () => Promise<T>) => Promise<T>;
  readonly controller: AppController;
  readonly owner: string;
  readonly session?: SessionView;
  readonly remoteStatus?: ExtensionRemoteStatusOwner;
  readonly entries: readonly CatalogItem[];
  readonly review?: ExtensionCatalogEntryView;
  readonly selected?: Selection;
  readonly select: (next: Selection | undefined) => void;
  readonly runSelection: (entry: CatalogItem, control: Contribution, reply: SelectedReply) => void;
  readonly selecting: boolean;
} | undefined>(undefined);

export function useExtensionComposerScope() {
  const scope = useContext(HostUiContext);
  const call = scope?.controller.callExtensionComposer;
  return scope?.session && call ? { owner: scope.owner, entries: scope.entries, session: scope.session,
    call: (input: Parameters<typeof call>[0], signal: AbortSignal) =>
      scope.duringTool(input.extensionId, input.revision, () => call(input, signal)) } : undefined;
}

export function usePluginApprovalPending() { return useContext(WaitingForApproval); }

/** Unmounting the caller would cancel its own pending approval. Preserve just
 * this task's original composer until that decision, without keyboard access. */
export function ExtensionComposerLayer({ interaction, hidden, children }: {
  readonly interaction?: InteractionView;
  readonly hidden: boolean;
  readonly children: ReactNode;
}) {
  const scope = useContext(HostUiContext);
  const retained = useRef<{ request: string; plugin: PendingTool } | undefined>(undefined);
  const prompt = interaction?.kind === "permission" && interaction.id.startsWith("mcp-app-permission-")
    && !interaction.runId && scope?.session?.id === interaction.sessionId && scope.session.generation === interaction.generation
    ? interaction : undefined;
  const subject = prompt?.permissionSubject;
  const matches = (item: PendingTool) => item.owner === scope?.owner &&
    (subject?.kind === "mcp" && subject.serverId === item.id + "-runtime"
      || subject?.kind === "customTool" && subject.toolId.startsWith(item.id + "-runtime/"));
  const plugin = scope?.pending.find(matches);
  if (plugin && prompt) retained.current = { request: prompt.id, plugin };
  const last = retained.current;
  const waiting = !!(last && prompt && scope && last.request === prompt.id && last.plugin.owner === scope.owner
    && matches(last.plugin)
    && scope.entries.some(entry => entry.id === last.plugin.id && entry.revision === last.plugin.revision));
  if (!waiting) retained.current = undefined;
  if (interaction && !waiting) return null;
  return <WaitingForApproval.Provider value={waiting}>
    <div className="session-composer-layer" hidden={hidden || waiting} inert={waiting || hidden}>{children}</div>
  </WaitingForApproval.Provider>;
}

function pairedStatus(controller: AppController, session?: SessionView): ExtensionRemoteStatusOwner | undefined {
  const { activeProfile, snapshot } = controller.state;
  const peer = session?.remoteWorkspace;
  if (peer?.kind !== "device_peer" || peer.controllerDeviceId !== activeProfile?.deviceId
    || peer.targetDeviceId === peer.controllerDeviceId || session?.pairedWorkerOrigin || session?.derivationOrigin?.sideChat) return;
  const device = snapshot.devices.find(item => item.id === peer.targetDeviceId);
  const relation = snapshot.deviceControlRelations.find(item => item.controllerDeviceId === peer.controllerDeviceId
    && item.targetDeviceId === peer.targetDeviceId);
  if (!device || device.revoked || !device.remoteControlEnabled || device.presence !== "online"
    || device.kind !== "desktop" && device.kind !== "service" || !relation?.effective || !relation.inboundAllowed || !relation.outboundEnabled) return;
  return { controllerDeviceId: peer.controllerDeviceId, targetDeviceId: device.id,
    targetDeviceRevision: device.revision.toString(), relationRevision: relation.revision.toString() };
}

// Only the pane mounting both status slots consumes updates. Sidebar scopes
// may share the same task but must not keep the task visible to a plugin.
function useLiveStatus(controller: AppController, owner: string, session: SessionView | undefined,
  remoteStatus: ExtensionRemoteStatusOwner | undefined, entries: readonly CatalogItem[]) {
  const watches = session && controller.observeExtensionStatus ? entries.flatMap(({ id, revision, hostUi }) => {
    const ids = hostUi.contributions.filter(item => item.liveStatus).map(item => item.contributionId);
    return ids.length ? [{ input: { extensionId: id, revision, sessionId: session.id, generation: session.generation, remoteStatus }, ids }] : [];
  }) : [];
  const key = watches.length ? JSON.stringify([owner, watches.map(({ input, ids }) =>
    [input.extensionId, input.revision.toString(), ids])]) : undefined;
  const source = useRef({ controller, watches });
  source.current = { controller, watches };
  const [updates, setUpdates] = useState<{ key: string; results: ReadonlyMap<string, ExtensionLiveStatusView> }>();
  useEffect(() => {
    if (!key) { setUpdates(undefined); return; }
    let active: AbortController | undefined;
    const refresh = () => {
      active?.abort();
      setUpdates(undefined);
      if (document.visibilityState === "hidden") return;
      const { signal } = active = new AbortController();
      const { watches, controller } = source.current;
      for (const { input, ids } of watches) {
        const publish = (next?: ExtensionLiveStatusView) => {
          if (signal.aborted) return;
          setUpdates(previous => {
            const results = new Map(previous?.key === key ? previous.results : undefined);
            if (next) results.set(input.extensionId, next);
            else results.delete(input.extensionId);
            return { key, results };
          });
        };
        void (async () => {
          try {
            for await (const response of controller.observeExtensionStatus!(input, signal)) {
              if (signal.aborted || response.controls.length !== ids.length
                || !ids.every(id => response.controls.some(item => item.contributionId === id))) return;
              publish(response);
            }
          } catch { /* An expired lease hides its live controls until a new subscription. */ }
          finally { publish(); }
        })();
      }
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => { document.removeEventListener("visibilitychange", refresh); active?.abort(); };
  }, [key]);
  return entries.map(entry => {
    if (!entry.hostUi.contributions.some(item => item.liveStatus)) return entry;
    const result = updates && updates.key === key ? updates.results.get(entry.id) : undefined;
    const contributions = entry.hostUi.contributions.flatMap(item => {
      if (!item.liveStatus) return [item];
      const update = result?.controls.find(control => control.contributionId === item.contributionId);
      return result && update?.visible ? [{ ...item, title: update.title ?? item.title, disabled: update.disabled,
        statusSubscriptionId: result.subscriptionId }] : [];
    });
    return { ...entry, hostUi: { ...entry.hostUi, contributions } };
  });
}

export function ExtensionHostUiScope({ controller, session, enabled = true, statusBar, t, children }: {
  readonly controller: AppController;
  readonly session?: SessionView;
  readonly enabled?: boolean;
  readonly statusBar?: boolean;
  readonly t: Translator;
  readonly children: ReactNode;
}) {
  const { activeProfile, connectionGeneration, connectionState, snapshot, sessionAccess } = controller.state;
  const remoteStatus = pairedStatus(controller, session);
  const current = useRef(controller);
  current.current = controller;
  const active = enabled && sessionAccess?.role !== "guest" && !!activeProfile && connectionState === "connected"
    && !session?.archived && (!session?.remoteWorkspace || !!remoteStatus)
    && snapshot.extensions.some(entry => approvedHostUi(entry) || !!session && needsExtensionControlReview(entry));
  const owner = JSON.stringify([activeProfile?.id, activeProfile?.serverId, activeProfile?.deviceId, activeProfile?.origin,
    activeProfile?.endpointPublicKey, connectionGeneration, session?.id, session?.generation.toString(10), snapshot.extensionCatalogRevision.toString(10),
    remoteStatus]);
  const [verified, setVerified] = useState<{ owner: string; entries: readonly ExtensionCatalogEntryView[] }>();
  const [selected, select] = useState<Selection>();
  const [pending, setPending] = useState<readonly PendingTool[]>([]);
  const duringTool = async <T,>(id: string, revision: bigint, invoke: () => Promise<T>) => {
    const item = { owner, id, revision };
    setPending(list => [...list, item]);
    try { return await invoke(); }
    finally { setPending(list => list.filter(candidate => candidate !== item)); }
  };
  const sessionId = session?.id, generation = session?.generation;
  useEffect(() => {
    if (!active || !sessionId || generation === undefined) return;
    const abort = new AbortController();
    void current.current.listExtensions({
      sessionId, expectedSessionGeneration: generation, installed: true, signal: abort.signal
    }).then(catalog => {
      if (!abort.signal.aborted) setVerified({ owner, entries: catalog.extensions });
    }).catch(() => undefined);
    return () => abort.abort();
  }, [active, owner, sessionId, generation]);
  // Retire selection and in-flight reads on the same render that changes ownership.
  const candidates = !active ? [] : sessionId === undefined ? snapshot.extensions : verified?.owner === owner ? verified.entries : [];
  const approved = candidates.filter(approvedHostUi);
  const eligible: readonly CatalogItem[] = !remoteStatus ? approved : approved.flatMap(entry => {
    const contributions = entry.hostUi.contributions.filter(item => item.remoteSessions
      && (item.position === "statusbar" || item.position === "statusbar.trailing")
      && !item.dynamicItems && !item.options && !item.inline && !item.messageAccess);
    return contributions.length ? [{ ...entry, hostUi: { contributions } }] : [];
  });
  const entries = useLiveStatus(controller, owner, statusBar ? session : undefined, remoteStatus, eligible);
  const review = sessionId === undefined || remoteStatus ? undefined : candidates.find(needsExtensionControlReview);
  const selectedExtension = selected?.owner === owner
    ? entries.find(entry => entry.id === selected.extensionId && entry.revision === selected.revision) : undefined;
  const choice = selectedExtension?.hostUi.contributions.find(item => item.contributionId === selected?.contributionId
    && !item.disabled && item.statusSubscriptionId === selected.statusSubscriptionId);
  const selection = choice && selectedExtension ? selected : undefined;
  // Keep the action on the task, not the transient text toolbar. Scrolling
  // may dismiss the toolbar during a permission prompt or a slow invocation.
  const taskAction = useRef<{ controller: AbortController; owner: string; id: string; revision: bigint } | undefined>(undefined);
  const [selecting, setSelecting] = useState(false);
  const [failure, setFailure] = useState<{ owner: string; document: Document }>();
  const action = taskAction.current;
  const authorized = !!action && action.owner === owner && entries.some(entry => entry.id === action.id && entry.revision === action.revision);
  useEffect(() => {
    if (action && !authorized && action === taskAction.current) {
      action.controller.abort();
      taskAction.current = undefined;
      setSelecting(false);
    }
  }, [action, authorized]);
  useEffect(() => () => taskAction.current?.controller.abort(), []);
  const runSelection = async (entry: CatalogItem, control: Contribution, reply: SelectedReply) => {
    if (!session || !controller.runExtensionHostUi || taskAction.current) return;
    const abort = new AbortController();
    const { id, revision } = entry;
    taskAction.current = { controller: abort, owner, id, revision };
    setSelecting(true);
    setFailure(undefined);
    try {
      await duringTool(id, revision, () => controller.runExtensionHostUi!({
        sessionId: session.id, generation: session.generation, extensionId: id, revision, kind: "contribution",
        id: control.contributionId, selectedText: reply.text
      }, abort.signal));
      if (!abort.signal.aborted) reply.dismiss();
    } catch {
      if (!abort.signal.aborted) setFailure({ owner, document: reply.document });
    } finally {
      if (abort === taskAction.current?.controller && !abort.signal.aborted) {
        taskAction.current = undefined;
        setSelecting(false);
      }
    }
  };
  const close = () => select(undefined);
  useEffect(() => {
    if (!active || selected && !selection) select(undefined);
    if (!active || failure && failure.owner !== owner) setFailure(undefined);
  }, [active, owner, selected, selection, failure]);
  return <HostUiContext.Provider value={{ controller, owner, session, entries, review, remoteStatus, selected: selection, select, pending, duringTool,
    selecting, runSelection }}>
    {children}
    {active && failure?.owner === owner && createPortal(<div role="alert" className="extension-selection-error">
      {t("extensions.hostUi.actionFailed")} <Button tone="ghost" type="button" onClick={() => setFailure(undefined)}>{t("common.close")}</Button>
    </div>, failure.document.body)}
    {selection && choice && selectedExtension && !opensInline(choice) && <Modal open showClose title={choice.title} onClose={close}
      ownerDocument={selection.document}
      closeLabel={t("common.close")} size="large">
      <HostPage key={selection.contributionId} controller={controller} extension={selectedExtension} session={session} ownerDocument={selection.document}
        presentation={selection.presentation} selectedText={selection.selectedText}
        placement={{ kind: "contribution", id: selection.contributionId, ...(remoteStatus && { remoteStatus }),
          ...(choice.statusSubscriptionId && { statusSubscriptionId: choice.statusSubscriptionId }) }} dismiss={close} t={t} />
    </Modal>}
  </HostUiContext.Provider>;
}

function approvedHostUi(entry: ExtensionCatalogEntryView): entry is CatalogItem {
  return entry.hostUi !== undefined && entry.owner.kind === "resource" && entry.installed && entry.enabled
    && (entry.installState === "installed" || entry.installState === "updateAvailable") && entry.setup.state === "ready";
}

export function ExtensionSettingsSections({ t }: { t: Translator }) {
  const scope = useContext(HostUiContext);
  return scope?.entries.map(extension => <ExtensionHostSettings controller={scope.controller} key={extension.id} extension={extension} t={t} />);
}

export function ExtensionControlPrompt({ t }: { t: Translator }) {
  const scope = useContext(HostUiContext);
  return scope?.review && <ExtensionControlReview controller={scope.controller} t={t} extension={scope.review}
    proactive scope={scope.owner} disabled={scope.pending.length > 0} />;
}

export function ExtensionHostTaskPages({ t }: { readonly t: Translator }) {
  const scope = useContext(HostUiContext);
  if (!scope?.controller.listExtensionTaskPages || !scope.entries.some(entry => entry.hostUi.supportsTaskPages)) return null;
  return <PageList key={scope.owner} controller={scope.controller} entries={scope.entries} t={t} />;
}

function PageList({ controller, entries, t }: { readonly controller: AppController; readonly entries: readonly CatalogItem[]; readonly t: Translator }) {
  const active = useRef(controller);
  active.current = controller;
  const [pages, setPages] = useState<readonly ExtensionTaskPage[]>([]);
  const [selected, setSelected] = useState<{ pageId: string; document: Document }>();
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  const change = useRef<AbortController | undefined>(undefined);
  const lastRead = useRef<string | undefined>(undefined);
  useEffect(() => () => change.current?.abort(), []);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        if (document.visibilityState === "hidden") return;
        const next = await active.current.listExtensionTaskPages!(abort.signal);
        if (!abort.signal.aborted) {
          setPages(next);
          setSelected(previous => previous && next.some(page => page.pageId === previous.pageId && !page.archived) ? previous : undefined);
        }
      } catch {
        if (!abort.signal.aborted) { setPages([]); setSelected(undefined); }
      } finally { if (!abort.signal.aborted) timer = setTimeout(() => { void read(); }, 5000); }
    };
    void read();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [revision]);
  const update = (page: ExtensionTaskPage, action: "markRead" | boolean) => {
    if (!active.current.updateExtensionTaskPage || change.current) return;
    const abort = new AbortController();
    change.current = abort;
    setError(false);
    void active.current.updateExtensionTaskPage(page, action, abort.signal).catch(() => {
      if (!abort.signal.aborted) setError(true);
    }).finally(() => {
      if (!abort.signal.aborted) { change.current = undefined; refresh(value => value + 1); }
    });
  };
  const rows = pages.flatMap(page => {
    const extension = entries.find(entry => entry.id === page.extensionId && entry.revision === page.extensionRevision?.value && entry.hostUi.supportsTaskPages);
    return extension ? [{ extension, page }] : [];
  });
  if (!rows.length) return null;
  const chosen = rows.find(row => row.page.pageId === selected?.pageId && !row.page.archived);
  const close = () => setSelected(undefined);
  const phase = (value: string) => value === "running" ? t("session.running") : value === "needs-interaction" ? t("extensions.pages.waiting")
    : value === "completed" ? t("extensions.pages.completed") : value === "error" ? t("extensions.pages.error") : "";
  return <section className="sidebar-extension-shortcuts extension-task-pages" aria-label={t("extensions.pages.title")}>
    <h2>{t("extensions.pages.title")}</h2>
    {rows.filter(({ page }) => !page.archived || showArchived).map(({ extension, page }) =>
      <div key={page.pageId} className="extension-task-pages__row">
        <button type="button" disabled={page.archived} title={page.hoverText || extension.name}
          onClick={event => setSelected({ pageId: page.pageId, document: event.currentTarget.ownerDocument })}>
          <span>{page.unread && <span aria-label={t("extensions.pages.unread")}>● </span>}{page.title}</span>
          <small>{[extension.name, phase(page.phase), page.preview].filter(Boolean).join(" · ")}</small>
        </button>
        <Button type="button" tone="ghost" onClick={() => update(page, !page.archived)}>
          {t(page.archived ? "extensions.pages.restore" : "extensions.pages.archive")}
        </Button>
      </div>)}
    {rows.some(row => row.page.archived) && <button type="button" aria-expanded={showArchived}
      onClick={() => setShowArchived(value => !value)}>{t("extensions.pages.archived")}</button>}
    {error && <span role="alert">{t("extensions.hostUi.actionFailed")}</span>}
    {selected && chosen && <Modal open showClose title={chosen.page.title} size="large" closeLabel={t("common.close")}
      ownerDocument={selected.document} onClose={close}>
      <ExtensionMainViewPage key={selected.pageId} controller={controller} t={t} extensionId={chosen.extension.id}
        hostRevision={chosen.extension.revision} hostUi={{ kind: "page", id: selected.pageId }} ownerDocument={selected.document}
        embedded navigationOpen onOpenNavigation={close} onOpenIndependent={close} onDismissHostUi={close}
        onTaskPageReady={() => {
          const key = chosen.page.pageId + ":" + String(chosen.page.pageRevision?.value);
          if (chosen.page.unread && key !== lastRead.current && !change.current) {
            lastRead.current = key; update(chosen.page, "markRead");
          }
        }} />
    </Modal>}
  </section>;
}

function opensInline(item: Contribution): boolean {
  return item.inline || item.position === "sidebar.section" || item.position === "settings.section";
}

interface PlacementTarget { readonly role?: string; readonly tool?: string; readonly plugin?: string }
function matches(item: Contribution, target?: PlacementTarget) {
  const { match } = item;
  return (!match?.roles || !!target?.role && match.roles.includes(target.role))
    && (!match?.tools || !!target?.tool && match.tools.includes(target.tool))
    && (!match?.plugins || !!target?.plugin && match.plugins.includes(target.plugin));
}

export function ExtensionSelectionActions({ sessionId, acquire }: {
  readonly sessionId: string;
  readonly acquire: () => SelectedReply | undefined;
}) {
  const scope = useContext(HostUiContext);
  if (!scope?.session || scope.session.id !== sessionId) return null;
  return <>{scope.entries.flatMap(entry => entry.hostUi.contributions.map(control => {
    if (control.position !== "message.selection" || !matches(control, { role: "assistant" })
      || (control.invokesTool ? !scope.controller.runExtensionHostUi : !scope.controller.openExtensionHostUi)) return null;
    return <button key={JSON.stringify([scope.owner, entry.id, entry.revision.toString(), control.contributionId])}
      className="selection-quote-button" data-plugin-selection="" type="button" title={entry.name}
      disabled={scope.selecting} onMouseDown={event => event.preventDefault()} aria-haspopup={control.invokesTool ? undefined : "dialog"}
      onClick={() => {
        const reply = acquire();
        if (!reply || reply.document.visibilityState === "hidden") return;
        if (control.invokesTool) { scope.runSelection(entry, control, reply); return; }
        scope.select({ owner: scope.owner, extensionId: entry.id, revision: entry.revision, contributionId: control.contributionId,
          document: reply.document, selectedText: reply.text });
        reply.dismiss();
      }}>{control.title}</button>;
  }))}</>;
}

export function ExtensionReplyActions({ sessionId, ...props }: Omit<Parameters<typeof ExtensionMessageActions>[0], "owner"> & { readonly sessionId: string }) {
  const scope = useContext(HostUiContext);
  const owner = scope?.session?.id === sessionId && scope.entries.some(entry => entry.hostUi.contributions.some(control => control.messageAccess))
    ? scope.owner : undefined;
  return <ExtensionMessageActions {...props} owner={owner} />;
}

export function ExtensionHostUiSlot({ position, t, onInvoke, target, workingDir }: {
  readonly position: Exclude<ExtensionHostUiPosition, "message.selection">;
  readonly t: Translator;
  readonly onInvoke?: () => void;
  readonly target?: PlacementTarget;
  readonly workingDir?: string;
}) {
  const scope = useContext(HostUiContext);
  const reply = useContext(ExtensionReplyContext);
  if (!scope) return null;
  const { controller, entries, owner, session, selected, select } = scope;
  const controls = entries.flatMap(extension => extension.hostUi.contributions
    .filter(item => item.position === position && (!item.taskScoped || session) && matches(item, target)
      && (!item.messageAccess || reply && target?.role === "assistant"))
    .map(item => ({ extension, item })));
  if (!controls.length) return null;
  const selectedControl = controls.find(({ extension, item }) => selected?.extensionId === extension.id
    && selected.revision === extension.revision && selected.contributionId === item.contributionId);
  const activation = (extension: CatalogItem, item: Contribution, open: boolean, document: Document) => {
    onInvoke?.();
    select(open ? undefined : { owner, extensionId: extension.id, revision: extension.revision, contributionId: item.contributionId, document,
      statusSubscriptionId: item.statusSubscriptionId,
      ...(position === "workdir.menu" && item.taskScoped && extension.hostUi.contextEnabled && workingDir ? { presentation: { workingDir } } : {}) });
  };
  const tool = (extension: CatalogItem, item: Contribution) => session && controller.runExtensionHostUi &&
    <ToolControl key={JSON.stringify([owner, extension.id, item.contributionId, item.statusSubscriptionId])} controller={controller} t={t}
      extension={extension} item={item} session={session} onInvoke={onInvoke} />;
  if (position === "session.menu" || position === "message.menu" || position === "workdir.menu") return <>
    {controls.map(({ extension, item }) => item.invokesTool ? tool(extension, item) : <button key={`${extension.id}:${item.contributionId}`} type="button" role="menuitem"
      aria-haspopup="dialog" title={extension.name}
      onClick={event => activation(extension, item, false, event.currentTarget.ownerDocument)}>{item.title}</button>)}
  </>;
  return <div className="extension-host-slot" data-position={position}>
    <div className="extension-host-slot__controls">
      {controls.map(({ extension, item }) => {
        const key = `${extension.id}:${item.contributionId}`;
        if (item.status) return <Pill key={key} title={extension.name}>{item.title}</Pill>;
        if (item.invokesTool) return tool(extension, item);
        const open = selectedControl?.extension.id === extension.id && selectedControl.item.contributionId === item.contributionId;
        const inline = opensInline(item);
        return <Button key={key} tone="ghost" type="button" title={extension.name} disabled={item.disabled}
          aria-expanded={inline ? open : undefined} aria-haspopup={inline ? undefined : "dialog"}
          onClick={event => activation(extension, item, open, event.currentTarget.ownerDocument)}>
          <ControlTitle item={item} />
        </Button>;
      })}
    </div>
    {selected && selectedControl && opensInline(selectedControl.item) && <HostPage key={`${owner}:${selected.extensionId}:${selected.contributionId}`}
      controller={controller} extension={selectedControl.extension} session={session} ownerDocument={selected.document}
      placement={{ kind: "contribution", id: selectedControl.item.contributionId }} dismiss={() => select(undefined)} t={t} />}
  </div>;
}

function ControlTitle({ item }: { readonly item: Contribution }) {
  return <>{item.icon && <span aria-hidden="true">{item.icon}</span>}
    <span className={item.iconOnly ? "sr-only" : undefined}>{item.title}</span></>;
}

function ToolControl({ controller, extension, item, session, t, onInvoke }: {
  readonly controller: AppController; readonly extension: CatalogItem; readonly item: Contribution;
  readonly session: SessionView; readonly t: Translator; readonly onInvoke?: () => void;
}) {
  const scope = useContext(HostUiContext);
  const active = useRef(controller), running = useRef<AbortController | undefined>(undefined);
  active.current = controller;
  const [choices, setChoices] = useState<{ items: readonly ExtensionHostUiOptionView[]; selectionToken: string }>();
  const [error, setError] = useState(false), [busy, setBusy] = useState(false);
  const { id: extensionId, revision } = extension, { id: sessionId, generation } = session;
  const id = item.contributionId;
  const key = JSON.stringify([extensionId, revision.toString(), id]);
  const reply = useReplyActions(item.messageAccess ? key : undefined);
  useEffect(() => () => running.current?.abort(), []);
  useEffect(() => {
    if (!item.dynamicItems || busy) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        if (document.visibilityState === "hidden") return;
        const next = await active.current.runExtensionHostUi?.({ extensionId, revision, sessionId, generation, id,
          kind: "contribution", list: true }, abort.signal);
        if (!abort.signal.aborted) setChoices(next && "items" in next ? next : undefined);
      } catch { if (!abort.signal.aborted) setChoices(undefined); }
      finally { if (!abort.signal.aborted) timer = setTimeout(() => { void refresh(); }, 10_000); }
    };
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [busy, extensionId, generation, id, item.dynamicItems, revision, sessionId]);
  const invoke = async (value?: string, ownerDocument = document) => {
    const hidden = () => ownerDocument.visibilityState === "hidden";
    if (running.current || item.disabled || !controller.runExtensionHostUi || !scope || hidden()) return;
    const abort = new AbortController();
    running.current = abort; setBusy(true); setError(false);
    try {
      const message = reply && await reply.begin(key, item.messageAccess === "transform", abort);
      if (abort.signal.aborted || item.messageAccess && (!message || hidden())) return;
      const request = { extensionId, revision, sessionId, generation, id, kind: "contribution" as const, value,
        ...(item.statusSubscriptionId && { statusSubscriptionId: item.statusSubscriptionId }),
        ...(scope.remoteStatus && { remoteStatus: scope.remoteStatus }),
        selectionToken: choices?.selectionToken, ...(message && { message }) };
      let response = await scope.duringTool(extensionId, revision, () => controller.runExtensionHostUi!(request, abort.signal));
      while (reply && message && response && "message" in response && !abort.signal.aborted) {
        const display = response.message;
        reply.publish({ key, display, name: extension.name, renderView: (messageView, dismiss) =>
          <HostPage ownerDocument={ownerDocument} controller={controller} extension={extension} session={session}
            placement={{ kind: "contribution", id, messageView }} dismiss={dismiss} t={t} /> }, abort);
        if (!display.busy) break;
        do {
          await new Promise<void>(resolve => setTimeout(resolve, 750));
          if (abort.signal.aborted) return;
        } while (hidden());
        response = await controller.runExtensionHostUi({ ...request, message: { ...message, refreshVersion: display.version } }, abort.signal);
      }
      if (!abort.signal.aborted) onInvoke?.();
    } catch { if (!abort.signal.aborted) setError(true); }
    finally { running.current = undefined; setBusy(false); }
  };
  return <>
    {item.dynamicItems ? choices?.items.map(option =>
      <Button key={option.value} type="button" tone="ghost" title={extension.name} disabled={busy || option.disabled}
        onClick={() => { void invoke(option.value); }}>{option.title}</Button>)
      : item.options ? <select aria-label={item.title} disabled={busy} value="" onChange={event => { if (event.target.value) void invoke(event.target.value); }}>
        <option value="" disabled>{item.title}</option>{item.options.map(option =>
          <option key={option.value} value={option.value} disabled={option.disabled}>{option.title}</option>)}
      </select>
      : item.position.endsWith(".menu") ? <button type="button" role="menuitem" title={extension.name}
        disabled={busy} onClick={() => { void invoke(); }}>{item.title}</button>
      : <Button type="button" tone="ghost" title={item.iconOnly ? item.title : extension.name} disabled={busy || item.disabled}
        onClick={event => { void invoke(undefined, event.currentTarget.ownerDocument); }}><ControlTitle item={item} /></Button>}
    {error && <span role="alert">{t("extensions.hostUi.actionFailed")}</span>}
  </>;
}

export function ExtensionWorkspaceMenu({ children, t, workingDir }: { readonly children: ReactNode; readonly t: Translator; readonly workingDir?: string }) {
  const scope = useContext(HostUiContext);
  const menu = useRef<HTMLDetailsElement>(null);
  if (!workingDir || !scope?.session || !scope.entries.some(entry => entry.hostUi.contributions.some(item => item.position === "workdir.menu")))
    return <span>{children}</span>;
  const task = scope.session;
  const close = () => menu.current?.removeAttribute("open");
  return <details ref={menu} className="header-menu" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
    onKeyDown={event => { if (event.key === "Escape") { close(); menu.current?.querySelector("summary")?.focus(); } }}>
    <summary title={workingDir}>{children}</summary>
    <div role="menu" className="menu-popover">
      <button type="button" role="menuitem" onClick={() => { close(); scope.controller.navigate({ kind: "files", sessionId: task.id }); }}>
        {t("settings.shortcuts.items.open-file-browser.label")}
      </button>
      <ExtensionHostUiSlot position="workdir.menu" workingDir={workingDir} onInvoke={close} t={t} />
    </div>
  </details>;
}

export function ExtensionBodyDisplay({ children, t, presentation, disabled, plugin }: {
  readonly children: ReactNode; readonly t: Translator; readonly disabled?: boolean;
  readonly presentation: Exclude<ExtensionHostPresentation, { readonly workingDir: string }>; readonly plugin?: string;
}) {
  const scope = useContext(HostUiContext);
  const [picked, setPicked] = useState<{ key: string; document: Document }>();
  const isMessage = "message" in presentation;
  const position = isMessage ? "message.body" : "tool.body";
  const target = isMessage ? { role: presentation.message.role, plugin } : { tool: presentation.tool.name, plugin };
  const clientId = isMessage ? presentation.message.clientId : presentation.tool.clientId;
  const enabled = !!scope?.session && !disabled && scope.entries.length > 0;
  useEffect(() => { setPicked(undefined); }, [scope?.owner, enabled, clientId, position]);
  const choices = enabled ? scope.entries.flatMap(extension => extension.hostUi.contributions
    .filter(item => item.position === position && !item.status && !item.invokesTool && matches(item, target))
    .map(item => ({ extension, item, key: JSON.stringify([scope.owner, clientId, extension.id, extension.revision.toString(), item.contributionId]) }))) : [];
  const active = choices.find(choice => choice.key === picked?.key);
  // Keep the original body in the same React slot as display choices arrive
  // or are withdrawn. Remounting it would discard a native text selection.
  return <>
    {choices.length > 0 && <select className="extension-host-display" aria-label={t("extensions.hostUi.display")} value={active?.key ?? ""}
      onChange={event => setPicked(event.target.value ? { key: event.target.value, document: event.currentTarget.ownerDocument } : undefined)}>
      <option value="">{t("extensions.hostUi.original")}</option>
      {choices.map(({ extension, item, key }) => <option key={key} value={key}>{item.title} · {extension.name}</option>)}
    </select>}
    {active && picked && scope?.session ? <HostPage key={active.key} ownerDocument={picked.document} placement={{ kind: "contribution", id: active.item.contributionId }}
      controller={scope.controller} extension={active.extension} session={scope.session} presentation={presentation} dismiss={() => setPicked(undefined)} t={t} />
      : children}
  </>;
}

function HostPage({ controller, extension, session, ownerDocument, placement, presentation, selectedText, dismiss, t }: {
  readonly controller: AppController;
  readonly extension: CatalogItem;
  readonly session?: SessionView;
  readonly ownerDocument: Document;
  readonly placement: ExtensionHostUiOpenView;
  readonly presentation?: ExtensionHostPresentation;
  readonly selectedText?: string;
  readonly dismiss: () => void;
  readonly t: Translator;
}) {
  return <ExtensionMainViewPage controller={controller} extensionId={extension.id} hostRevision={extension.revision} hostUi={placement}
    hostPresentation={presentation} selectedText={selectedText}
    taskSessionId={session?.id} hostUiSessionGeneration={session?.generation} ownerDocument={ownerDocument}
    t={t} embedded navigationOpen onOpenNavigation={dismiss} onOpenIndependent={dismiss} onDismissHostUi={dismiss} />;
}

export function ExtensionComposerPet({ t }: { readonly t: Translator }) {
  const scope = useContext(HostUiContext);
  const extension = scope?.entries.find(entry => entry.hostUi.composerPet !== undefined);
  if (!scope?.session || !extension?.hostUi.composerPet) return null;
  return <ComposerPet key={`${scope.owner}:${extension.id}:${extension.revision}`}
    controller={scope.controller} extension={extension} pet={extension.hostUi.composerPet} session={scope.session} t={t} />;
}

function ComposerPet({ controller, extension, pet, session, t }: {
  readonly controller: AppController;
  readonly extension: CatalogItem;
  readonly pet: NonNullable<ExtensionHostUiView["composerPet"]>;
  readonly session: SessionView;
  readonly t: Translator;
}) {
  const [ready, setReady] = useState(false);
  const [menu, setMenu] = useState(false);
  const [ratio, setRatio] = useState(0.28);
  const [signal, setSignal] = useState<{ kind: "tap" | "menu"; itemId?: string }>();
  const press = useRef<{ pointerId: number; x: number; original: number; moved: boolean } | undefined>(undefined);
  const [petRoot, setPetRoot] = useState<HTMLDivElement | null>(null);
  const activity = session.state === "waiting" ? "waiting" : session.state === "error" ? "failed"
    : session.state === "running" || session.state === "retrying" ? "running" : "idle";
  const hitArea = pet.hitArea.length ? `polygon(${pet.hitArea.map(point => `${point.x}px ${point.y}px`).join(",")})` : undefined;
  const style = {
    "--pet-width": `${pet.width}px`, "--pet-height": `${pet.height}px`, "--pet-overhang": `${pet.overhang}px`,
    left: `calc(${ratio * 100}% - ${ratio * pet.width}px)`
  } as CSSProperties;
  return <div className="extension-host-pet" ref={setPetRoot} style={style}>
    {petRoot && <ExtensionMainViewPage controller={controller} extensionId={extension.id} hostRevision={extension.revision} hostUi={PET_PLACEMENT}
      taskSessionId={session.id} hostUiSessionGeneration={session.generation}
      t={t} ownerDocument={petRoot.ownerDocument} embedded navigationOpen onOpenNavigation={() => undefined} onOpenIndependent={() => undefined}
      petActivity={activity} petEvent={signal} onPetReady={setReady} />}
    {ready && <button className="extension-host-pet__target" type="button" aria-label={pet.title}
      aria-haspopup={pet.menu.length ? "dialog" : undefined} style={{ clipPath: hitArea }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        press.current = { pointerId: event.pointerId, x: event.clientX, original: ratio, moved: false };
      }}
      onPointerMove={event => {
        const start = press.current;
        if (!start || start.pointerId !== event.pointerId || !petRoot?.parentElement) return;
        const shift = event.clientX - start.x;
        if (Math.abs(shift) > 4) start.moved = true;
        if (!start.moved) return;
        const space = Math.max(1, petRoot.parentElement.clientWidth - pet.width);
        setRatio(Math.min(1, Math.max(0, start.original + shift / space)));
      }}
      onPointerCancel={() => { press.current = undefined; }}
      onClick={event => {
        const moved = press.current?.moved;
        press.current = undefined;
        if (moved && event.detail !== 0) return;
        if (event.detail === 0 && pet.menu.length) setMenu(true);
        else setSignal({ kind: "tap" });
      }}
      onContextMenu={event => { if (pet.menu.length) { event.preventDefault(); setMenu(true); } }}
    />}
    {ready && menu && <Modal open showClose title={pet.title} closeLabel={t("common.close")} onClose={() => setMenu(false)}
      ownerDocument={petRoot?.ownerDocument} size="small">
      <div className="extension-host-slot__controls">
        {pet.menu.map(item => <Button key={item.itemId} type="button" onClick={() => {
          setSignal({ kind: "menu", itemId: item.itemId });
          setMenu(false);
        }}>{item.title}</Button>)}
      </div>
    </Modal>}
  </div>;
}
