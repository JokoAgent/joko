import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { mergeExtensionCardFormValues, omitExtensionCardFormPreview, readExtensionCardForm, readExtensionCardFormChange, extensionCardFormValuesToEntries,
  readMailCard, trackExtensionCardFormDelivery, releaseExtensionCardFormDelivery, type ExtensionCard as Card, type MailCardData } from "@joko/contracts";
import { ExtensionAuthorizationPhase, EXTENSION_OAUTH_CARD_ACTION, encodeModelSpeed, readExtensionCardModelPickers, selectableTaskModelGroupConfig,
  type AppDefaultModelRouteValue, type ExtensionCardModelPicker, type TaskModelGroupConfig } from "@joko/contracts";
import {
  taskLinkSourceProfileId, type ExtensionCardSessionTarget,
  EXTENSION_CARD_PENDING_LABEL_ATTR, EXTENSION_CARD_PENDING_LEGACY_MS, extensionCardPendingFromProto, extensionCardPendingNotice,
  isExtensionCardPendingLocking, normalizeExtensionCardPendingLabel, resolveExtensionCardBusy, shouldReleaseExtensionCardLocalClick,
  type ExtensionCardBusyState, type ExtensionCardLocalClick, type ExtensionCardPendingView,
  resolveExtensionCardMedia, extensionCardPosterMedia, extensionCardInlineImages, mailPreviewImages,
} from "@joko/contracts";
import type { AppController } from "../controller.js";
import { openSessionWindowFallback } from "../session-window-navigation.js";
import type { AppSnapshot, CodeHostPullRequestView, ExtensionCardApi, ModelView } from "../model.js";
import { modelPreferenceOwnerId } from "../model-picker-preferences.js";
import { isRoutableConversationModel } from "../model-capabilities.js";
import type { TaskModelGroupsApi } from "../provider-group-settings.js";
import { dialogueBackends, resolveNewSessionExecutionOptions } from "./new-session-options.js";
import { ModelPicker } from "./ModelPicker.js";
import type { Translator } from "./types.js";
import { Button, Modal, Spinner } from "./ui.js";
import { ExtensionCardForm } from "./ExtensionCardForm.js";
import "./extension-card.css";
import { ExtensionMailLinkContext } from "./ExtensionMailReader.js";
import { extensionCardHeightKey, observeExtensionCardHeight, readExtensionCardHeight } from "./extension-card-height.js";
import { ExtensionCardAudioHost } from "./extension-card-audio.js";
import { applyExtensionCardBusyVisual, updateExtensionCardDocument } from "./extension-card-document.js";
import { bindMailSendCountdown } from "./extension-card-mail-countdown.js";
import { extensionCardSessionTarget, hydrateExtensionCardSlots, isExtensionCardCopyLinkAllowed } from "./extension-card-pr-slots.js";
import { ExtensionCardMediaPreview } from "./ExtensionCardMediaPreview.js";
import { extensionCardGalleryImages, type ExtensionCardGalleryImage } from "./extension-card-gallery.js";

interface Actions { readonly ownerKey: string; readonly heightOwner?: string; readonly readOnly: boolean; readonly bind?: () => ExtensionCardApi | undefined; readonly openLink?: (url: string) => Promise<void>; readonly gallery?: () => readonly ExtensionCardGalleryImage[];
  readonly modelOwnerId?: string; readonly models?: (groupFallback?: boolean) => readonly ModelView[]; readonly taskModels?: () => TaskModelGroupsApi | undefined;
  readonly archiveSession?: (sessionId: string) => Promise<void>; readonly openSession?: (target: ExtensionCardSessionTarget, separate: boolean, signal: AbortSignal) => Promise<void> }
interface SessionPrState { readonly pullRequests: readonly CodeHostPullRequestView[]; readonly archivable: boolean }
const Context = createContext<Actions>({ ownerKey: "", readOnly: true });
const SessionPrContext = createContext<ReadonlyMap<string, SessionPrState>>(new Map());
const EMPTY_PULL_REQUESTS: readonly CodeHostPullRequestView[] = [];
function ownerFor(controller: AppController): string {
  return JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.activeProfile?.origin,
    controller.state.connectionGeneration, controller.state.connectionState, controller.state.navigationRevision, controller.state.route]);
}
function cardModels(snapshot: AppSnapshot, groupFallback = false): ModelView[] {
  return dialogueBackends(snapshot.backends, snapshot.settings.backendSettings).flatMap(backend => {
    const options = resolveNewSessionExecutionOptions(backend, snapshot.models, "");
    if (!options.modelSwitchSupported) return [];
    const providers = new Set(snapshot.providers.filter(provider => provider.backendId === backend.id && provider.routingEnabled !== false
      && (provider.authenticationState === "authenticated" || provider.authenticationState === "notRequired")).map(provider => provider.id));
    const models = groupFallback ? snapshot.models.filter(model => model.backendId === backend.id && isRoutableConversationModel(model)) : options.availableModels;
    return models.filter(model => providers.has(model.providerId)).map(model => ({ ...model,
      efforts: options.effortSupported ? model.efforts : [], supportsFast: options.fastModeSupported && model.supportsFast,
      supportsUltrafast: options.fastModeSupported && model.supportsUltrafast === true }));
  });
}
export function ExtensionCardTimelineProvider({ controller, readOnly = false, cards, children }: {
  readonly controller: AppController; readonly readOnly?: boolean; readonly cards?: readonly Card[]; readonly children: ReactNode;
}) {
  const current = useRef(controller); current.current = controller;
  const previewMail = useContext(ExtensionMailLinkContext);
  const previewCurrent = useRef(previewMail); previewCurrent.current = previewMail;
  const galleryImages = useMemo(() => extensionCardGalleryImages(cards ?? []), [cards]);
  const galleryCurrent = useRef(galleryImages); galleryCurrent.current = galleryImages;
  const ownerKey = ownerFor(controller), restricted = readOnly || controller.state.sessionAccess?.role === "guest";
  const sessions = controller.state.snapshot?.sessions;
  const sessionPrs = useMemo(() => {
    const map = new Map<string, SessionPrState>();
    for (const session of sessions ?? []) {
      map.set(session.id, {
        pullRequests: session.codeHostPullRequests ?? [],
        archivable: !restricted && !session.archived && !session.hidden && !session.partnerSnoozeAllowed,
      });
    }
    return map;
  }, [sessions, restricted]);
  const profile = controller.state.activeProfile;
  const heightOwner = !restricted && profile ? JSON.stringify([profile.id, profile.serverId, profile.origin]) : undefined;
  const actions = useMemo<Actions>(() => ({ ownerKey, readOnly: restricted, heightOwner,
    gallery: () => galleryCurrent.current,
    modelOwnerId: modelPreferenceOwnerId(current.current.state.activeProfile?.serverId),
    models: groupFallback => !restricted && ownerFor(current.current) === ownerKey && current.current.state.connectionState === "connected" ? cardModels(current.current.state.snapshot, groupFallback) : [],
    taskModels: () => !restricted && ownerFor(current.current) === ownerKey && current.current.state.connectionState === "connected"
      && current.current.state.snapshot.settings.taskModelGroupsAvailable ? current.current.providerGroups?.taskModels : undefined,
    bind: () => restricted || ownerFor(current.current) !== ownerKey || current.current.state.connectionState !== "connected" ? undefined : current.current.extensionCardApi(),
    openLink: async url => { if (ownerFor(current.current) !== ownerKey) throw new Error("Extension connection changed."); if (!await previewCurrent.current?.(url)) await current.current.openHttpLink(url); },
    archiveSession: async sessionId => {
      if (restricted || ownerFor(current.current) !== ownerKey || current.current.state.connectionState !== "connected") {
        throw new Error("Task archive is unavailable.");
      }
      if (typeof current.current.archiveSession !== "function") throw new Error("Task archive is unavailable.");
      await current.current.archiveSession(sessionId, true);
    },
    openSession: async ({ sessionId, serverId }, separate, signal) => {
      const isCurrent = () => !signal.aborted && ownerFor(current.current) === ownerKey
        && current.current.state.connectionState === "connected" && current.current.state.sessionAccess?.role !== "guest";
      if (!isCurrent()) return;
      const { state } = current.current;
      const profileId = serverId === undefined ? state.activeProfile?.id : taskLinkSourceProfileId(
        (state.profiles ?? []).map(profile => ({ profileId: profile.id, serverId: profile.serverId })),
        state.activeProfile?.id, undefined, serverId);
      if (!profileId) throw new Error("The linked task source is unavailable.");
      if (separate) {
        const desktop = window.jokoDesktop;
        if (desktop?.capabilities.includes("session.windows")) {
          await desktop.sessionWindows.open({ sessionId, profileId });
        } else {
          openSessionWindowFallback(window.location, sessionId, profileId);
        }
      } else if (serverId !== undefined) {
        await current.current.openMachineSession(profileId, sessionId, { serverId, isCurrent });
      } else {
        current.current.navigate({ kind: "session", sessionId });
      }
    },
  }), [ownerKey, restricted, heightOwner]);
  return <SessionPrContext.Provider value={sessionPrs}><Context.Provider value={actions}>{children}</Context.Provider></SessionPrContext.Provider>;
}
export function ExtensionCard({ card, t, readOnly = false }: { readonly card: Card; readonly t: Translator; readonly readOnly?: boolean }) {
  const actions = useContext(Context), api = useMemo(() => readOnly ? undefined : actions.bind?.(), [actions, readOnly]);
  return <CardBody key={JSON.stringify([actions.ownerKey, card.sessionId, card.extensionId, card.cardId, actions.readOnly || readOnly, Boolean(api)])}
    card={card} actions={readOnly ? { ...actions, readOnly: true } : actions} api={api} t={t} />;
}
function CardBody({ card, actions, api, t }: { card: Card; actions: Actions; api: ExtensionCardApi | undefined; t: Translator }) {
  const sessionPrs = useContext(SessionPrContext);
  const sessionPrState = sessionPrs.get(card.sessionId);
  const pullRequests = sessionPrState?.pullRequests ?? EMPTY_PULL_REQUESTS;
  const root = useRef<HTMLElement>(null), lifetime = useRef(new AbortController()), tail = useRef(Promise.resolve(true));
  const authorizationOperation = useRef<AbortController | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{ html: string; animatedHtml: string; working: boolean; interactive: boolean; hostAuthorization: boolean; authorizationPhase: ExtensionAuthorizationPhase; authorizationClientConfigured: boolean; pending: ExtensionCardPendingView | null }>();
  const [visible, setVisible] = useState(false), [attempt, retry] = useState(0), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false), [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed">();
  const [localClick, setLocalClick] = useState<ExtensionCardLocalClick | null>(null);
  const inFlightClick = useRef<ExtensionCardLocalClick | null>(null);
  const [link, setLink] = useState<string>(), [prompt, setPrompt] = useState<{ action: string; placeholder: string; value: string; pendingLabel?: string; html: string }>();
  const recoveringAction = useRef<{ draft: typeof prompt } | undefined>(undefined);
  const retryRead = useRef(false);
  const [picker, setPicker] = useState<ExtensionCardModelPicker>();
  const [groups, setGroups] = useState<{ picker: ExtensionCardModelPicker; api: TaskModelGroupsApi; config: TaskModelGroupConfig }>();
  const [retryAttachment, setRetryAttachment] = useState<{ file: File; inline: boolean }>();
  const [attachmentFailed, setAttachmentFailed] = useState(false);
  const [preview, setPreview] = useState<{ uri: string; gallery: { cardId: string; uri: string }[]; index: number }>();
  const [media, setMedia] = useState<Record<string, string>>({}), mediaCache = useRef<Record<string, string>>({});
  const html = snapshot?.html ?? card.html, fields = useMemo(() => readExtensionCardForm(html) ?? [], [html]);
  const pickers = useMemo(() => readExtensionCardModelPickers(html), [html]);
  const heightKey = useMemo(() => !actions.readOnly && actions.heightOwner && !fields.length && !snapshot?.working
    && html === card.html ? extensionCardHeightKey(actions.heightOwner, card) : undefined,
    [actions.readOnly, actions.heightOwner, fields.length, snapshot?.working, html, card]);
  const initialHeight = useMemo(() => readExtensionCardHeight(heightKey, card.height), [heightKey, card.height]);
  const incoming = Object.fromEntries(fields.map(field => [field.name, field.value]));
  const [model, setModel] = useState({ base: incoming, values: incoming });
  if (JSON.stringify(model.base) !== JSON.stringify(incoming)) setModel({ base: incoming, values: mergeExtensionCardFormValues(model.values, model.base, incoming) });
  const values = useRef(model.values); values.current = model.values;
  const current = useRef({ html, fields, api }); current.current = { html, fields, api };
  const scope = api?.formScope(card.sessionId), deliveryKey = card.cardId, attachmentDeliveryKey = `${card.cardId}:attachment`;
  const mail = useMemo(() => readMailCard(html), [html]), canAct = Boolean(api && snapshot?.interactive && !actions.readOnly && (!snapshot.hostAuthorization || api.canAuthorizeAccount));
  const hostPending = snapshot?.pending ?? null;
  const hostPendingRef = useRef(hostPending); hostPendingRef.current = hostPending;
  const busyState = resolveExtensionCardBusy(localClick, hostPending);
  const pendingNotice = busyState ? null : extensionCardPendingNotice(hostPending);
  const locked = busy || busyState !== null || Boolean(recoveringAction.current);
  const inlineImages = useMemo(() => extensionCardInlineImages([...(mail?.images ?? []), ...mailPreviewImages(model.values)], media), [mail, model.values.attachmentItems, media]);
  const readOnly = !canAct || Boolean(mail && (mail.supersededBy || !["draft", "syncing", "error"].includes(mail.state)));
  useEffect(() => {
    if (!localClick) return;
    const inFlight = inFlightClick.current === localClick;
    const release = () => {
      if (shouldReleaseExtensionCardLocalClick(localClick, {
        revision: current.current.html,
        host: hostPendingRef.current,
        now: inFlight ? localClick.startedAt : Date.now(),
      })) setLocalClick(existing => existing === localClick ? null : existing);
    };
    release();
    if (inFlight) return;
    const timer = setTimeout(release, Math.max(0, localClick.startedAt + EXTENSION_CARD_PENDING_LEGACY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [localClick, html, hostPending]);
  useEffect(() => {
    const abort = new AbortController(); lifetime.current = abort;
    return () => { abort.abort(); if (scope) { releaseExtensionCardFormDelivery(scope, deliveryKey); releaseExtensionCardFormDelivery(scope, attachmentDeliveryKey); } };
  }, [scope, deliveryKey]);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)), { rootMargin: "160px" });
    observer.observe(node); return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!api || !visible || actions.readOnly) return;
    const abort = new AbortController();
    const recovery = recoveringAction.current;
    void api.get({ sessionId: card.sessionId, cardId: card.cardId }, { signal: abort.signal }).then(async result => {
      if (!abort.signal.aborted && recovery === recoveringAction.current) {
        if (result.card?.cardId !== card.cardId || result.card.sessionId !== card.sessionId || result.card.extensionId !== card.extensionId) {
          recoveringAction.current = undefined;
          retryRead.current = true;
          setFailed(true);
          return;
        }
        // A pre-dispatch read cannot settle an uncertain delivery. Reopen
        // only after a fresh read of the same owner's unchanged declaration.
        recoveringAction.current = undefined;
        const source = result.card;
        setPrompt(current => {
          const draft = current ?? recovery?.draft;
          return result.interactive && !result.hostAuthorization && draft?.html === source.html ? draft : undefined;
        });
        const pending = extensionCardPendingFromProto(result.pending);
        setSnapshot({ html: result.card.html, animatedHtml: result.animatedHtml, working: result.working, interactive: result.interactive, hostAuthorization: result.hostAuthorization, authorizationPhase: result.authorizationPhase, authorizationClientConfigured: result.authorizationClientConfigured, pending });
        retryRead.current = Boolean(recovery && !pending && !recovery.draft);
        setFailed(retryRead.current);
        const resolved = await resolveExtensionCardMedia(result.mediaUris ?? [], async uri => (await api.readMedia({ sessionId: card.sessionId, cardId: card.cardId, uri }, { signal: abort.signal })).dataUrl, abort.signal, mediaCache.current);
        if (!abort.signal.aborted) { mediaCache.current = resolved; setMedia(resolved); }
      }
    }).catch(() => {
      if (abort.signal.aborted || recovery !== recoveringAction.current) return;
      recoveringAction.current = undefined;
      retryRead.current = Boolean(recovery);
      if (recovery?.draft && recovery.draft.html === current.current.html) setPrompt(recovery.draft);
      setFailed(true);
    });
    return () => abort.abort();
  }, [api, visible, card, attempt, actions.readOnly]);
  useEffect(() => {
    const pollingPending = isExtensionCardPendingLocking(snapshot?.pending);
    if (!visible || (!snapshot?.working && !pollingPending) || !api || actions.readOnly) return;
    const timer = setTimeout(() => retry(value => value + 1), pollingPending ? 1000 : 2000); return () => clearTimeout(timer);
  }, [api, visible, snapshot, attempt, actions.readOnly]);
  const save = (next: Record<string, string>): void => {
    retryRead.current = false;
    values.current = next; setModel(previous => ({ ...previous, values: next }));
    const actionId = readExtensionCardFormChange(current.current.html);
    if (!api || !scope || !actionId || readOnly) return;
    const delivery = tail.current.catch(() => false).then(async () => {
      lifetime.current.signal.throwIfAborted();
      try {
        const response = await api.dispatch({ sessionId: card.sessionId, cardId: card.cardId, actionId, formValues: extensionCardFormValuesToEntries(next), change: true }, { signal: lifetime.current.signal });
        if (!response.accepted) throw new Error("Card edit unavailable.");
        setFailed(false); return true;
      } catch { if (!lifetime.current.signal.aborted) setFailed(true); return false; }
    });
    tail.current = delivery; trackExtensionCardFormDelivery(scope, deliveryKey, delivery);
  };
  const activePicker = picker && canAct && JSON.stringify(pickers.get(picker.actionId)) === JSON.stringify(picker) ? picker : undefined;
  const groupApi = activePicker ? actions.taskModels?.() : undefined;
  const pickerRef = useRef(activePicker); pickerRef.current = activePicker;
  const pickerGroups = activePicker && groupApi && groups?.picker === activePicker && groups.api === groupApi ? groups.config : undefined;
  useEffect(() => { if (picker && !activePicker) setPicker(undefined); }, [picker, activePicker]);
  useEffect(() => {
    if (!activePicker || !groupApi) return;
    const abort = new AbortController();
    void groupApi.list(abort.signal).then(result => { const config = selectableTaskModelGroupConfig(result);
      if (!abort.signal.aborted && config) setGroups({ picker: activePicker, api: groupApi, config }); }).catch(() => {});
    return () => abort.abort();
  }, [activePicker, groupApi]);
  const act = async (actionId: string, promptText = "", choice?: { picker: ExtensionCardModelPicker; model?: AppDefaultModelRouteValue; group?: { groupId: string; expectedRevision: bigint } }, pendingLabel?: string): Promise<void> => {
    if (!api || !canAct || locked) return;
    const owner = lifetime.current;
    setBusy(true);
    const click: ExtensionCardLocalClick | null = snapshot?.hostAuthorization || choice ? null : {
      actionId,
      ...(pendingLabel ? { label: pendingLabel } : {}),
      startedAt: Date.now(),
      revision: current.current.html,
      ...(hostPendingRef.current?.clickId ? { seenClickId: hostPendingRef.current.clickId } : {}),
    };
    if (click) { inFlightClick.current = click; setLocalClick(click); }
    const operation = new AbortController();
    if (snapshot?.hostAuthorization) authorizationOperation.current = operation;
    let submitted = false;
    try {
      if (!await tail.current) throw new Error("Card edits are pending.");
      owner.signal.throwIfAborted();
      if (promptText && prompt?.html !== current.current.html) throw new Error("The card prompt changed.");
      if (choice) {
        const declaration = readExtensionCardModelPickers(current.current.html).get(choice.picker.actionId);
        if (!declaration || JSON.stringify(declaration) !== JSON.stringify(choice.picker)) throw new Error("Card model action changed.");
        if (choice.model) {
          const route = choice.model;
          const model = actions.models?.(choice.group !== undefined).find(candidate => candidate.backendId === route.backendId && candidate.providerId === route.providerId && candidate.modelId === route.modelId);
          if (actionId !== declaration.actionId || !model || route.effort && !model.efforts.includes(route.effort)
            || route.fastMode === true && !model.supportsFast || route.fastMode === "ultrafast" && !model.supportsUltrafast) throw new Error("Card model route changed.");
        } else if (actionId !== declaration.clearAction?.id) throw new Error("Card model clear action changed.");
      }
      submitted = true;
      const response = await api.dispatch({ sessionId: card.sessionId, cardId: card.cardId, actionId, prompt: promptText,
        ...(choice?.model ? { modelSelection: { backendId: choice.model.backendId, providerId: choice.model.providerId, modelId: choice.model.modelId, effort: choice.model.effort,
          ...encodeModelSpeed(choice.model.fastMode) }, ...(choice.group ? { modelGroup: choice.group } : {}) } : {}),
        ...(!choice && fields.length ? { formValues: extensionCardFormValuesToEntries(values.current) } : {}) }, { signal: AbortSignal.any([lifetime.current.signal, operation.signal]) });
      if (!response.accepted) throw new Error("Card action unavailable.");
      if (!lifetime.current.signal.aborted) {
        if (click && inFlightClick.current === click) {
          inFlightClick.current = null;
          const delivered = { ...click, startedAt: Date.now() };
          setLocalClick(existing => existing === click ? delivered : existing);
        }
        setFailed(false); retry(value => value + 1);
      }
    } catch {
      if (click && inFlightClick.current === click) inFlightClick.current = null;
      if (!owner.signal.aborted) {
        if (click) setLocalClick(existing => existing === click ? null : existing);
        if (submitted && click && click.revision === current.current.html) {
          recoveringAction.current = { draft: promptText && prompt?.html === click.revision ? prompt : undefined };
          setFailed(false);
          retry(value => value + 1);
        } else setFailed(true);
      }
    }
    finally { authorizationOperation.current = undefined; if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const commitGroup = async (groupId: string): Promise<void> => {
    if (!activePicker || !groupApi || !pickerGroups?.groups.some(group => group.groupId === groupId)) return;
    try {
      const group = { groupId, expectedRevision: pickerGroups.revision };
      const preview = await groupApi.preview({ ...group, hasImages: false }, lifetime.current.signal);
      if (pickerRef.current !== activePicker || actions.taskModels?.() !== groupApi || lifetime.current.signal.aborted) return;
      const source = preview?.selected?.source;
      const model = source && preview?.selected?.available ? { backendId: source.backendId, providerId: source.providerId,
        modelId: source.modelId, effort: preview.effortId, fastMode: false } : undefined;
      if (!model) {
        setPicker(undefined);
        setFailed(true);
        return;
      }
      setPicker(undefined);
      await act(activePicker.actionId, "", { picker: activePicker, model, group });
    } catch {
      if (!lifetime.current.signal.aborted) {
        setPicker(undefined);
        setFailed(true);
      }
    }
  };
  const attach = (file: File, inline: boolean): void => {
    if (!api || !scope || !mail || readOnly || busy) return;
    setBusy(true); setRetryAttachment({ file, inline }); setAttachmentFailed(false);
    const previous = tail.current;
    const delivery = (async () => {
      try {
        if (!await previous) throw new Error("Card edits are pending.");
        const uploadId = await api.uploadAttachment(card.sessionId, card.cardId, file, inline, lifetime.current.signal);
        lifetime.current.signal.throwIfAborted();
        const response = await api.dispatch({ sessionId: card.sessionId, cardId: card.cardId, uploadId, actionId: `mail:${inline ? "image" : "attach"}:${mail.key}`, formValues: extensionCardFormValuesToEntries(values.current) }, { signal: lifetime.current.signal });
        if (!response.accepted) throw new Error("Mail attachment unavailable.");
        if (!lifetime.current.signal.aborted) { releaseExtensionCardFormDelivery(scope, deliveryKey); setRetryAttachment(undefined); setAttachmentFailed(false); setFailed(false); retry(value => value + 1); } return true;
      } catch { if (!lifetime.current.signal.aborted) setAttachmentFailed(true); return false; }
      finally { if (!lifetime.current.signal.aborted) setBusy(false); }
    })();
    tail.current = delivery; trackExtensionCardFormDelivery(scope, attachmentDeliveryKey, delivery);
  };
  const canArchiveTask = Boolean(!actions.readOnly && !locked && sessionPrState?.archivable && actions.archiveSession);
  const archiveTask = async (): Promise<void> => {
    if (!canArchiveTask || !actions.archiveSession) return;
    setBusy(true);
    try {
      await actions.archiveSession(card.sessionId);
      if (!lifetime.current.signal.aborted) setFailed(false);
    } catch {
      if (!lifetime.current.signal.aborted) setFailed(true);
    } finally {
      if (!lifetime.current.signal.aborted) setBusy(false);
    }
  };
  const copyCardLink = (url: string): void => {
    if (!isExtensionCardCopyLinkAllowed(url)) return;
    const writeText = globalThis.navigator?.clipboard?.writeText;
    if (typeof writeText !== "function") { setCopyStatus("failed"); return; }
    void writeText.call(globalThis.navigator.clipboard, url).then(
      () => { if (!lifetime.current.signal.aborted) setCopyStatus("copied"); },
      () => { if (!lifetime.current.signal.aborted) setCopyStatus("failed"); },
    );
  };
  const click = (element: HTMLElement, separate: boolean): void => {
    const copyUrl = element.getAttribute("data-joko-copy-link");
    if (copyUrl !== null) {
      copyCardLink(copyUrl);
      return;
    }
    const sessionTarget = extensionCardSessionTarget(element);
    if (sessionTarget) {
      void actions.openSession?.(sessionTarget, separate, lifetime.current.signal).catch(() => {
        if (!lifetime.current.signal.aborted) setFailed(true);
      });
      return;
    }
    if (element.hasAttribute("data-joko-task-archive")) {
      if (element.style.display !== "none") void archiveTask();
      return;
    }
    if (!canAct || locked) return;
    const actionId = element.getAttribute("data-joko-action"), url = element.getAttribute("data-joko-link");
    if (actionId) {
      if (element.hasAttribute("data-joko-model-select")) {
        const declared = pickers.get(actionId);
        if (declared) setPicker(declared);
        return;
      }
      const pendingLabel = normalizeExtensionCardPendingLabel(element.getAttribute(EXTENSION_CARD_PENDING_LABEL_ATTR));
      const placeholder = element.getAttribute("data-joko-prompt");
      if (placeholder !== null) setPrompt({ action: actionId, html, placeholder, value: "", ...(pendingLabel ? { pendingLabel } : {}) });
      else void act(actionId, "", undefined, pendingLabel);
    } else if (url) setLink(url);
  };
  const content = <>
    {fields.length > 0 && <ExtensionCardForm fields={fields} values={model.values} images={inlineImages} onAttachment={attach} disabled={readOnly || locked} expanded={expanded} t={t} onChange={save} />}
    {snapshot?.hostAuthorization ? <div className="extension-card__host-authorization"><p>{t(snapshot.authorizationClientConfigured ? "extensions.oauth.waitingBody" : "extensions.oauth.clientRequired")}</p>
      {snapshot.authorizationPhase !== ExtensionAuthorizationPhase.COMPLETE && <Button tone="primary" disabled={!canAct || locked || !snapshot.authorizationClientConfigured} onClick={() => { void act(EXTENSION_OAUTH_CARD_ACTION); }}>{t("extensions.oauth.connect")}</Button>}
    </div> : <Poster html={extensionCardPosterMedia(snapshot?.working && snapshot.animatedHtml ? snapshot.animatedHtml : html, media)} form={fields.length > 0} height={initialHeight} heightKey={heightKey}
      title={card.extensionName} disabled={!canAct || locked} busyState={busyState} mail={mail} pullRequests={pullRequests} canArchiveTask={canArchiveTask} onClick={click} api={api} card={card} t={t} onMedia={(uri, gallery, imageIndex) => {
        const registered = actions.gallery?.().filter(image => image.sessionId === card.sessionId) ?? [];
        const index = uri.endsWith(".glb") ? -1 : registered.findIndex(image => image.cardId === card.cardId && image.imageIndex === imageIndex);
        setPreview({ uri, gallery: index < 0 ? gallery.map(uri => ({ cardId: card.cardId, uri })) : registered, index: index < 0 ? Math.max(0, imageIndex) : index });
      }} />}
    {(busyState?.slow || pendingNotice || copyStatus) && (
      <div role="status" aria-live="polite" className={`extension-card__pending-notice${pendingNotice?.kind === "rejected" || copyStatus === "failed" ? " is-rejected" : ""}`}>
        {busyState?.slow
          ? t("extensionCards.actionSlow")
          : pendingNotice?.kind === "rejected"
            ? (pendingNotice.note ?? t("extensionCards.actionRejected"))
            : pendingNotice
              ? t("extensionCards.actionUnconfirmed")
              : copyStatus === "copied"
                ? t("extensionCards.linkCopied")
                : t("extensionCards.linkCopyFailed")}
      </div>
    )}
  </>;
  return <article ref={root} className="extension-result-card" aria-busy={locked || snapshot?.working}>
    <header><strong>{card.extensionName}</strong>{(locked || snapshot?.working) && <Spinner />}
      {fields.length > 0 && <button type="button" onClick={() => setExpanded(true)}>{t("extensionCards.expand")}</button>}
    </header>
    {!api && <p className="extension-card__caption">{actions.readOnly ? t("extensionCards.readOnly") : t("extensionCards.unavailable")}</p>}
    {snapshot?.hostAuthorization && (snapshot.authorizationPhase === ExtensionAuthorizationPhase.COMPLETE ? <p role="status">{t("extensions.oauth.connected")}</p>
      : !api?.canAuthorizeAccount ? <p>{t("extensions.oauth.desktopRequired")}</p> : null)}
    {snapshot?.hostAuthorization && busy && <Button onClick={() => authorizationOperation.current?.abort()}>{t("common.cancel")}</Button>}
    {(failed || attachmentFailed) && <div className="extension-card__failure" role="alert"><span>{t("extensionCards.failed")}</span>
      <Button disabled={busy} onClick={() => { if (recoveringAction.current || retryRead.current) retry(value => value + 1); else if (attachmentFailed && retryAttachment) { tail.current = Promise.resolve(true); attach(retryAttachment.file, retryAttachment.inline); } else if (readExtensionCardFormChange(html) && !readOnly) save(values.current); else retry(value => value + 1); }}>{t("common.retry")}</Button></div>}
    {attachmentFailed && retryAttachment && <Button disabled={busy} onClick={() => { if (scope) releaseExtensionCardFormDelivery(scope, attachmentDeliveryKey); setRetryAttachment(undefined); setAttachmentFailed(false); }}>{t("common.cancel")}</Button>}
    {!expanded && content}
    {preview && api && <ExtensionCardMediaPreview key={preview.uri} api={api} sessionId={card.sessionId} cardId={card.cardId} initial={preview.uri} sources={preview.gallery} initialIndex={preview.index} ownerKey={actions.ownerKey} t={t} onClose={() => setPreview(undefined)} />}
    {activePicker && <Modal open title={t("controls.model")} size="small" showClose closeLabel={t("common.close")} onClose={() => setPicker(undefined)}>
      {activePicker.clearAction && <Button onClick={() => { setPicker(undefined); void act(activePicker.clearAction!.id, "", { picker: activePicker }); }}>{activePicker.clearAction.label}</Button>}
      <ModelPicker models={actions.models?.() ?? []} ownerId={actions.modelOwnerId} value={activePicker.current} t={t} allowDefault={false}
        taskGroups={pickerGroups ? { choices: pickerGroups.groups.map(group => ({ id: group.groupId, name: group.name })),
          selectedId: activePicker.current?.modelGroup, select: id => commitGroup(id) } : undefined}
        ariaLabel={t("controls.model")} onSelect={selection => {
          if (!selection) return;
          setPicker(undefined); void act(activePicker.actionId, "", { picker: activePicker,
            model: { backendId: selection.backendId, providerId: selection.providerId, modelId: selection.modelId, effort: selection.effort ?? "", fastMode: selection.fastMode } });
        }} />
    </Modal>}
    <Modal open={expanded} size="large" title={t("extensionCards.mailPreview")} showClose closeLabel={t("common.close")} onClose={() => setExpanded(false)} className="extension-card__expanded">{content}</Modal>
    <Modal open={Boolean(link)} title={t("extensionCards.openLink")} description={link} size="small" showClose onClose={() => setLink(undefined)}>
      <div className="modal__actions"><Button onClick={() => setLink(undefined)}>{t("common.cancel")}</Button><Button tone="primary" onClick={() => {
        const url = link; setLink(undefined);
        if (!url || !api) return;
        void api.authorizeLink({ sessionId: card.sessionId, cardId: card.cardId, url }, { signal: lifetime.current.signal })
          .then(async result => { lifetime.current.signal.throwIfAborted(); if (!result.authorized) throw new Error("Link unavailable."); await actions.openLink?.(url); })
          .catch(() => { if (!lifetime.current.signal.aborted) setFailed(true); });
      }}>{t("common.confirm")}</Button></div>
    </Modal>
    <Modal open={Boolean(prompt)} title={t("extensionCards.prompt")} size="small" showClose onClose={() => setPrompt(undefined)}>
      <form onSubmit={event => { event.preventDefault(); if (!prompt?.value.trim() || locked || !canAct) return; setPrompt(undefined); void act(prompt.action, prompt.value.trim(), undefined, prompt.pendingLabel); }}>
        <textarea className="extension-card__prompt" autoFocus maxLength={2000} aria-label={t("extensionCards.prompt")} placeholder={prompt?.placeholder} value={prompt?.value ?? ""} onChange={event => setPrompt(previous => previous ? { ...previous, value: event.target.value } : previous)} />
        <div className="modal__actions"><Button onClick={() => setPrompt(undefined)}>{t("common.cancel")}</Button><Button tone="primary" type="submit" disabled={!canAct || locked || !prompt?.value.trim()}>{t("common.confirm")}</Button></div>
      </form>
    </Modal>
  </article>;
}
const posterShell = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob:; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;min-width:0;background:transparent;color:var(--text);font:var(--text-14,14px)/1.5 var(--app-font-ui,system-ui,sans-serif);overflow-wrap:anywhere}*{box-sizing:border-box}img{max-width:100%;height:auto}button{font:inherit;min-height:36px;padding:6px 12px;border:1px solid var(--line);border-bottom:2px solid var(--line-strong);border-radius:var(--radius-sm);background:var(--surface);color:var(--text)}:focus-visible{outline:2px solid var(--accent-edge);outline-offset:1px}[data-joko-action],[data-joko-link],[data-joko-session-link],button[data-joko-copy-link],button[data-joko-task-archive]{cursor:pointer}div[data-joko-audio]{display:flex;align-items:center;gap:12px;min-width:0;padding:8px 0}</style><body></body>`;

function Poster({ html, form, height, heightKey, title, disabled, busyState, mail, pullRequests, canArchiveTask, onClick, api, card, t, onMedia }: { html: string; form: boolean; height: number; heightKey?: string; title: string; disabled: boolean; busyState: ExtensionCardBusyState | null; mail: MailCardData | null; pullRequests: readonly CodeHostPullRequestView[]; canArchiveTask: boolean; onClick(element: HTMLElement, separate: boolean): void;
  api?: ExtensionCardApi; card: Card; t: Translator; onMedia(uri: string, gallery: string[], imageIndex: number): void }) {
  const frame = useRef<HTMLIFrameElement>(null), current = useRef({ disabled, onClick, onMedia }); current.current = { disabled, onClick, onMedia };
  const [document, setDocument] = useState<Document>();
  const [audioSlots, setAudioSlots] = useState<readonly HTMLElement[]>([]);
  const audio = useMemo(() => api?.loadMedia ? new ExtensionCardAudioHost((uri, signal) => api.loadMedia(card.sessionId, card.cardId, uri, signal), () => !current.current.disabled) : undefined, [api, card.sessionId, card.cardId]);
  useEffect(() => () => audio?.dispose(), [audio]);
  useEffect(() => { if (disabled) audio?.pause(); }, [disabled, audio]);
  const content = useMemo(() => form ? omitExtensionCardFormPreview(html) : html, [html, form]);
  const busyKey = busyState ? `${busyState.actionId}\n${busyState.label ?? ""}` : "";
  useLayoutEffect(() => {
    if (!document) return;
    updateExtensionCardDocument(document, content);
    hydrateExtensionCardSlots(document, pullRequests, { taskArchiveEligible: canArchiveTask, t });
    if (busyState) applyExtensionCardBusyVisual(document, busyState);
    const slots = [...document.querySelectorAll<HTMLElement>("div[data-joko-audio]")];
    setAudioSlots(previous => previous.length === slots.length && previous.every((slot, index) => slot === slots[index]) ? previous : slots);
  }, [document, content, busyKey, pullRequests, canArchiveTask, t]);
  useLayoutEffect(() => audio?.bind(audioSlots, t), [audio, audioSlots, t]);
  useLayoutEffect(() => {
    document?.querySelectorAll<HTMLButtonElement>("button").forEach(button => {
      const alwaysAllowed = button.hasAttribute("data-joko-copy-link") || extensionCardSessionTarget(button) !== undefined;
      if (disabled && !alwaysAllowed) button.setAttribute("data-host-disabled", "true");
      else button.removeAttribute("data-host-disabled");
    });
  }, [document, content, disabled, audioSlots]);
  useLayoutEffect(() => {
    const ownerWindow = frame.current?.ownerDocument.defaultView;
    if (!document || !ownerWindow || !mail?.pendingSend || busyState?.actionId === `mail:now:${mail.key}`) return;
    return bindMailSendCountdown(document, ownerWindow, mail.pendingSend);
  }, [document, content, mail, busyState?.actionId]);
  useLayoutEffect(() => {
    const element = frame.current;
    const hostRoot = element?.ownerDocument.documentElement;
    const ownerWindow = element?.ownerDocument.defaultView;
    if (!element || !document || !hostRoot || !ownerWindow) return;
    const paint = () => {
      const host = ownerWindow.getComputedStyle(hostRoot);
      for (const name of ["--text", "--text-soft", "--text-faint", "--surface", "--surface-raised", "--surface-hover", "--line", "--line-strong", "--accent", "--accent-edge", "--radius-sm", "--text-12", "--text-14", "--font-mono", "--accent-ink", "--accent-hover", "--red", "--green"]) document.documentElement.style.setProperty(name, host.getPropertyValue(name));
      document.documentElement.style.setProperty("--app-font-ui", host.fontFamily);
      document.documentElement.style.colorScheme = host.colorScheme;
    };
    const click = (event: Event) => {
      event.preventDefault();
      if (!event.isTrusted) return;
      const target = event.target as Element | null;
      const control = target?.closest<HTMLElement>(
        "button[data-joko-copy-link], button[data-joko-task-archive], [data-joko-session-link], [data-joko-action], [data-joko-link]",
      );
      if (control) {
        if (control.hasAttribute("disabled") || control.getAttribute("aria-disabled") === "true") return;
        const sessionLink = extensionCardSessionTarget(control);
        const mouse = event as MouseEvent;
        if (event.type === "auxclick" && (mouse.button !== 1 || !sessionLink)) return;
        const passiveControl = control.hasAttribute("data-joko-copy-link") || sessionLink !== undefined;
        if (!passiveControl && current.current.disabled) return;
        current.current.onClick(control, Boolean(mouse.button === 1 || mouse.metaKey || mouse.ctrlKey || mouse.shiftKey));
        return;
      }
      if (event.type === "auxclick" || current.current.disabled) return;
      const image = target?.closest<HTMLImageElement>("img[data-joko-image]");
      const uri = image?.getAttribute("data-joko-model") || image?.getAttribute("data-joko-image");
      if (uri && api) {
        const images = [...document.querySelectorAll<HTMLImageElement>("img[data-joko-image]")].filter(node => !node.closest("[data-joko-action],[data-joko-link]") && !node.hasAttribute("data-joko-model"));
        element.blur(); current.current.onMedia(uri, uri.endsWith(".glb") ? [uri] : images.map(node => node.getAttribute("data-joko-image")!), images.indexOf(image!));
      }
    };
    const keydown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if ((event.key === "Enter" || event.key === " ") && target && (target.tagName !== "BUTTON" || extensionCardSessionTarget(target))) click(event);
    };
    const submit = (event: Event) => event.preventDefault();
    document.addEventListener("click", click);
    document.addEventListener("auxclick", click);
    document.addEventListener("keydown", keydown);
    document.addEventListener("submit", submit);
    const theme = new MutationObserver(paint); theme.observe(hostRoot, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    const systemTheme = ownerWindow.matchMedia("(prefers-color-scheme: dark)");
    systemTheme.addEventListener?.("change", paint);
    paint();
    return () => {
      systemTheme.removeEventListener?.("change", paint);
      theme.disconnect(); document.removeEventListener("click", click); document.removeEventListener("auxclick", click); document.removeEventListener("keydown", keydown);
      document.removeEventListener("submit", submit);
    };
  }, [document, api]);
  useLayoutEffect(() => {
    if (frame.current && document) return observeExtensionCardHeight(frame.current, document, form, heightKey, height);
  }, [document, heightKey, height, form, content, busyKey, pullRequests, canArchiveTask, t]);
  return <iframe ref={frame} className="extension-card__poster" title={title} sandbox="allow-same-origin" srcDoc={posterShell} style={{ height: Math.min(900, Math.max(120, height)) }}
    onLoad={({ currentTarget }) => {
      const loaded = currentTarget.contentDocument;
      if (loaded?.head.querySelector('meta[http-equiv="Content-Security-Policy"]')) setDocument(loaded);
    }} />;
}
