import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { OfflineInboxJournal, offlineInboxOwner, taskSnoozeDeadline, type OfflineInboxChoice, type OfflineInboxEntry } from "@joko/contracts";
import type { AppController } from "./controller.js";
import type { InboxTaskView } from "./model.js";
import { cachedInboxSources, liveInboxSources } from "./task-inbox-sources.js";
import { withLocalReceiptLock } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";

export function useOfflineTaskInbox(controller: AppController, report: (message: string) => void, rejectedMessage: string) {
  const { activeProfile: profile, connectionState, connectionGeneration, route } = controller.state;
  const owner = profile && route.kind !== "sharedTask" && controller.offlineInboxOperation
    ? offlineInboxOwner(profile.id, profile.id, profile.serverId, profile.deviceId) : undefined;
  const presence = profile && controller.state.machinePresenceByProfile?.[profile.id];
  const permitted = presence !== "identityMismatch" && presence !== "accessDenied";
  const caches = controller.state.machineCaches;
  const coldSources = useMemo(() => owner && profile && permitted && connectionState === "offline" && controller.state.snapshot.revision === 0n
    ? cachedInboxSources(profile, caches ?? []) : undefined,
    [owner, profile, permitted, connectionState, controller.state.snapshot.revision, caches]);
  const current = useRef({ controller, owner, report, rejectedMessage, coldSources, permitted });
  current.current = { controller, owner, report, rejectedMessage, coldSources, permitted };
  const journal = useMemo(() => owner ? new OfflineInboxJournal({
    getItem: key => window.localStorage.getItem(key), setItem: (key, value) => window.localStorage.setItem(key, value)
  }, owner, (key, update) => withLocalReceiptLock(window, key, update)) : undefined, [owner]);
  const [loaded, setLoaded] = useState<{ owner: string; entries: OfflineInboxEntry[] }>();
  const [queuedRevision, setQueuedRevision] = useState(0);
  const lastSnapshotOwner = useRef<string | undefined>(undefined);
  if (!owner || !permitted || lastSnapshotOwner.current !== owner || route.kind === "sharedTask") lastSnapshotOwner.current = undefined;
  if (owner && permitted && connectionState === "connected" && controller.state.snapshot.revision > 0n) lastSnapshotOwner.current = owner;
  useEffect(() => {
    if (!journal || !owner || !profile) return;
    const abort = new AbortController();
    let running = false, retry: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      if (running || abort.signal.aborted) return;
      running = true;
      if (retry) clearTimeout(retry);
      try {
        let entries = await journal!.list();
        if (abort.signal.aborted) return;
        setLoaded({ owner: owner!, entries });
        if (entries.length && connectionState === "connected") {
          const send = (id: string, intent?: import("@joko/contracts").ApplyOfflineInboxIntentMutation) => {
            if (current.current.owner !== owner) throw new DOMException("Inbox connection changed", "AbortError");
            return current.current.controller.offlineInboxOperation!(profile!, id, intent, abort.signal);
          };
          const result = await journal!.replay(profile!.id, abort.signal, { read: id => send(id), submit: send,
            definitive: error => error instanceof ConnectError && [Code.InvalidArgument, Code.FailedPrecondition, Code.NotFound, Code.Unimplemented, Code.PermissionDenied].includes(error.code) });
          if (abort.signal.aborted) return;
          entries = await journal!.list(); if (abort.signal.aborted) return;
          setLoaded({ owner: owner!, entries });
          if (result.rejected) current.current.report(current.current.rejectedMessage);
          if (result.applied) await current.current.controller.refresh();
        }
        if (entries.length && connectionState === "connected" && !abort.signal.aborted) retry = setTimeout(() => void refresh(), 5000);
      } catch (error) {
        if (!abort.signal.aborted) {
          current.current.report(error instanceof Error ? error.message : String(error));
          if (connectionState === "connected") retry = setTimeout(() => void refresh(), 10_000);
        }
      } finally { running = false; }
    }
    const changed = (event: StorageEvent) => { if (!event.key || event.key === journal.key) void refresh(); };
    void refresh(); window.addEventListener("storage", changed);
    return () => { abort.abort(); clearTimeout(retry); window.removeEventListener("storage", changed); };
  }, [journal, owner, profile?.id, connectionState, connectionGeneration, queuedRevision]);
  const entries = loaded?.owner === owner ? loaded?.entries : undefined;
  const offline = connectionState === "offline" && permitted && owner !== undefined
    && (lastSnapshotOwner.current === owner || coldSources !== undefined) && entries !== undefined;
  const queue = useCallback(async (session: InboxTaskView, choice: OfflineInboxChoice) => {
    const scope = current.current;
    if (!journal || !owner || scope.owner !== owner || !scope.permitted || scope.controller.state.connectionState !== "offline") return;
    const matches = (row: InboxTaskView) => row.id === session.id && row.generation === session.generation
      && row.backendId === session.backendId && row.targetId === session.targetId;
    const sources = scope.coldSources ?? (lastSnapshotOwner.current === owner ? liveInboxSources(scope.controller.state.snapshot) : []);
    const source = sources.find(row => matches(row.session));
    const task = source?.session;
    if (choice === "complete" && (task?.state === "running" || task?.state === "retrying")) return;
    if (!task?.inboxSnoozeAllowed || task.archived) return;
    const activityAt = choice === "complete" ? Math.max(task.updatedAt, source?.unreadActivityAt ?? 0) : task.updatedAt;
    await journal.queue({ sessionId: task.id, backendId: task.backendId, targetId: task.targetId, generation: task.generation.toString(),
      activityAt, userInputAt: task.lastUserInputAt, operationId: randomUuid(), createdAt: Date.now(), choice, sent: false
    }, taskSnoozeDeadline(task.snooze) > Date.now());
    const rows = await journal.list();
    if (current.current.owner === owner) {
      setLoaded({ owner, entries: rows });
      setQueuedRevision(revision => revision + 1);
    }
  }, [journal, owner]);
  const project = <T extends InboxTaskView>(session: T): T => {
    const row = offline && entries?.find(item => item.sessionId === session.id && item.generation === session.generation.toString()
      && item.targetId === session.targetId && item.backendId === session.backendId);
    if (!row) return session;
    if (row.choice === "complete") return { ...session, archived: true, pinned: false, snooze: undefined };
    return { ...session, snooze: row.choice === "wake" ? undefined : { setAt: row.createdAt, until: typeof row.choice === "number" ? row.choice : undefined } };
  };
  const cancel = async (id: string) => {
    if (!journal || !owner || current.current.owner !== owner) return;
    await journal.cancel(id);
    const rows = await journal.list();
    if (current.current.owner === owner) setLoaded({ owner, entries: rows });
  };
  return { owner, offline, coldSources: offline ? coldSources : undefined, queue, project, entries: entries ?? [], cancel };
}
