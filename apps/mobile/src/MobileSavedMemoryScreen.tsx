import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Alert, BackHandler, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { CapabilitySupport, SavedMemoryEditor, partnerMemoryMessages, validMemoryDraft,
  type MemorySettings, type SavedMemoryEntry, type SavedMemoryScope } from "@joko/contracts";
import type { MobileSavedMemoryApi } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { MobileMarkdownMessage } from "./MobileMarkdownMessage";
import type { MobileSettingsColors } from "./MobileSettingsScreen";
import { mobileRadius } from "./mobile-surface-style";

const kinds = ["user", "feedback", "project", "reference"] as const;
const idle = () => undefined;
const noSubscription = () => idle;

export function MobileSavedMemoryScreen({ api, colors, locale, pending, onBack }: {
  api: MobileSavedMemoryApi; colors: MobileSettingsColors; locale: MobileSupportedLocale; pending: boolean; onBack(): void;
}) {
  const m = partnerMemoryMessages(locale), zh = locale === "zh-CN";
  const [settings, setSettings] = useState<MemorySettings>();
  const [scopes, setScopes] = useState<readonly SavedMemoryScope[]>();
  const [target, setTarget] = useState(""), [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState<{ scope: SavedMemoryScope; query: string; entries: readonly SavedMemoryEntry[] }>();
  const [selected, setSelected] = useState<SavedMemoryEntry>(), [editor, setEditor] = useState<SavedMemoryEditor>();
  const edit = useSyncExternalStore<ReturnType<SavedMemoryEditor["snapshot"]> | undefined>(editor?.subscribe ?? noSubscription, editor?.snapshot ?? idle);
  const [confirm, setConfirm] = useState(false), [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const scope = scopes?.find(row => (row.targetId ?? "") === target);
  const entries = loaded && loaded.scope === scope && loaded.query === query ? loaded.entries : undefined;
  const title = m.settings;
  const toggle = zh ? "启用 Maker 记忆" : "Enable Maker Memory";
  const current = useRef(api); current.current = api;
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => editor?.activate(), [editor]);
  useEffect(() => {
    const abort = new AbortController(), { signal } = abort;
    // Reconcile an unknown switch receipt without replacing a draft or its original scope.
    void current.current.settings(signal).then(result => {
      if (!signal.aborted) setSettings(result);
    }).catch(() => { if (!signal.aborted) setError(true); });
    return () => abort.abort();
  }, [api.ownerKey, pending, refresh]);
  useEffect(() => {
    if (!settings?.savedEntriesAvailable) return;
    const abort = new AbortController(), { signal } = abort;
    void current.current.scopes(signal).then(rows => {
      if (signal.aborted) return;
      setScopes(rows);
      setTarget(id => rows.some(row => (row.targetId ?? "") === id) ? id : rows[0]?.targetId ?? "");
    }).catch(() => { if (!signal.aborted) setError(true); });
    return () => abort.abort();
  }, [api.ownerKey, settings?.savedEntriesAvailable, refresh]);
  useEffect(() => {
    if (!scope) return;
    const abort = new AbortController(), { signal } = abort;
    void current.current.browse(scope, { case: "query", value: query }, signal).then(rows => {
      if (!signal.aborted) setLoaded({ scope, query, entries: rows });
    }).catch(() => { if (!signal.aborted) setError(true); });
    return () => abort.abort();
  }, [scope, query]);
  const reload = () => {
    setError(false); setConfirm(false); setLoaded(undefined); setScopes(undefined); setSettings(undefined);
    setSelected(undefined); setRefresh(value => value + 1);
  };
  const act = async (run: (signal: AbortSignal) => Promise<void>) => {
    if (request.current) return;
    const active = new AbortController(); request.current = active; setBusy(true); setError(false);
    try { await run(active.signal); }
    catch { if (!active.signal.aborted) setError(true); }
    finally { if (!active.signal.aborted) { request.current = undefined; setBusy(false); } }
  };
  const open = (row: SavedMemoryEntry) => {
    if (!scope || !entries?.includes(row)) return;
    void act(async signal => {
      const [entry] = await api.browse(scope, { case: "entryId", value: row.entryId }, signal);
      if (signal.aborted) return;
      if (!entry || entry.entryId !== row.entryId || entry.body === undefined) { setError(true); return; }
      setSelected(entry);
    });
  };
  const back = async () => {
    if (busy || edit?.saving) return;
    if (editor) {
      const finish = () => {
        if (!editor.active) return;
        const detail = editor.snapshot().latest ?? editor.snapshot().entry;
        setSelected(detail); setEditor(undefined);
        if (detail.revision !== selected?.revision) setLoaded(undefined);
      };
      if (await editor.save()) finish();
      else if (editor.active) Alert.alert(m.title, m.discardBody, [
        { text: m.cancel, style: "cancel" }, { text: m.discard, style: "destructive", onPress: finish }
      ]);
    } else if (confirm) setConfirm(false);
    else if (selected) { if (loaded && !error) setSelected(undefined); else reload(); }
    else onBack();
  };
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { void back(); return true; });
    return () => subscription.remove();
  });
  const action = (label: string, press: () => void, disabled = false, danger = false) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} accessibilityState={{ disabled }} onPress={press}
      style={[styles.button, { borderColor: colors.border, opacity: disabled ? 0.45 : 1 }]}>
      <Text style={{ color: danger ? colors.negative : colors.ink }}>{label}</Text>
    </Pressable>;
  const field = [styles.field, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }];
  const date = (row: SavedMemoryEntry) => row.updatedAt ? timestampDate(row.updatedAt).toLocaleString(locale) : "";
  const muted = { color: colors.muted }, ink = { color: colors.ink };
  const notice = (text: string) => <Text accessibilityRole="alert" style={{ color: colors.negative }}>{text}</Text>;

  return <View style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
    <View style={styles.header}>
      {action(m.back, () => void back(), busy || edit?.saving)}
      <Text accessibilityRole="header" style={[styles.title, ink]}>{title}</Text>
      {!selected && action(m.refresh, reload, busy)}
    </View>
    <ScrollView key={editor ? "edit" : selected ? "detail" : "list"} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
      contentContainerStyle={styles.content}>
      {error && notice(m.failed)}
      {(busy || !settings && !error || edit?.saving) && <ActivityIndicator color={colors.accent} accessibilityLabel={m.loading} />}
      {settings && !selected && <View style={styles.row}>
        <Text style={[styles.title, ink]}>{toggle}</Text>
        <Switch accessibilityLabel={toggle} value={settings.makerEnabled}
          disabled={busy || pending || settings.makerSupport !== CapabilitySupport.SUPPORTED}
          onValueChange={value => { if (!pending && !busy) void act(async signal => {
            const result = await api.setEnabled(value, signal);
            if (!signal.aborted) setSettings(result);
          }); }} />
      </View>}
      {pending && !busy && notice(m.unknown)}
      {settings && !settings.makerEnabled && <Text style={muted}>{m.disabled}</Text>}
      {scope?.projectPath && <Text selectable style={muted}>{scope.projectPath}</Text>}
      {edit && editor ? <>
        {edit.latest && <>
          {notice(m.changed)}
          <Text style={[styles.title, ink]}>{edit.latest.title}</Text>
          <Text selectable style={ink}>{edit.latest.body}</Text>
          <View style={styles.row}>
            {action(m.useLatest, () => editor.useLatest(), edit.saving)}
            {action(m.keepMine, () => void editor.keepMine(), edit.saving || !validMemoryDraft(edit.draft))}
          </View>
        </>}
        <Text style={muted}>{m.titleField}</Text>
        <TextInput accessibilityLabel={m.titleField} value={edit.draft.title} maxLength={100} style={field}
          onChangeText={value => editor.change({ title: value })} />
        <Text style={muted}>{m.bodyField}</Text>
        <TextInput accessibilityLabel={m.bodyField} value={edit.draft.body} multiline style={[...field, styles.body]}
          onChangeText={value => editor.change({ body: value })} />
        {!validMemoryDraft(edit.draft) && notice(m.invalid)}
        {edit.failure !== undefined && notice(m.failed)}
        {edit.saved && <Text accessibilityLiveRegion="polite" style={muted}>{m.saved}</Text>}
        {action(zh ? "保存" : "Save", () => void editor.save(), edit.saving || !!edit.latest || !editor.dirty || !validMemoryDraft(edit.draft))}
      </> : selected && scope ? <>
        <Text accessibilityRole="header" style={[styles.title, ink]}>{selected.title}</Text>
        <Text style={muted}>{date(selected)}</Text>
        <MobileMarkdownMessage text={selected.body ?? ""} colors={colors} locale={locale}
          ownerKey={JSON.stringify([api.ownerKey, scope.targetId, selected.entryId, selected.revision.toString()])} />
        {confirm ? <>
          <Text style={ink}>{zh ? "确认删除这条记忆？" : "Delete this memory?"}</Text>
          <View style={styles.row}>
            {action(m.cancel, () => setConfirm(false), busy)}
            {action(m.confirm, () => void act(async signal => {
              await api.change(scope, selected, undefined, signal);
              if (!signal.aborted) reload();
            }), busy || error, true)}
          </View>
        </> : <View style={styles.row}>
          {action(m.edit, () => setEditor(new SavedMemoryEditor(api, scope, selected, false)), busy || error)}
          {action(m.remove, () => setConfirm(true), busy || error, true)}
        </View>}
      </> : settings?.savedEntriesAvailable ? <>
        <Text style={[styles.title, ink]}>{m.title}</Text>
        <View style={styles.row}>{scopes?.map(item => {
          const label = (item.targetId ? item.displayName : m.user) + " · " + item.count;
          return <Pressable key={item.targetId ?? ""} accessibilityRole="button" accessibilityLabel={label}
            accessibilityState={{ selected: scope === item, disabled: busy }} disabled={busy}
            style={[styles.button, { borderColor: scope === item ? colors.accent : colors.border }]}
            onPress={() => { setQuery(""); setTarget(item.targetId ?? ""); setError(false); }}>
            <Text style={ink}>{label}</Text>
          </Pressable>;
        })}</View>
        <TextInput accessibilityLabel={m.search} style={field} placeholder={m.search} placeholderTextColor={colors.muted}
          maxLength={200} value={query} editable={!busy} onChangeText={value => { setQuery(value); setError(false); }} />
        {!error && (!scopes || scope && !entries) && <Text style={muted}>{m.loading}</Text>}
        {(scopes?.length === 0 || entries?.length === 0) && <Text style={muted}>{query.trim() ? m.noResults : m.empty}</Text>}
        {kinds.map(kind => {
          const items = entries?.filter(row => row.kind === kind);
          return items?.length ? <View key={kind} style={styles.group}>
            <Text accessibilityRole="header" style={[styles.title, ink]}>{m[kind]} · {items.length}</Text>
            {items.map(row => <Pressable accessibilityRole="button" key={row.entryId} accessibilityLabel={row.title} disabled={busy}
              onPress={() => open(row)} style={[styles.entry, { borderColor: colors.border, backgroundColor: colors.surface }]}>
              <Text style={ink}>{row.title}</Text>
              {!!row.description && <Text numberOfLines={2} style={muted}>{row.description}</Text>}
              {!!row.updatedAt && <Text style={muted}>{date(row)}</Text>}
            </Pressable>)}
          </View> : null;
        })}
      </> : null}
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12 },
  content: { padding: 16, gap: 16, paddingBottom: 48 },
  group: { gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 },
  title: { flexShrink: 1, flexGrow: 1, fontSize: 16, fontWeight: "600" },
  button: { minHeight: 44, padding: 12, justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control },
  field: { minHeight: 48, padding: 12, borderWidth: 1, borderRadius: mobileRadius.control },
  body: { minHeight: 144, textAlignVertical: "top" },
  entry: { minHeight: 48, gap: 6, padding: 12, borderWidth: 1, borderRadius: mobileRadius.control }
});
