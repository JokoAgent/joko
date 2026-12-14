import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { ViewedTaskAttentionJournal, viewedTaskAttentionReceipt, type ViewedTaskAttention } from "@joko/contracts";
import type { AppController } from "./controller.js";
import type { AppSnapshot, SessionView, TimelineHistoryCursorView } from "./model.js";
import { withLocalReceiptLock } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";

export function ordinaryViewedTask(session: SessionView): boolean {
  return session.ordinaryViewedAttention !== false
    && !session.hidden && !session.archived && session.state !== "closed" && !session.collaborationWorker && !session.pairedWorkerOrigin
    && !session.provisionalDraftId && !session.derivationOrigin?.sideChat && !session.taskSource?.extensionId && !session.taskSource?.installationId;
}

function viewedDecision(snapshot: AppSnapshot, row: ViewedTaskAttention): "current" | "wait" | "retire" {
  if (snapshot.revision === 0n) return "wait";
  if (snapshot.generation.toString() !== row.serviceGeneration) return "retire";
  const task = snapshot.sessions.find(item => item.id === row.sessionId);
  if (!task) return "wait";
  if (!ordinaryViewedTask(task) || task.backendId !== row.backendId || task.targetId !== row.targetId
    || task.generation.toString() !== row.runtimeGeneration) return "retire";
  if (snapshot.backends.find(item => item.id === row.backendId)?.capabilities.get("session.attention")?.supported !== true) return "wait";
  const attention = task.attention;
  if (!attention) return "wait";
  const cursor = attention.attentionCursor;
  if (cursor.generation.toString() !== row.cursor.generation || cursor.sequence > BigInt(row.cursor.sequence)
    || attention.kind === "error") return "retire";
  if (cursor.sequence < BigInt(row.cursor.sequence)) return "wait";
  return attention.unread && cursor.opaqueToken === row.cursor.opaqueToken ? "current" : "retire";
}

export function useViewedTaskAttention(controller: AppController, rejected: (row: ViewedTaskAttention) => void) {
  const { activeProfile: profile, connectionState, connectionGeneration, route } = controller.state;
  const presence = profile && controller.state.machinePresenceByProfile?.[profile.id];
  const owner = profile && controller.viewedTaskAttentionOperation && !controller.state.sessionAccess && !controller.state.partnerWindowOwner
    && controller.state.taskSource?.kind !== "joined" && route.kind !== "sharedTask" && presence !== "identityMismatch" && presence !== "accessDenied"
    ? JSON.stringify([profile.id, profile.serverId, profile.deviceId, profile.origin, profile.transportKind ?? "https", profile.endpointPublicKey ?? "", profile.entryId ?? ""])
    : undefined;
  const latest = useRef({ controller, owner, rejected });
  latest.current = { controller, owner, rejected };
  const journal = useMemo(() => owner ? new ViewedTaskAttentionJournal({
    getItem: key => window.localStorage.getItem(key), setItem: (key, value) => window.localStorage.setItem(key, value)
  }, JSON.parse(owner) as string[], (key, update) => withLocalReceiptLock(window, key, update)) : undefined, [owner]);
  const [loaded, setLoaded] = useState<{ owner: string; rows: ViewedTaskAttention[] }>();
  const wakeRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!journal || !owner || !profile) return;
    const lifetime = new AbortController();
    const current = () => !lifetime.signal.aborted && latest.current.owner === owner;
    const connected = () => current() && latest.current.controller.state.connectionState === "connected"
      && latest.current.controller.state.connectionGeneration === connectionGeneration;
    const publish = (rows: ViewedTaskAttention[]) => {
      if (!current()) return;
      setLoaded(prior => prior?.owner === owner && prior.rows.length === rows.length && rows.every((row, index) => {
        const previous = prior.rows[index];
        return row.operationId === previous?.operationId && row.state === previous.state;
      }) ? prior : { owner, rows });
    };
    let running = false, requested = false, retry: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      if (!current()) return;
      if (running) { requested = true; return; }
      running = true;
      clearTimeout(retry);
      let outstanding = false;
      try {
        const rows = await journal.list();
        publish(rows);
        for (const original of rows) {
          if (!connected()) break;
          let row = original;
          const decision = () => viewedDecision(latest.current.controller.state.snapshot, row);
          const remove = async (rejectedSubmission = false) => {
            if (await journal.change(row, "remove") && current() && rejectedSubmission) latest.current.rejected(row);
          };
          if (decision() === "retire") { await remove(); continue; }
          outstanding = true;
          if (decision() === "wait") continue;
          const request = (submit: boolean) => latest.current.controller.viewedTaskAttentionOperation!(profile, row, submit, lifetime.signal);
          try {
            if (row.state === "accepted") { await request(false); continue; }
            const previous = row.state === "issued" ? await request(false) : undefined;
            if (!connected()) break;
            if (row.state === "queued") {
              if (!await journal.change(row, "issued")) continue;
              row = { ...row, state: "issued" };
            }
            if (!connected() || decision() !== "current") continue;
            const receipt = previous ?? await request(true);
            if (!connected()) break;
            const outcome = viewedTaskAttentionReceipt(row, profile.id, receipt);
            if (outcome === "accepted") await journal.change(row, "accepted");
            else if (outcome === "rejected") await remove(true);
          } catch (error) {
            if (!connected()) break;
            if (error instanceof ConnectError && [Code.InvalidArgument, Code.PermissionDenied, Code.Unimplemented].includes(error.code)) await remove(true);
          }
        }
        publish(await journal.list());
      } catch { outstanding = true; }
      finally {
        running = false;
        if (current() && (requested || outstanding && connected())) retry = setTimeout(() => { void run(); }, requested ? 0 : 3000);
        requested = false;
      }
    };
    const wake = () => { void run(); };
    const changed = (event: StorageEvent) => { if (event.key === journal.key) wake(); };
    wakeRef.current = wake;
    wake();
    window.addEventListener("storage", changed);
    window.addEventListener("focus", wake);
    return () => { lifetime.abort(); clearTimeout(retry); window.removeEventListener("storage", changed); window.removeEventListener("focus", wake); };
  }, [journal, owner, profile, connectionState, connectionGeneration]);
  // An owner event or refreshed snapshot may confirm the read after the RPC receipt.
  useEffect(() => {
    if (connectionState === "connected") wakeRef.current();
  }, [connectionState, controller.state.snapshot.generation, controller.state.snapshot.sessions]);

  const queue = useCallback(async (task: SessionView, cursor: TimelineHistoryCursorView, serviceGeneration: bigint) => {
    if (!owner || !journal || latest.current.owner !== owner || !ordinaryViewedTask(task)) return false;
    const row: ViewedTaskAttention = { operationId: randomUuid(), sessionId: task.id, backendId: task.backendId, targetId: task.targetId,
      runtimeGeneration: task.generation.toString(), serviceGeneration: serviceGeneration.toString(), state: "queued", requireOrdinaryTask: true,
      cursor: { generation: cursor.generation.toString(), sequence: cursor.sequence.toString(), opaqueToken: cursor.opaqueToken } };
    try { if (await journal.queue(row)) wakeRef.current(); return true; }
    catch { return false; }
  }, [owner, journal]);
  return { available: owner !== undefined, queue, rows: owner !== undefined && loaded?.owner === owner ? loaded.rows : undefined };
}
