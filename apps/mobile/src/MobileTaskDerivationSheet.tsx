import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { AppState } from "./mobile-app-state";
import { SafeAreaView } from "react-native-safe-area-context";
import type { MobileMessageForkResult, MobileTaskCloneControls, MobileTaskCloneResult } from "./mobile-client";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { MobileNewTaskModelSelector } from "./MobileNewTaskModelSelector";
import type { MobileModelRoute } from "./mobile-runtime-controls";
import type { MobileNewTaskSourceSelection } from "./mobile-new-task-model-memory";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";

export function MobileTaskDerivationSheet({ visible, kind, controls, busy, colors, locale, onClose, onSubmit, onOpen, onError, readSourceModel }: {
  readonly visible: boolean; readonly kind: "clone" | "fork";
  readonly controls?: Omit<MobileTaskCloneControls, "canClone"> & { readonly canDerive: boolean; readonly restoreInput?: boolean;
    readonly canNativeFork?: boolean; readonly historyModels?: readonly MobileModelRoute[] };
  readonly busy: boolean;
  readonly colors: MobileInteractionSheetColors; readonly locale: MobileSupportedLocale;
  readonly onClose: () => void;
  readonly readSourceModel?: (authorityKey: string, signal: AbortSignal) => Promise<MobileNewTaskSourceSelection | undefined>;
  readonly onSubmit: (authorityKey: string, name: string, signal: AbortSignal, historyTarget?: MobileNewTaskSourceSelection) => Promise<MobileTaskCloneResult | MobileMessageForkResult>;
  readonly onOpen: (sessionId: string) => void; readonly onError: (message: string) => void;
}) {
  const [owner, setOwner] = useState<string>();
  const [name, setName] = useState("");
  const [settling, setSettling] = useState(false);
  const [notice, setNotice] = useState<"unknown" | "failed" | "draftFailed">();
  const [created, setCreated] = useState<string>();
  const [history, setHistory] = useState(false);
  const [computer, setComputer] = useState<string>();
  const [selection, setSelection] = useState<MobileNewTaskSourceSelection>();
  const suggestion = useRef<AbortController | undefined>(undefined);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const request = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(true);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const active = visible && foreground && owner !== undefined && owner === controls?.surfaceOwnerKey;
  const activeRef = useRef(active);
  activeRef.current = active;
  const close = (): void => { suggestion.current?.abort(); request.current?.abort(); closeRef.current(); };

  useEffect(() => {
    if (visible && controls) {
      setOwner(controls.surfaceOwnerKey);
      setHistory(kind === "fork" && controls.canNativeFork === false);
      setComputer(undefined);
      setSelection(undefined);
      if (kind === "fork" && controls.canNativeFork === false && controls.historyModels?.length && readSourceModel) {
        const lookup = new AbortController();
        suggestion.current = lookup;
        void readSourceModel(controls.authorityKey, lookup.signal).then(source => {
          if (!source || lookup.signal.aborted || request.current) return;
          const route = controls.historyModels?.find(row => row.backendId === source.backendId
            && row.providerId === source.providerId && row.modelId === source.modelId);
          if (!route) return;
          setComputer(route.source?.nodeId || route.backendId);
          setSelection(source);
        }).catch(() => { /* An explicit destination remains available. */ });
      }
      setName(mobileMessage(locale, `${kind}.defaultName`, { name: controls.sourceName.slice(0, 105) }));
      setNotice(undefined); setCreated(undefined); setSettling(false);
    } else { request.current?.abort(); setOwner(undefined); }
    return () => { suggestion.current?.abort(); };
  }, [visible]);
  useEffect(() => {
    if (visible && owner && owner !== controls?.surfaceOwnerKey) close();
  }, [visible, owner, controls?.surfaceOwnerKey]);
  useEffect(() => {
    mounted.current = true;
    const listener = AppState.addEventListener("change", (state) => {
      setForeground(state === "active");
      if (state !== "active") close();
    });
    return () => { mounted.current = false; request.current?.abort(); listener.remove(); };
  }, []);

  const confirm = async (): Promise<void> => {
    if (!active || !controls?.canDerive || busy || request.current || !name.trim() || created || notice === "unknown"
      || (history && !validSelection)) return;
    const controller = new AbortController();
    request.current = controller; setSettling(true); setNotice(undefined);
    try {
      const result = await (history ? onSubmit(controls.authorityKey, name, controller.signal, selection) : onSubmit(controls.authorityKey, name, controller.signal));
      if (controller.signal.aborted || !mounted.current || !activeRef.current || request.current !== controller) return;
      if (result.kind === "cloned" || result.kind === "forked") {
        setCreated(result.sessionId);
        if (result.kind === "forked" && !result.draftRestored) setNotice("draftFailed");
      } else if (result.kind === "unknown") setNotice("unknown");
      else if (result.kind === "rejected") setNotice("failed");
    } catch (error) {
      if (!controller.signal.aborted && mounted.current && activeRef.current) onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request.current === controller) request.current = undefined;
      if (mounted.current && activeRef.current) setSettling(false);
    }
  };
  const button = (label: string, action: () => void, disabled = false) => <Pressable accessibilityRole="button"
    accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={action}
    style={[styles.button, { backgroundColor: colors.accent }, disabled && styles.disabled]}>
    <Text style={[styles.buttonText, { color: mobileAccentInk }]}>{label}</Text>
  </Pressable>;
  const computers = new Map<string, { name: string; models: MobileModelRoute[] }>();
  for (const route of controls?.historyModels ?? []) {
    const id = route.source?.nodeId || route.backendId;
    const destination = computers.get(id) ?? { name: route.source?.nodeName || route.backendName || route.source?.displayName || route.backendId, models: [] };
    destination.models.push(route);
    computers.set(id, destination);
  }
  const activeComputer = computer ?? (computers.size === 1 ? computers.keys().next().value : undefined);
  const routes = activeComputer === undefined ? undefined : computers.get(activeComputer)?.models;
  const validSelection = !!selection && routes?.some(route => route.backendId === selection.backendId
    && route.providerId === selection.providerId && route.modelId === selection.modelId);
  const locked = busy || settling || !!created || notice === "unknown";
  return <Modal visible={active} animationType="slide" onRequestClose={close}>
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.background }]}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, `${kind}.title`)}</Text>
        <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale, `${kind}.body`, { name: controls?.sourceName ?? "" })}</Text>
        {kind === "fork" && !!controls?.historyModels?.length && <View style={{ gap: 8 }}>
          {([false, true] as const).map(useHistory => (useHistory || controls.canNativeFork !== false) && <Pressable key={String(useHistory)}
            accessibilityRole="radio" accessibilityLabel={mobileMessage(locale, useHistory ? "fork.history" : "fork.native")}
            accessibilityState={{ checked: history === useHistory, disabled: locked }} disabled={locked}
            style={[styles.input, { borderColor: history === useHistory ? colors.accent : colors.border }]} onPress={() => setHistory(useHistory)}>
            <Text style={{ color: colors.ink }}>{mobileMessage(locale, useHistory ? "fork.history" : "fork.native")}</Text>
          </Pressable>)}
          {history && computers.size > 1 && [...computers].map(([id, destination]) => <Pressable key={id}
            accessibilityRole="radio" accessibilityLabel={destination.name} accessibilityState={{ checked: activeComputer === id, disabled: locked }}
            disabled={locked} style={[styles.input, { borderColor: activeComputer === id ? colors.accent : colors.border }]}
            onPress={() => { suggestion.current?.abort(); if (computer !== id) { setComputer(id); setSelection(undefined); } }}>
            <Text style={{ color: colors.ink }}>{destination.name}</Text>
          </Pressable>)}
          {history && routes && <View onTouchStart={() => suggestion.current?.abort()}>
            <MobileNewTaskModelSelector key={activeComputer} models={routes} value={selection} favorites={undefined}
              colors={colors} locale={locale} disabled={locked} onSelect={async value => { suggestion.current?.abort(); setSelection(value); }} />
          </View>}
        </View>}
        {kind === "fork" && controls?.restoreInput && <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale, history ? "fork.historyDraft" : "fork.restoreInput")}</Text>}
        <TextInput accessibilityLabel={mobileMessage(locale, `${kind}.name`)} value={name} maxLength={120}
          editable={!busy && !settling && !created} onChangeText={setName}
          style={[styles.input, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />
        {notice && <Text accessibilityLiveRegion="polite" style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale,
          notice === "draftFailed" ? "fork.draftFailed" : `${kind}.${notice}`)}</Text>}
        {created ? button(mobileMessage(locale, `${kind}.open`), () => { if (activeRef.current) onOpen(created); })
          : button(mobileMessage(locale, settling ? `${kind}.working` : `${kind}.confirm`), () => void confirm(),
            busy || settling || Boolean(request.current) || notice === "unknown" || !controls?.canDerive || !name.trim() || (history && !validSelection))}
        {button(mobileMessage(locale, "common.close"), close)}
      </ScrollView>
    </SafeAreaView>
  </Modal>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 }, content: { padding: 20, gap: 18 }, title: { fontSize: 22, fontWeight: "700" },
  body: { fontSize: 15, lineHeight: 22 }, input: { minHeight: 48, borderWidth: 1, borderRadius: mobileRadius.control, padding: 12, fontSize: 16 },
  button: { minHeight: 48, borderRadius: mobileRadius.control, justifyContent: "center", alignItems: "center", padding: 12 },
  buttonText: { fontSize: 15, fontWeight: "700" }, disabled: { opacity: 0.5 }
});
