import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ExtensionHostUiPosition } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView, ExtensionHostUiOpenView, ExtensionHostUiOptionView, ExtensionHostUiView, SessionView } from "../model.js";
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
  readonly document: Document;
};
const PET_PLACEMENT = { kind: "composerPet" } as const;

const HostUiContext = createContext<{
  readonly controller: AppController;
  readonly owner: string;
  readonly session?: SessionView;
  readonly entries: readonly CatalogItem[];
  readonly selected?: Selection;
  readonly select: (next: Selection | undefined) => void;
} | undefined>(undefined);

export function ExtensionHostUiScope({ controller, session, enabled = true, t, children }: {
  readonly controller: AppController;
  readonly session?: SessionView;
  readonly enabled?: boolean;
  readonly t: Translator;
  readonly children: ReactNode;
}) {
  const { activeProfile, connectionGeneration, connectionState, snapshot, sessionAccess } = controller.state;
  const current = useRef(controller);
  current.current = controller;
  const active = enabled && sessionAccess?.role !== "guest" && !!activeProfile && connectionState === "connected"
    && !session?.archived && !session?.remoteWorkspace && snapshot.extensions.some(approvedHostUi);
  const owner = JSON.stringify([activeProfile?.id, activeProfile?.serverId, activeProfile?.deviceId, activeProfile?.origin,
    activeProfile?.endpointPublicKey, connectionGeneration, session?.id, session?.generation.toString(10), snapshot.extensionCatalogRevision.toString(10)]);
  const [verified, setVerified] = useState<{ owner: string; entries: readonly CatalogItem[] }>();
  const [selected, select] = useState<Selection>();
  const sessionId = session?.id;
  useEffect(() => {
    if (!active || !sessionId) return;
    const abort = new AbortController();
    void current.current.listExtensions({ sessionId, installed: true, signal: abort.signal }).then(catalog => {
      if (!abort.signal.aborted) setVerified({ owner, entries: catalog.extensions.filter(approvedHostUi) });
    }).catch(() => undefined);
    return () => abort.abort();
  }, [active, owner, sessionId]);
  // Retire selection and in-flight reads on the same render that changes ownership.
  const entries = !active ? [] : sessionId === undefined ? snapshot.extensions.filter(approvedHostUi)
    : verified?.owner === owner ? verified.entries : [];
  const selectedExtension = selected?.owner === owner
    ? entries.find(entry => entry.id === selected.extensionId && entry.revision === selected.revision) : undefined;
  const choice = selectedExtension?.hostUi.contributions.find(item => item.contributionId === selected?.contributionId);
  const selection = choice && selectedExtension ? selected : undefined;
  const close = () => select(undefined);
  useEffect(() => {
    if (!active || selected && selected.owner !== owner) select(undefined);
  }, [active, owner, selected]);
  return <HostUiContext.Provider value={{ controller, owner, session, entries, selected: selection, select }}>
    {children}
    {selection && choice && selectedExtension && !opensInline(choice) && <Modal open showClose title={choice.title} onClose={close}
      ownerDocument={selection.document}
      closeLabel={t("common.close")} size="large">
      <HostPage key={selection.contributionId} controller={controller} extension={selectedExtension} session={session} ownerDocument={selection.document}
        placement={{ kind: "contribution", id: selection.contributionId }} dismiss={close} t={t} />
    </Modal>}
  </HostUiContext.Provider>;
}

function approvedHostUi(entry: ExtensionCatalogEntryView): entry is CatalogItem {
  return entry.hostUi !== undefined && entry.owner.kind === "resource" && entry.installed && entry.enabled
    && (entry.installState === "installed" || entry.installState === "updateAvailable") && entry.setup.state === "ready";
}

function opensInline(item: Contribution): boolean {
  return item.inline || item.position === "sidebar.section" || item.position === "settings.section";
}

export function ExtensionHostUiSlot({ position, t, onInvoke }: {
  readonly position: ExtensionHostUiPosition;
  readonly t: Translator;
  readonly onInvoke?: () => void;
}) {
  const scope = useContext(HostUiContext);
  if (!scope) return null;
  const { controller, entries, owner, session, selected, select } = scope;
  const controls = entries.flatMap(extension => extension.hostUi.contributions
    .filter(item => item.position === position && (!item.taskScoped || session))
    .map(item => ({ extension, item })));
  if (!controls.length) return null;
  const selectedControl = controls.find(({ extension, item }) => selected?.extensionId === extension.id
    && selected.revision === extension.revision && selected.contributionId === item.contributionId);
  const activation = (extension: CatalogItem, item: Contribution, open: boolean, document: Document) => {
    onInvoke?.();
    select(open ? undefined : { owner, extensionId: extension.id, revision: extension.revision, contributionId: item.contributionId, document });
  };
  const tool = (extension: CatalogItem, item: Contribution) => session && controller.runExtensionHostUi &&
    <ToolControl key={JSON.stringify([owner, extension.id, item.contributionId])} controller={controller} t={t}
      extension={extension} item={item} session={session} onInvoke={onInvoke} />;
  if (position === "session.menu") return <>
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
        return <Button key={key} tone="ghost" type="button" title={extension.name}
          aria-expanded={inline ? open : undefined} aria-haspopup={inline ? undefined : "dialog"}
          onClick={event => activation(extension, item, open, event.currentTarget.ownerDocument)}>
          {item.title}
        </Button>;
      })}
    </div>
    {selected && selectedControl && opensInline(selectedControl.item) && <HostPage key={`${owner}:${selected.extensionId}:${selected.contributionId}`}
      controller={controller} extension={selectedControl.extension} session={session} ownerDocument={selected.document}
      placement={{ kind: "contribution", id: selectedControl.item.contributionId }} dismiss={() => select(undefined)} t={t} />}
  </div>;
}

function ToolControl({ controller, extension, item, session, t, onInvoke }: {
  readonly controller: AppController; readonly extension: CatalogItem; readonly item: Contribution;
  readonly session: SessionView; readonly t: Translator; readonly onInvoke?: () => void;
}) {
  const active = useRef(controller), running = useRef<AbortController | undefined>(undefined);
  active.current = controller;
  const [choices, setChoices] = useState<{ items: readonly ExtensionHostUiOptionView[]; selectionToken: string }>();
  const [error, setError] = useState(false), [busy, setBusy] = useState(false);
  const { id: extensionId, revision } = extension, { id: sessionId, generation } = session;
  const id = item.contributionId;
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
        if (!abort.signal.aborted) setChoices(next);
      } catch { if (!abort.signal.aborted) setChoices(undefined); }
      finally { if (!abort.signal.aborted) timer = setTimeout(() => { void refresh(); }, 10_000); }
    };
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [busy, extensionId, generation, id, item.dynamicItems, revision, sessionId]);
  const invoke = async (value?: string) => {
    if (running.current || !controller.runExtensionHostUi || document.visibilityState === "hidden") return;
    const abort = new AbortController();
    running.current = abort; setBusy(true); setError(false);
    try {
      await controller.runExtensionHostUi({ extensionId, revision, sessionId, generation, id, kind: "contribution", value,
        selectionToken: choices?.selectionToken }, abort.signal);
      if (!abort.signal.aborted) onInvoke?.();
    } catch { if (!abort.signal.aborted) setError(true); }
    finally { running.current = undefined; if (!abort.signal.aborted) setBusy(false); }
  };
  return <>
    {item.dynamicItems ? choices?.items.map(option =>
      <Button key={option.value} type="button" tone="ghost" title={extension.name} disabled={busy || option.disabled}
        onClick={() => { void invoke(option.value); }}>{option.title}</Button>)
      : item.options ? <select aria-label={item.title} disabled={busy} value="" onChange={event => { if (event.target.value) void invoke(event.target.value); }}>
        <option value="" disabled>{item.title}</option>{item.options.map(option =>
          <option key={option.value} value={option.value} disabled={option.disabled}>{option.title}</option>)}
      </select>
      : item.position === "session.menu" ? <button type="button" role="menuitem" title={extension.name}
        disabled={busy} onClick={() => { void invoke(); }}>{item.title}</button>
      : <Button type="button" tone="ghost" title={extension.name} disabled={busy} onClick={() => { void invoke(); }}>{item.title}</Button>}
    {error && <span role="alert">{t("extensions.hostUi.actionFailed")}</span>}
  </>;
}

function HostPage({ controller, extension, session, ownerDocument, placement, dismiss, t }: {
  readonly controller: AppController;
  readonly extension: CatalogItem;
  readonly session?: SessionView;
  readonly ownerDocument: Document;
  readonly placement: ExtensionHostUiOpenView;
  readonly dismiss: () => void;
  readonly t: Translator;
}) {
  return <ExtensionMainViewPage controller={controller} extensionId={extension.id} hostRevision={extension.revision} hostUi={placement}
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
