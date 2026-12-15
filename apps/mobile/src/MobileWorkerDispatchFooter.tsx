import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { DISPATCH_LABEL_LIMIT, dispatchLabel, replyAccessBlockKind, replyAccessCopy, workerDispatchCopy, workerDispatchRows,
  type ReplyAccessBlockKind, type WorkerDispatchApi, type WorkerDispatchMessage, type WorkerDispatchReceipt } from "@joko/contracts";
import type { MobileMarkdownColors } from "./mobile-markdown-rich-html";
import type { TimelineRow } from "./timeline";

export function useMobileWorkerDispatches(api: WorkerDispatchApi | undefined, rows: readonly TimelineRow[], streaming: boolean) {
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof workerDispatchRows>>>();
  const owner = api?.ownerKey;
  const query = useMemo(() => JSON.stringify(rows.flatMap(row => row.kind === "assistant" && row.completed && row.text.trim()
    && !row.optimistic && row.dispatchAttemptId && row.memoryRunId ? [[row.id, row.memoryRunId, row.dispatchAttemptId]] : [])), [rows]);
  const current = useRef(api); current.current = api;
  useEffect(() => {
    const source = current.current;
    if (!source || query === "[]") { setLoaded(undefined); return; }
    const abort = new AbortController();
    void workerDispatchRows(source, JSON.parse(query) as WorkerDispatchMessage[], abort.signal).then(result => {
      if (!abort.signal.aborted) setLoaded(result);
    }).catch(() => { if (!abort.signal.aborted) setLoaded(undefined); });
    return () => abort.abort();
  }, [owner, query, streaming]);
  return owner && loaded?.owner === owner ? loaded : undefined;
}

export function MobileWorkerDispatchFooter({ api, rows, zh, colors, disabled, onOpen }: { api: WorkerDispatchApi;
  rows: readonly WorkerDispatchReceipt[]; zh: boolean; colors: MobileMarkdownColors; disabled: boolean; onOpen: (sessionId: string) => void }) {
  const [expanded, setExpanded] = useState(false), [detail, setDetail] = useState<string>();
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), [api.ownerKey, rows, disabled]);
  const copy = workerDispatchCopy(zh);
  const open = async (receipt: WorkerDispatchReceipt) => {
    request.current?.abort();
    const abort = new AbortController(); request.current = abort; setDetail(undefined);
    try {
      const target = await api.resolveDispatch(receipt, abort.signal);
      if (abort.signal.aborted) return;
      if ("sessionId" in target) {
        if (!receipt.deviceId && target.sessionId === receipt.workerSessionId) onOpen(target.sessionId);
      } else if (receipt.deviceId && target.reachable && target.jump
        && target.jump.sessionId === receipt.workerSessionId && api.openPaired) {
        try {
          await api.openPaired(target.jump, abort.signal);
        } catch {
          if (!abort.signal.aborted) {
            setDetail([receipt.label, target.role, target.deviceName, target.reachable ? copy.online : copy.offline].join(" · "));
          }
        }
      } else setDetail([receipt.label, target.role, target.deviceName, target.reachable ? copy.online : copy.offline].join(" · "));
    } catch { if (!abort.signal.aborted) setDetail(copy.failed); }
  };
  return <View style={styles.group}>
    <Text style={{ color: colors.muted }}>{copy.assigned}</Text>
    {(expanded ? rows : rows.slice(0, DISPATCH_LABEL_LIMIT)).map(row => <Pressable key={row.workerId} style={styles.button}
      accessibilityRole="button" disabled={disabled} accessibilityLabel={row.label} onPress={() => void open(row)}>
      <Text style={{ color: disabled ? colors.muted : colors.accent }}>{dispatchLabel(row.label)}</Text>
    </Pressable>)}
    {rows.length > DISPATCH_LABEL_LIMIT && <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={styles.button}
      onPress={() => setExpanded(!expanded)}><Text style={{ color: colors.muted }}>
        {expanded ? copy.less : copy.more + " (" + rows.length + ")"}</Text></Pressable>}
    {detail && <Text accessibilityLiveRegion="polite" style={{ width: "100%", color: colors.muted }}>{detail}</Text>}
    <MobileReplyAccessNotices rows={rows} zh={zh} colors={colors} />
  </View>;
}

function MobileReplyAccessNotices({ rows, zh, colors }: {
  readonly rows: readonly WorkerDispatchReceipt[];
  readonly zh: boolean;
  readonly colors: MobileMarkdownColors;
}) {
  const copy = replyAccessCopy(zh);
  const byDevice = new Map<string, { readonly deviceId: string; readonly delivered: boolean; readonly block: ReplyAccessBlockKind }>();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const block = replyAccessBlockKind(row.replyAccessBlock);
    if (!block) continue;
    const existing = byDevice.get(row.deviceId);
    if (!existing || (!row.delivered && existing.delivered)) {
      byDevice.set(row.deviceId, { deviceId: row.deviceId, delivered: row.delivered, block });
    }
  }
  const prompts = [...byDevice.values()];
  if (prompts.length === 0) return null;
  const globalOff = prompts.some(prompt => prompt.block === "remote-control");
  const visible = globalOff ? [prompts.find(prompt => !prompt.delivered) ?? prompts[0]!] : prompts;
  return <>
    {visible.map(prompt => {
      const message = prompt.block === "remote-control"
        ? (prompt.delivered ? copy.offSent : copy.offNotSent)
        : (prompt.delivered ? copy.revokedSent : copy.revokedNotSent);
      return <View key={prompt.deviceId} style={[styles.replyNotice, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.ink, fontSize: 12 }}>{message}</Text>
      </View>;
    })}
  </>;
}
const styles = StyleSheet.create({
  group: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8 },
  button: { minHeight: 36, maxWidth: "100%", justifyContent: "center" },
  replyNotice: { width: "100%", marginTop: 4, paddingHorizontal: 8, paddingVertical: 6, borderWidth: 1, borderRadius: 2 }
});
