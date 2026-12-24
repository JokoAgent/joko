import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { memoryReadLabel, openSavedMemoryRead, partnerMemoryMessages, sameSavedMemoryRead, type SavedMemoryRead } from "@joko/contracts";
import type { MobileSavedMemoryApi } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileMarkdownColors } from "./mobile-markdown-rich-html";
import type { TimelineRow } from "./timeline";
import { MobileMarkdownMessage } from "./MobileMarkdownMessage";
import { mobileRadius } from "./mobile-surface-style";

type Loaded = { owner: string; api: MobileSavedMemoryApi; sessionId: string; reads: Map<string, SavedMemoryRead[]> };

export function useMobileMemoryReads(api: MobileSavedMemoryApi | undefined, sessionId: string | undefined,
  rows: readonly TimelineRow[], streaming: boolean) {
  const [loaded, setLoaded] = useState<Loaded>();
  const last = useMemo(() => {
    const result = new Map<string, string>();
    for (const row of rows) {
      if (row.kind === "assistant" && row.completed && row.memoryRunId && !row.optimistic) result.set(row.memoryRunId, row.id);
    }
    return result;
  }, [rows]);
  const query = JSON.stringify([...last.keys()]);
  const owner = api && sessionId ? JSON.stringify([api.ownerKey, sessionId]) : undefined;
  const current = useRef(api); current.current = api;
  useEffect(() => {
    const source = current.current;
    if (!source?.reads || !owner || !sessionId || !last.size) { setLoaded(undefined); return; }
    const abort = new AbortController();
    void source.reads(sessionId, JSON.parse(query) as string[], abort.signal).then(reads => {
      if (!abort.signal.aborted) setLoaded({ owner, api: source, sessionId, reads });
    }).catch(() => { if (!abort.signal.aborted) setLoaded(undefined); });
    return () => abort.abort();
  }, [owner, sessionId, query, streaming]);
  return (row: TimelineRow) => {
    if (!loaded || loaded.owner !== owner || !row.memoryRunId || last.get(row.memoryRunId) !== row.id) return;
    return loaded.reads.has(row.memoryRunId) ? loaded : undefined;
  };
}

export function MobileMemoryReadsFooter({ loaded, runId, locale, colors }: {
  loaded: Loaded; runId: string; locale: MobileSupportedLocale; colors: MobileMarkdownColors;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<SavedMemoryRead>();
  const [opened, setOpened] = useState<Awaited<ReturnType<typeof openSavedMemoryRead>>>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), []);
  const reads = loaded.reads.get(runId), zh = locale === "zh-CN";
  useLayoutEffect(() => {
    if (!selected || (expanded && reads?.some(read => sameSavedMemoryRead(read, selected)))) return;
    request.current?.abort(); request.current = undefined;
    setSelected(undefined); setOpened(undefined); setBusy(false); setFailed(false);
  }, [expanded, reads, selected]);
  if (!reads?.length) return null;
  const toggle = async (read: SavedMemoryRead) => {
    if (request.current) return;
    if (opened && selected && sameSavedMemoryRead(read, selected)) { setSelected(undefined); setOpened(undefined); return; }
    const abort = new AbortController();
    request.current = abort; setSelected(read); setOpened(undefined); setFailed(false); setBusy(true);
    try {
      const current = await openSavedMemoryRead(loaded.api, loaded.sessionId, read, abort.signal);
      if (!abort.signal.aborted) setOpened(current);
    } catch { if (!abort.signal.aborted) setFailed(true); }
    finally { if (!abort.signal.aborted) { request.current = undefined; setBusy(false); } }
  };
  const label = memoryReadLabel(reads.length, zh);
  return <View style={styles.group}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded }} style={styles.line}
      onPress={() => setExpanded(value => !value)}>
      <Text style={{ color: colors.muted }}>{label} {expanded ? "⌃" : "⌄"}</Text>
    </Pressable>
    {expanded && reads.map(read => {
      const scope = read.scope?.targetId ? zh ? "项目" : "Project" : zh ? "个人" : "Personal";
      const active = !!opened && !!selected && sameSavedMemoryRead(read, selected);
      return <View key={JSON.stringify([read.scope?.targetId, read.entryId])}>
        <Pressable accessibilityRole="button" accessibilityLabel={read.title + " · " + scope}
          accessibilityState={{ expanded: active, disabled: busy }} style={styles.line} disabled={busy} onPress={() => void toggle(read)}>
          <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{read.title}</Text>
          <Text style={{ color: colors.muted }}>{scope}</Text>
        </Pressable>
        {active && opened && <View style={[styles.detail, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <MobileMarkdownMessage colors={colors} locale={locale} text={opened.detail.body ?? ""}
            ownerKey={JSON.stringify([loaded.owner, runId, read.entryId, opened.detail.revision.toString()])} />
        </View>}
      </View>;
    })}
    {busy && <ActivityIndicator color={colors.accent} />}
    {failed && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{partnerMemoryMessages(locale).missing}</Text>}
  </View>;
}

const styles = StyleSheet.create({
  group: { gap: 2 },
  line: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8 },
  title: { flexShrink: 1 },
  detail: { padding: 12, borderWidth: 1, borderRadius: mobileRadius.control }
});
