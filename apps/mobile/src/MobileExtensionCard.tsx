import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { AppState } from "./mobile-app-state";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { mailPreviewImages, encodeModelSpeed, supportsModelSpeed, readExtensionCardModelPickers, extensionCardFormValuesToEntries,
  mergeExtensionCardFormValues, omitExtensionCardFormPreview, readExtensionCardForm, readExtensionCardFormChange, readMailCard,
  trackExtensionCardFormDelivery, releaseExtensionCardFormDelivery, type ExtensionCard } from "@joko/contracts";
import {
  EXTENSION_CARD_PENDING_LEGACY_MS, extensionCardPendingFromProto, extensionCardPendingNotice,
  isExtensionCardPendingLocking, normalizeExtensionCardPendingLabel, resolveExtensionCardBusy, shouldReleaseExtensionCardLocalClick,
  type ExtensionCardBusyState, type ExtensionCardLocalClick, type ExtensionCardPendingView,
  resolveExtensionCardMedia, extensionCardPosterMedia, extensionCardInlineImages,
} from "@joko/contracts";
import type { MobileExtensionCardApi } from "./mobile-extension-card-api";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileExtensionCardMessages } from "./mobile-extension-card-messages";
import { MobileExtensionCardFields } from "./MobileExtensionCardForm";
import { useMobileMailLink } from "./MobileExtensionMailReader";
import { MobileMediaPlayer } from "./MobileMediaPlayer";
import { MobileNewTaskModelSelector } from "./MobileNewTaskModelSelector";
import { MobileTaskModelGroupPicker } from "./MobileTaskModelGroupPicker";
import type { MobileTaskModelGroupChoice } from "./mobile-task-model-groups";
import type { MobileNewTaskSourceSelection } from "./mobile-new-task-model-memory";
import { mobileMessage } from "./mobile-messages";
import { extensionCardAudioUris, parseExtensionCardSessionLink, type ExtensionCardSessionTarget } from "@joko/contracts";
import { mobileRadius } from "./mobile-surface-style";
import { mobileMailSendCountdown } from "./mobile-mail-send-countdown";

interface Host {
  readonly openSession?: (source: string, target: ExtensionCardSessionTarget) => boolean;
  readonly ownerKey: string; readonly bind: (sessionId: string) => MobileExtensionCardApi | undefined; readonly audioOwner?: string; readonly playAudio?: (key: string) => void }
const Context = createContext<Host>({ ownerKey: "", bind: () => undefined });
export function MobileExtensionCardsProvider({ ownerKey, bind, openSession, children }: Host & { readonly children: ReactNode }) {
  const current = useRef({ ownerKey, bind, openSession }); current.current = { ownerKey, bind, openSession };
  const [audioOwner, playAudio] = useState<string>();
  const host = useMemo<Host>(() => ({
    ownerKey, bind: sessionId => current.current.ownerKey === ownerKey ? current.current.bind(sessionId) : undefined,
    openSession: (source, target) => current.current.ownerKey === ownerKey && current.current.openSession?.(source, target) === true,
    audioOwner, playAudio
  }), [ownerKey, audioOwner]);
  return <Context.Provider value={host}>{children}</Context.Provider>;
}
type Colors = MobileInteractionSheetColors & { readonly dark: boolean };
interface Props {
  readonly card: ExtensionCard; readonly colors: Colors; readonly locale: MobileSupportedLocale; readonly enabled: boolean; readonly readOnly: boolean;
  readonly onShortcut?: (item: import("@joko/contracts").ExtensionCardTaskShortcut) => boolean;
}
export function MobileExtensionCard(props: Props) {
  const host = useContext(Context);
  return <CardBody key={JSON.stringify([host.ownerKey, props.card.sessionId, props.card.extensionId, props.card.cardId, props.enabled, props.readOnly])} {...props} host={host} />;
}
function CardBody({ card, colors, locale, enabled, readOnly: restricted, onShortcut, host }: Props & { host: Host }) {
  const previewMail = useMobileMailLink();
  const api = useMemo(() => enabled && !restricted ? host.bind(card.sessionId) : undefined, [host, card.sessionId, enabled, restricted]);
  const copy = mobileExtensionCardMessages(locale), lifetime = useRef(new AbortController()), tail = useRef(Promise.resolve(true));
  const [foreground, setForeground] = useState(AppState.currentState === "active"), [attempt, retry] = useState(0), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false), [expanded, setExpanded] = useState(false);
  const [localClick, setLocalClick] = useState<ExtensionCardLocalClick | null>(null);
  const inFlightClick = useRef<ExtensionCardLocalClick | null>(null);
  const [snapshot, setSnapshot] = useState<{ html: string; animatedHtml: string; working: boolean; interactive: boolean; hostAuthorization: boolean;
    taskShortcut?: import("@joko/contracts").ExtensionCardTaskShortcut; pending: ExtensionCardPendingView | null }>();
  const [prompt, setPrompt] = useState<{ action: string; placeholder: string; value: string; pendingLabel?: string; html: string }>();
  const recoveringAction = useRef<{ draft: typeof prompt } | undefined>(undefined);
  const retryRead = useRef(false);
  const [retryAttachment, setRetryAttachment] = useState<boolean>();
  const [attachmentFailed, setAttachmentFailed] = useState(false);
  const [media, setMedia] = useState<Record<string, string>>({}), mediaCache = useRef<Record<string, string>>({});
  const html = snapshot?.html ?? card.html, fields = useMemo(() => readExtensionCardForm(html) ?? [], [html]), incoming = Object.fromEntries(fields.map(field => [field.name, field.value]));
  const pickers = useMemo(() => readExtensionCardModelPickers(html), [html]);
  const [pickedAction, setPickedAction] = useState<{ action: string; html: string }>();
  const [model, setModel] = useState({ base: incoming, values: incoming });
  if (JSON.stringify(model.base) !== JSON.stringify(incoming)) setModel({ base: incoming, values: mergeExtensionCardFormValues(model.values, model.base, incoming) });
  const values = useRef(model.values); values.current = model.values;
  const scope = api?.formScope(card.sessionId), mail = useMemo(() => readMailCard(html), [html]), canAct = enabled && foreground && !restricted && Boolean(api && snapshot?.interactive && !snapshot.hostAuthorization), attachmentDeliveryKey = `${card.cardId}:attachment`;
  const hostPending = snapshot?.pending ?? null;
  const hostPendingRef = useRef(hostPending); hostPendingRef.current = hostPending;
  const htmlRef = useRef(html); htmlRef.current = html;
  const busyState = resolveExtensionCardBusy(localClick, hostPending);
  const pendingNotice = busyState ? null : extensionCardPendingNotice(hostPending);
  const locked = busy || busyState !== null || Boolean(recoveringAction.current);
  const inlineImages = useMemo(() => extensionCardInlineImages([...(mail?.images ?? []), ...mailPreviewImages(model.values)], media), [mail, model.values.attachmentItems, media]);
  const readOnly = !canAct || Boolean(mail && (mail.supersededBy || !["draft", "syncing", "error"].includes(mail.state)));
  const picker = !readOnly && pickedAction?.html === html ? pickers.get(pickedAction.action) : undefined;
  const livePicker = useRef(picker); livePicker.current = picker;
  useEffect(() => { if (!picker) setPickedAction(undefined); }, [picker]);
  useEffect(() => {
    if (!localClick) return;
    const inFlight = inFlightClick.current === localClick;
    const release = () => {
      if (shouldReleaseExtensionCardLocalClick(localClick, {
        revision: htmlRef.current,
        host: hostPendingRef.current,
        now: inFlight ? localClick.startedAt : Date.now(),
      })) setLocalClick(existing => existing === localClick ? null : existing);
    };
    release();
    if (inFlight) return;
    const timer = setTimeout(release, Math.max(0, localClick.startedAt + EXTENSION_CARD_PENDING_LEGACY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [localClick, html, hostPending]);
  useEffect(() => { const listener = AppState.addEventListener("change", state => setForeground(state === "active")); return () => listener.remove(); }, []);
  useEffect(() => {
    const abort = new AbortController(); lifetime.current = abort;
    return () => { abort.abort(); if (scope) { releaseExtensionCardFormDelivery(scope, card.cardId); releaseExtensionCardFormDelivery(scope, attachmentDeliveryKey); } };
  }, [scope, card.cardId]);
  useEffect(() => {
    if (!api || !foreground) return;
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
        setSnapshot({ html: result.card.html, animatedHtml: result.animatedHtml, working: result.working, interactive: result.interactive,
          taskShortcut: result.taskShortcut, hostAuthorization: result.hostAuthorization, pending });
        retryRead.current = Boolean(recovery && !pending && !recovery.draft);
        setFailed(retryRead.current);
        const resolved = await resolveExtensionCardMedia(result.mediaUris ?? [], async uri => (await api.readMedia({ sessionId: card.sessionId, cardId: card.cardId, uri }, { signal: abort.signal })).dataUrl, abort.signal, mediaCache.current);
        if (!abort.signal.aborted) { mediaCache.current = resolved; setMedia(resolved); }
      }
    }).catch(() => {
      if (abort.signal.aborted || recovery !== recoveringAction.current) return;
      recoveringAction.current = undefined;
      retryRead.current = Boolean(recovery);
      if (recovery?.draft && recovery.draft.html === htmlRef.current) setPrompt(recovery.draft);
      setFailed(true);
    });
    return () => abort.abort();
  }, [api, foreground, card, attempt]);
  useEffect(() => {
    const pollingPending = isExtensionCardPendingLocking(snapshot?.pending);
    if (!foreground || (!snapshot?.working && !pollingPending) || !api) return;
    const timer = setTimeout(() => retry(value => value + 1), pollingPending ? 1000 : 2000); return () => clearTimeout(timer);
  }, [api, foreground, snapshot, attempt]);
  const save = (next: Record<string, string>) => {
    retryRead.current = false;
    values.current = next; setModel(previous => ({ ...previous, values: next }));
    const actionId = readExtensionCardFormChange(html);
    if (!api || !scope || !actionId || readOnly || AppState.currentState !== "active") return;
    const delivery = tail.current.catch(() => false).then(async () => {
      try {
        lifetime.current.signal.throwIfAborted();
        const response = await api.dispatch({ sessionId: card.sessionId, cardId: card.cardId, actionId, formValues: extensionCardFormValuesToEntries(next), change: true }, { signal: lifetime.current.signal });
        if (!response.accepted) throw new Error("Card edit unavailable.");
        setFailed(false); return true;
      } catch { if (!lifetime.current.signal.aborted) setFailed(true); return false; }
    });
    tail.current = delivery; trackExtensionCardFormDelivery(scope, card.cardId, delivery);
  };
  const act = async (actionId: string, text = "", modelAction?: { selection?: MobileNewTaskSourceSelection; group?: MobileTaskModelGroupChoice }, pendingLabel?: string) => {
    if (!api || !canAct || locked || AppState.currentState !== "active") return;
    const owner = lifetime.current;
    setBusy(true);
    const click: ExtensionCardLocalClick | null = modelAction ? null : {
      actionId,
      ...(pendingLabel ? { label: pendingLabel } : {}),
      startedAt: Date.now(),
      revision: htmlRef.current,
      ...(hostPendingRef.current?.clickId ? { seenClickId: hostPendingRef.current.clickId } : {}),
    };
    if (click) {
      inFlightClick.current = click;
      setLocalClick(click);
    }
    let submitted = false;
    try {
      if (!await tail.current) throw new Error("Card edits are pending.");
      owner.signal.throwIfAborted();
      if (text && prompt?.html !== htmlRef.current) throw new Error("The card prompt changed.");
      let selection = modelAction?.selection;
      const group = modelAction?.group;
      if (group) {
        const catalog = api.modelGroups?.();
        const route = await catalog?.preview(group, false, lifetime.current.signal);
        lifetime.current.signal.throwIfAborted();
        if (!route || api.modelGroups?.()?.ownerKey !== catalog?.ownerKey) throw new Error("Card model group changed.");
        selection = { backendId: route.backendId, providerId: route.providerId, modelId: route.modelId,
          effortId: route.effortId, fastMode: false };
      }
      if (modelAction) {
        if (!picker || livePicker.current !== picker || AppState.currentState !== "active"
          || actionId !== (selection ? picker.actionId : picker.clearAction?.id)) throw new Error("Card action changed.");
        if (selection && !group && !api.modelRoutes?.().some(route => route.backendId === selection.backendId && route.providerId === selection.providerId
          && route.modelId === selection.modelId && (!selection.effortId || route.efforts.some(effort => effort.id === selection.effortId))
          && supportsModelSpeed(route, selection.fastMode))) throw new Error("Card model changed.");
      }
      submitted = true;
      const response = await api.dispatch({ sessionId: card.sessionId, cardId: card.cardId, actionId,
        ...(selection && { modelSelection: { backendId: selection.backendId, providerId: selection.providerId, modelId: selection.modelId,
          effort: selection.effortId ?? "", ...encodeModelSpeed(selection.fastMode) } }),
        ...(group && { modelGroup: { groupId: group.groupId, expectedRevision: BigInt(group.revision), hasImages: false } }),
        ...(!modelAction && { prompt: text, ...(fields.length ? { formValues: extensionCardFormValuesToEntries(values.current) } : {}) })
      }, { signal: lifetime.current.signal });
      if (!response.accepted) throw new Error("Card action unavailable.");
      if (modelAction && !lifetime.current.signal.aborted) setPickedAction(undefined);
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
        if (submitted && click && click.revision === htmlRef.current) {
          recoveringAction.current = { draft: text && prompt?.html === click.revision ? prompt : undefined };
          setFailed(false);
          retry(value => value + 1);
        } else setFailed(true);
      }
    }
    finally { if (!lifetime.current.signal.aborted) setBusy(false); }
  };
  const attach = (inline: boolean) => {
    if (!api?.pickAttachment || !scope || !mail || readOnly || busy || AppState.currentState !== "active") return;
    setBusy(true); setRetryAttachment(inline); setAttachmentFailed(false); const previous = tail.current;
    const delivery = (async () => {
      try {
        if (!await previous) throw new Error("Card edits are pending.");
        const uploadId = await api.pickAttachment!(card.cardId, inline, lifetime.current.signal); lifetime.current.signal.throwIfAborted();
        if (uploadId) {
          if (AppState.currentState !== "active") throw new Error("Mail attachment view is not active.");
          const response = await api.dispatch({ sessionId: card.sessionId, cardId: card.cardId, uploadId, actionId: `mail:${inline ? "image" : "attach"}:${mail.key}`, formValues: extensionCardFormValuesToEntries(values.current) }, { signal: lifetime.current.signal });
          if (!response.accepted) throw new Error("Mail attachment unavailable.");
        }
        if (!lifetime.current.signal.aborted) { if (uploadId) releaseExtensionCardFormDelivery(scope, card.cardId); setRetryAttachment(undefined); setAttachmentFailed(false); setFailed(false); retry(value => value + 1); } return true;
      } catch { if (!lifetime.current.signal.aborted) setAttachmentFailed(true); return false; }
      finally { if (!lifetime.current.signal.aborted) setBusy(false); }
    })();
    tail.current = delivery; trackExtensionCardFormDelivery(scope, attachmentDeliveryKey, delivery);
  };
  const openLink = (url: string) => Alert.alert(copy.openLink, url, [{ text: copy.cancel, style: "cancel" }, { text: copy.confirm, onPress: () => {
    if (!api || !canAct || AppState.currentState !== "active") return;
    void api.authorizeLink({ sessionId: card.sessionId, cardId: card.cardId, url }, { signal: lifetime.current.signal }).then(async result => {
      lifetime.current.signal.throwIfAborted(); if (!result.authorized || AppState.currentState !== "active") throw new Error("Link unavailable.");
      if (!await previewMail?.(url)) { lifetime.current.signal.throwIfAborted(); if (AppState.currentState === "active") await Linking.openURL(url); }
    }).catch(() => { if (!lifetime.current.signal.aborted) setFailed(true); });
  } }]);
  const content = <>
    {fields.length > 0 && <MobileExtensionCardFields fields={fields} values={model.values} colors={colors} copy={copy} disabled={readOnly || locked} onChange={save} foreground={foreground} images={inlineImages} onAttachment={api?.pickAttachment ? attach : undefined} />}
    {foreground && <Poster html={extensionCardPosterMedia(fields.length ? omitExtensionCardFormPreview(html) : snapshot?.working && snapshot.animatedHtml ? snapshot.animatedHtml : html, media)} colors={colors} height={card.height} disabled={!canAct || locked} busyState={busyState} pendingSend={mail?.pendingSend && busyState?.actionId !== `mail:now:${mail.key}` ? mail.pendingSend : null} audioLabel={mobileMessage(locale, "preview.mediaPlay")}
      onAction={(action, placeholder, pendingLabel) => { if (!canAct || locked) return;
        if (onShortcut && snapshot?.taskShortcut?.actionId === action && snapshot.taskShortcut.cardId === card.cardId) {
          if (!onShortcut(snapshot.taskShortcut)) setFailed(true);
          return;
        }
        if (pickers.has(action)) setPickedAction({ action, html });
        else if (placeholder !== undefined) setPrompt({ action, html, placeholder, value: "", ...(pendingLabel ? { pendingLabel } : {}) }); else void act(action, "", undefined, pendingLabel); }} onLink={url => {
        if (!canAct || locked || lifetime.current.signal.aborted || AppState.currentState !== "active") return;
        const target = parseExtensionCardSessionLink(url);
        if (target) {
          if (!host.openSession?.(card.sessionId, target)) setFailed(true);
        } else if (/^https?:\/\//iu.test(url)) openLink(url);
      }}
      onMedia={uri => { if (!api || !canAct) return; if (/\.(mp3|wav|m4a)$/u.test(uri)) host.playAudio?.(`${card.cardId}:${uri}`); else void api.previewMedia?.(card.cardId, uri).catch(() => setFailed(true)); }} />}
    {(busyState?.slow || pendingNotice) && (
      <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: pendingNotice?.kind === "rejected" ? colors.ink : colors.muted }]}>
        {busyState?.slow
          ? copy.actionSlow
          : pendingNotice?.kind === "rejected"
            ? (pendingNotice.note ?? copy.actionRejected)
            : copy.actionUnconfirmed}
      </Text>
    )}
    {canAct && api?.prepareAudio && extensionCardAudioUris(html).map(uri => host.audioOwner === `${card.cardId}:${uri}` ? <CardAudio key={uri} api={api} cardId={card.cardId} uri={uri} colors={colors} locale={locale} /> : null)}
  </>;
  return <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
    <View style={styles.header}><Text style={[styles.title, { color: colors.muted }]}>{card.extensionName}</Text>
      {(locked || snapshot?.working) && <ActivityIndicator color={colors.accent} size="small" />}
      {fields.length > 0 && <Pressable accessibilityRole="button" onPress={() => setExpanded(true)} style={styles.control}><Text style={{ color: colors.muted }}>{copy.expand}</Text></Pressable>}
    </View>
    {!api && <Text style={[styles.notice, { color: colors.muted }]}>{copy.readOnly}</Text>}
    {snapshot?.hostAuthorization && <Text style={[styles.notice, { color: colors.muted }]}>{locale === "zh-CN" ? "请在 Joko 电脑端连接此账户。" : "Open Joko Desktop to connect this account."}</Text>}
    {(failed || attachmentFailed) && <View style={styles.failure}><Text accessibilityRole="alert" style={[styles.failureText, { color: colors.negative }]}>{copy.failed}</Text>
      <Pressable accessibilityRole="button" disabled={busy} style={styles.control} onPress={() => { if (recoveringAction.current || retryRead.current) retry(value => value + 1); else if (attachmentFailed && retryAttachment !== undefined) { tail.current = Promise.resolve(true); attach(retryAttachment); } else if (readExtensionCardFormChange(html) && !readOnly) save(values.current); else retry(value => value + 1); }}><Text style={{ color: colors.accent }}>{copy.retry}</Text></Pressable>
      {attachmentFailed && <Pressable accessibilityRole="button" disabled={busy} style={styles.control} onPress={() => { if (scope) releaseExtensionCardFormDelivery(scope, attachmentDeliveryKey); setRetryAttachment(undefined); setAttachmentFailed(false); }}><Text style={{ color: colors.muted }}>{copy.cancel}</Text></Pressable>}
    </View>}
    {!expanded && content}
    {picker && <Modal visible presentationStyle="pageSheet" onRequestClose={() => setPickedAction(undefined)}>
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.surface }]}><ScrollView keyboardShouldPersistTaps="handled">
        <MobileTaskModelGroupPicker transport={api?.modelGroups?.()} colors={colors} locale={locale} disabled={busy}
          onSelect={group => { if (group) void act(picker.actionId, "", { group }); }} />
        <MobileNewTaskModelSelector models={api?.modelRoutes?.() ?? []} favorites={undefined} disabled={busy} colors={colors} locale={locale}
          value={picker.current ? { ...picker.current, effortId: picker.current.effort } : undefined}
          onSelect={selection => act(picker.actionId, "", { selection })} />
        {picker.clearAction && <Pressable accessibilityRole="button" disabled={busy} style={styles.control}
          onPress={() => void act(picker.clearAction!.id, "", {})}><Text style={{ color: colors.accent }}>{picker.clearAction.label}</Text></Pressable>}
        <Pressable accessibilityRole="button" style={styles.control} onPress={() => setPickedAction(undefined)}><Text style={{ color: colors.muted }}>{copy.cancel}</Text></Pressable>
      </ScrollView></SafeAreaView>
    </Modal>}
    <Modal visible={expanded} presentationStyle="pageSheet" onRequestClose={() => setExpanded(false)}>
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.surface }]}><View style={styles.header}><Text style={[styles.title, { color: colors.ink }]}>{copy.preview}</Text>
        <Pressable accessibilityRole="button" style={styles.control} onPress={() => setExpanded(false)}><Text style={{ color: colors.accent }}>{copy.close}</Text></Pressable></View>
        <ScrollView keyboardShouldPersistTaps="handled">{content}</ScrollView>
      </SafeAreaView>
    </Modal>
    <Modal visible={Boolean(prompt)} presentationStyle="pageSheet" onRequestClose={() => setPrompt(undefined)}>
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.surface }]}><View style={styles.header}><Text style={[styles.title, { color: colors.ink }]}>{copy.prompt}</Text>
        <Pressable accessibilityRole="button" style={styles.control} onPress={() => setPrompt(undefined)}><Text style={{ color: colors.accent }}>{copy.cancel}</Text></Pressable></View>
        <TextInput autoFocus multiline maxLength={2000} accessibilityLabel={copy.prompt} placeholder={prompt?.placeholder} placeholderTextColor={colors.muted}
          value={prompt?.value ?? ""} style={[styles.prompt, { color: colors.ink, borderColor: colors.border }]} onChangeText={value => setPrompt(previous => previous ? { ...previous, value } : previous)} />
        <Pressable accessibilityRole="button" style={styles.control} disabled={!canAct || locked || !prompt?.value.trim()} onPress={() => {
          if (!prompt?.value.trim() || locked || !canAct || AppState.currentState !== "active") return;
          setPrompt(undefined); void act(prompt.action, prompt.value.trim(), undefined, prompt.pendingLabel);
        }}><Text style={{ color: colors.accent }}>{copy.confirm}</Text></Pressable>
      </SafeAreaView>
    </Modal>
  </View>;
}
let nextDocument = 0;
function Poster({ html, colors, height, disabled, busyState, pendingSend, onAction, onLink, onMedia, audioLabel }: { html: string; colors: Colors; height: number; disabled: boolean; busyState: ExtensionCardBusyState | null; pendingSend: { deadline: number; label: string; cancelLabel: string; sendNowLabel: string } | null;
  onAction(action: string, placeholder?: string, pendingLabel?: string): void; onLink(url: string): void; onMedia(uri: string): void; audioLabel: string }) {
  const busyKey = busyState ? `${busyState.actionId}\n${busyState.label ?? ""}` : "";
  const id = useMemo(() => ++nextDocument, [html, busyKey, colors.ink, colors.muted, colors.border, colors.surface]), settled = useRef(false), [measured, setMeasured] = useState(height);
  const alive = useRef(false); useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const source = useMemo(() => ({ baseUrl: "about:blank", html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'none'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;background:transparent;color:${colors.ink};font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}:root{--text:${colors.ink};--text-soft:${colors.muted};--line:${colors.border};--surface:${colors.surface};--accent:${colors.accent};--accent-ink:${colors.dark ? colors.background : colors.ink}}*{box-sizing:border-box}img{max-width:100%;height:auto}button{font:inherit;min-height:44px!important;padding:8px 12px;border:1px solid var(--line);border-radius:${mobileRadius.control}px;background:var(--surface);color:var(--text)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}</style>${html}` }), [id, colors]);
  const liveDocument = useRef({ id, disabled });
  liveDocument.current = { id, disabled };
  const lastSource = useRef(source); if (lastSource.current !== source) { lastSource.current = source; settled.current = false; }
  const script = `(function(){var id=${JSON.stringify(id)};var busy=${JSON.stringify(busyState ? { actionId: busyState.actionId, label: busyState.label ?? "" } : null)};document.querySelectorAll('div[data-joko-audio]').forEach(function(slot){var b=document.createElement('button');b.type='button';b.textContent=${JSON.stringify(audioLabel)};b.setAttribute('data-joko-media',slot.getAttribute('data-joko-audio'));slot.replaceChildren(b)});document.querySelectorAll('[data-joko-action],[data-joko-link],img[data-joko-image]').forEach(function(el){if(el.tagName!=='BUTTON'){el.tabIndex=0;el.setAttribute('role','button')}});${pendingSend ? mobileMailSendCountdown(pendingSend) : ""}if(busy){document.querySelectorAll('[data-joko-action]').forEach(function(el){el.setAttribute('aria-disabled','true');el.style.pointerEvents='none';if(el.getAttribute('data-joko-action')!==busy.actionId){el.style.opacity='0.5';return}el.setAttribute('aria-busy','true');if(busy.label){if(!el.textContent.trim()&&el.hasAttribute('aria-label')){el.setAttribute('aria-label',busy.label)}else{el.textContent=busy.label}}})}function activate(e){e.preventDefault();if(!e.isTrusted)return;var el=e.target.closest('[data-joko-action],[data-joko-link]');if(el){if(el.hasAttribute('disabled')||el.getAttribute('aria-disabled')==='true')return;window.ReactNativeWebView.postMessage(JSON.stringify({type:'action',id:id,action:el.hasAttribute('data-joko-session-link')?null:el.getAttribute('data-joko-action'),prompt:el.getAttribute('data-joko-prompt'),pendingLabel:el.getAttribute('data-joko-pending-label'),link:el.getAttribute('data-joko-session-link')||el.getAttribute('data-joko-link')}));return}el=e.target.closest('[data-joko-media],img[data-joko-image]');if(el)window.ReactNativeWebView.postMessage(JSON.stringify({type:'media',id:id,uri:el.getAttribute('data-joko-media')||el.getAttribute('data-joko-model')||el.getAttribute('data-joko-image')}))}document.addEventListener('click',activate);document.addEventListener('keydown',function(e){if((e.key==='Enter'||e.key===' ')&&e.target.tagName!=='BUTTON')activate(e)});function fit(){window.ReactNativeWebView.postMessage(JSON.stringify({type:'height',id:id,height:Math.max(document.body.scrollHeight,document.documentElement.scrollHeight)}))}if(window.ResizeObserver)new ResizeObserver(fit).observe(document.body);fit()})();true;`;
  return <WebView key={id} source={source} originWhitelist={["*"]} style={{ height: Math.min(900, Math.max(44, measured)), backgroundColor: colors.surface }}
    javaScriptEnabled injectedJavaScript={script} onShouldStartLoadWithRequest={request => !settled.current && request.url === "about:blank"}
    onLoadEnd={() => { settled.current = true; }} scrollEnabled={measured >= 900} javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
    allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} mediaCapturePermissionGrantType="deny"
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false} incognito cacheEnabled={false}
    onMessage={event => {
      if (!alive.current || liveDocument.current.id !== id || event.nativeEvent.data.length > 4096) return;
      try {
        const data = JSON.parse(event.nativeEvent.data);
        if (data.id !== id) return;
        if (data.type === "height" && typeof data.height === "number" && Number.isFinite(data.height)) setMeasured(Math.min(900, Math.max(44, Math.ceil(data.height))));
        if (disabled || liveDocument.current.disabled || AppState.currentState !== "active") return;
        if (data.type === "media" && typeof data.uri === "string" && /^joko-media:\/\/blobs\/[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp|glb|mp3|wav|m4a)$/u.test(data.uri)) { onMedia(data.uri); return; }
        if (data.type !== "action") return;
        if (typeof data.link === "string" && parseExtensionCardSessionLink(data.link)) {
          // The sanitizer serializes these bounded identifiers verbatim. Ignore a
          // bridge message for a link outside the currently displayed card.
          if (html.includes(` data-joko-session-link="${data.link}"`) || html.includes(` data-joko-link="${data.link}"`)) onLink(data.link);
          return;
        }
        if (typeof data.action === "string" && /^[A-Za-z0-9_:-]{1,128}$/u.test(data.action)) {
          onAction(
            data.action,
            typeof data.prompt === "string" ? data.prompt.slice(0, 128) : undefined,
            normalizeExtensionCardPendingLabel(data.pendingLabel),
          );
        }
        else if (typeof data.link === "string" && data.link.length <= 2048) onLink(data.link);
      } catch { /* Untrusted or stale documents cannot dispatch. */ }
    }} />;
}
function CardAudio({ api, cardId, uri, colors, locale }: { api: MobileExtensionCardApi; cardId: string; uri: string; colors: Colors; locale: MobileSupportedLocale }) {
  const [source, setSource] = useState<Awaited<ReturnType<NonNullable<MobileExtensionCardApi["prepareAudio"]>>>>(), [failed, setFailed] = useState(false), [attempt, retry] = useState(0);
  useEffect(() => {
    const abort = new AbortController(); let source: Awaited<ReturnType<NonNullable<MobileExtensionCardApi["prepareAudio"]>>> | undefined;
    setSource(undefined); setFailed(false);
    void api.prepareAudio!(cardId, uri, abort.signal).then(value => { source = value; if (abort.signal.aborted) void value.release(); else setSource(value); }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => { abort.abort(); if (source) void source.release(); };
  }, [api, cardId, uri, attempt]);
  return source ? <MobileMediaPlayer background={colors.background} border={colors.border} ink={colors.ink} instanceId={source.instanceId} kind="audio" locale={locale} mediaType={source.mediaType} surface={colors.surface} title={mobileMessage(locale, "preview.audioTitle")} uri={source.uri} />
    : failed ? <Pressable accessibilityRole="button" style={styles.control} onPress={() => retry(value => value + 1)}><Text style={{ color: colors.accent }}>{mobileExtensionCardMessages(locale).retry}</Text></Pressable> : <ActivityIndicator color={colors.accent} />;
}
const styles = StyleSheet.create({ fill: { flex: 1 }, card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control, overflow: "hidden", marginVertical: 12 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44, paddingHorizontal: 16, paddingVertical: 4 }, title: { flex: 1, fontSize: 13, fontWeight: "500" },
  control: { minHeight: 44, minWidth: 44, paddingHorizontal: 8, alignItems: "center", justifyContent: "center", alignSelf: "flex-end" }, notice: { paddingHorizontal: 16, paddingVertical: 8, fontSize: 12 },
  failure: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16 }, failureText: { flex: 1, fontSize: 12, lineHeight: 18 },
  prompt: { minHeight: 160, margin: 16, padding: 12, borderWidth: 1, borderRadius: mobileRadius.control, fontSize: 16, textAlignVertical: "top" }
});
