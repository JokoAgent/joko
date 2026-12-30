import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { OfflineInboxJournal, offlineInboxOwner, sameInboxCompletion, taskSnoozeDeadline, type ApplyOfflineInboxIntentMutation, type OfflineInboxChoice, type OfflineInboxEntry, type Operation } from "@joko/contracts";
import type { AppController } from "./controller.js";
import type { ConnectionProfile, InboxTaskSource, InboxTaskView } from "./model.js";
import { remoteMachineProfileKey } from "./machine-federation.js";
import { cachedInboxSources, liveInboxSources } from "./task-inbox-sources.js";
import { withLocalReceiptLock } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";

const inboxJournalChanged = "joko-offline-inbox-changed";

function browserInboxJournal(owner: string): OfflineInboxJournal {
  return new OfflineInboxJournal({
    getItem: key => window.localStorage.getItem(key), setItem: (key, value) => {
      window.localStorage.setItem(key, value);
      window.dispatchEvent(new CustomEvent(inboxJournalChanged, { detail: key }));
    }
  }, owner, (key, update) => withLocalReceiptLock(window, key, update));
}

async function queueOfflineInboxChoice(journal: OfflineInboxJournal, source: InboxTaskSource, choice: OfflineInboxChoice): Promise<void> {
  const task = source.session;
  const completing = choice === "complete" || choice === "reopen";
  if (!(task.inboxSnoozeAllowed || completing && task.inboxCompletion?.keepOpen) || task.archived
    || completing && (task.completionBlocked || task.state === "running" || task.state === "retrying"
      || (choice === "reopen") !== !!task.inboxCompletion?.showCompleted)) return;
  const activityAt = completing ? Math.max(task.updatedAt, source.unreadActivityAt ?? 0) : task.updatedAt;
  const now = Date.now();
  await journal.queue({ sessionId: task.id, backendId: task.backendId, targetId: task.targetId, generation: task.generation.toString(),
    ...(completing && task.inboxCompletion ? { retentionKey: task.inboxCompletion.retentionKey } : {}),
    ...(choice === "reopen" ? { handledAt: task.inboxCompletion?.handledAt } : {}),
    activityAt, userInputAt: task.lastUserInputAt, operationId: randomUuid(), createdAt: now, choice, sent: false
  }, taskSnoozeDeadline(task.snooze) > now);
}

export function findOfflineInboxEntry(session: InboxTaskView, entries: readonly OfflineInboxEntry[]): OfflineInboxEntry | undefined {
  return entries.find(item => typeof item.choice !== "object" && item.sessionId === session.id && item.generation === session.generation.toString()
    && item.targetId === session.targetId && item.backendId === session.backendId);
}

export function projectOfflineInboxChoice<T extends InboxTaskView>(session: T, row: OfflineInboxEntry | undefined): T {
  if (!row || typeof row.choice === "object") return session;
  if (row.choice === "reopen" || row.choice === "complete" && session.inboxCompletion?.keepOpen) return session;
  if (row.choice === "complete") return { ...session, archived: true, pinned: false, snooze: undefined };
  return { ...session, snooze: row.choice === "wake" ? undefined : { setAt: row.createdAt, until: typeof row.choice === "number" ? row.choice : undefined } };
}

function definitiveInboxRejection(error: unknown): boolean {
  return error instanceof ConnectError && [Code.InvalidArgument, Code.FailedPrecondition, Code.NotFound, Code.Unimplemented, Code.PermissionDenied].includes(error.code);
}

function observeInboxJournal(journal: OfflineInboxJournal, connectionId: string, options: {
  send?: (id: string, intent: ApplyOfflineInboxIntentMutation | undefined, signal: AbortSignal) => Promise<Operation | undefined>;
  onEntries(entries: OfflineInboxEntry[]): void;
  onRejected(): void;
  onApplied?(): Promise<void>;
  report(message: string): void;
}): () => void {
  const abort = new AbortController();
  const { signal } = abort;
  let running = false, changedWhileRunning = false, retry: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    if (signal.aborted) return;
    if (running) { changedWhileRunning = true; return; }
    running = true;
    clearTimeout(retry);
    try {
      let entries = await journal.list();
      signal.throwIfAborted();
      options.onEntries(entries);
      if (entries.length && options.send) {
        const send = (id: string, value?: ApplyOfflineInboxIntentMutation) => options.send!(id, value, signal);
        const result = await journal.replay(connectionId, signal, { read: id => send(id), submit: send, definitive: definitiveInboxRejection });
        entries = await journal.list();
        signal.throwIfAborted();
        options.onEntries(entries);
        if (result.rejected) options.onRejected();
        if (result.applied) await options.onApplied?.();
      }
      if (entries.length && options.send && !signal.aborted) retry = setTimeout(() => void refresh(), 5000);
    } catch (error) {
      if (!signal.aborted) {
        options.report(error instanceof Error ? error.message : String(error));
        if (options.send) retry = setTimeout(() => void refresh(), 10_000);
      }
    } finally {
      running = false;
      if (changedWhileRunning) { changedWhileRunning = false; void refresh(); }
    }
  }
  const storageChanged = (event: StorageEvent) => { if (!event.key || event.key === journal.key) void refresh(); };
  const localChanged = (event: Event) => { if ((event as CustomEvent<string>).detail === journal.key) void refresh(); };
  window.addEventListener("storage", storageChanged);
  window.addEventListener(inboxJournalChanged, localChanged);
  void refresh();
  return () => {
    abort.abort();
    clearTimeout(retry);
    window.removeEventListener("storage", storageChanged);
    window.removeEventListener(inboxJournalChanged, localChanged);
  };
}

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
  const journal = useMemo(() => owner ? browserInboxJournal(owner) : undefined, [owner]);
  const [loaded, setLoaded] = useState<{ owner: string; entries: OfflineInboxEntry[] }>();
  const lastSnapshotOwner = useRef<string | undefined>(undefined);
  if (!owner || !permitted || lastSnapshotOwner.current !== owner || route.kind === "sharedTask") lastSnapshotOwner.current = undefined;
  if (owner && permitted && connectionState === "connected" && controller.state.snapshot.revision > 0n) lastSnapshotOwner.current = owner;
  useEffect(() => {
    if (!journal || !owner || !profile || !permitted) return;
    return observeInboxJournal(journal, profile.id, {
      send: connectionState === "connected" ? (id, intent, signal) => {
        if (current.current.owner !== owner || !current.current.permitted) throw new DOMException("Inbox connection changed", "AbortError");
        return current.current.controller.offlineInboxOperation!(profile, id, intent, signal);
      } : undefined,
      onEntries: entries => setLoaded({ owner, entries }),
      onRejected: () => current.current.report(current.current.rejectedMessage),
      onApplied: () => current.current.controller.refresh(),
      report: message => current.current.report(message)
    });
  }, [journal, owner, profile?.id, permitted, connectionState, connectionGeneration]);
  const entries = loaded?.owner === owner ? loaded?.entries : undefined;
  const offline = connectionState === "offline" && permitted && owner !== undefined
    && (lastSnapshotOwner.current === owner || coldSources !== undefined) && entries !== undefined;
  const queue = useCallback(async (session: InboxTaskView, choice: OfflineInboxChoice) => {
    const scope = current.current;
    if (!journal || !owner || scope.owner !== owner || !scope.permitted || scope.controller.state.connectionState !== "offline") return;
    const matches = (row: InboxTaskView) => row.id === session.id && row.generation === session.generation
      && row.backendId === session.backendId && row.targetId === session.targetId
      && row.updatedAt === session.updatedAt && row.lastUserInputAt === session.lastUserInputAt
      && sameInboxCompletion(row.inboxCompletion, session.inboxCompletion);
    const sources = scope.coldSources ?? (lastSnapshotOwner.current === owner ? liveInboxSources(scope.controller.state.snapshot) : []);
    const source = sources.find(row => matches(row.session));
    if (!source) return;
    await queueOfflineInboxChoice(journal, source, choice);
  }, [journal, owner]);
  const project = <T extends InboxTaskView>(session: T): T => projectOfflineInboxChoice(session, offline && entries ? findOfflineInboxEntry(session, entries) : undefined);
  const cancel = async (id: string) => {
    if (!journal || !owner || current.current.owner !== owner || !current.current.permitted) return;
    await journal.cancel(id);
  };
  return { owner, offline, coldSources: offline ? coldSources : undefined, queue, project, entries: entries ?? [], cancel };
}

function pairedInboxOwner(profile: ConnectionProfile): string | undefined {
  return offlineInboxOwner(profile.id, profile.id, profile.serverId, profile.deviceId);
}

function pairedInboxKey(profile: ConnectionProfile): string {
  return JSON.stringify([remoteMachineProfileKey(profile), profile.deviceId]);
}

export function usePairedTaskInbox(controller: AppController, report: (message: string) => void, rejectedMessage: string) {
  const { activeProfile, profiles, machinePresenceByProfile, route } = controller.state;
  const scopes = new Map((controller.remoteInboxOperation && route.kind !== "sharedTask" ? profiles : []).flatMap(profile => {
    const presence = machinePresenceByProfile?.[profile.id];
    const owner = pairedInboxOwner(profile);
    return profile.id !== activeProfile?.id && owner && (presence === "online" || presence === "offline")
      ? [[pairedInboxKey(profile), { profile, owner, presence }] as const] : [];
  }));
  const scopeKey = JSON.stringify([...scopes].map(([key, { presence }]) => [key, presence]).sort());
  const current = useRef({ controller, report, rejectedMessage, scopes });
  current.current = { controller, report, rejectedMessage, scopes };
  const [loaded, setLoaded] = useState<ReadonlyMap<string, OfflineInboxEntry[]>>(() => new Map());
  useEffect(() => {
    const active = current.current.scopes;
    setLoaded(previous => new Map([...previous].filter(([key]) => active.has(key))));
    const stop = [...active].map(([key, { profile, owner, presence }]) => observeInboxJournal(browserInboxJournal(owner), profile.id, {
      send: presence === "online" ? (id, intent, signal) => {
        const scope = current.current.scopes.get(key);
        if (scope?.presence !== "online") throw new DOMException("Inbox connection changed", "AbortError");
        return current.current.controller.remoteInboxOperation!(scope.profile, id, intent, signal);
      } : undefined,
      onEntries: entries => setLoaded(previous => new Map(previous).set(key, entries)),
      onRejected: () => current.current.report(current.current.rejectedMessage),
      report: message => current.current.report(message)
    }));
    return () => { for (const unsubscribe of stop) unsubscribe(); };
  }, [scopeKey]);
  const entries = (profile: ConnectionProfile): readonly OfflineInboxEntry[] | undefined => {
    const key = pairedInboxKey(profile);
    return scopes.has(key) ? loaded.get(key) : undefined;
  };
  const queue = async (profile: ConnectionProfile, original: InboxTaskSource, choice: OfflineInboxChoice) => {
    const scope = current.current.scopes.get(pairedInboxKey(profile));
    if (scope?.presence !== "offline") return;
    const source = cachedInboxSources(scope.profile, current.current.controller.state.machineCaches ?? [])?.find(({ session, unreadActivityAt }) =>
      session.id === original.session.id && session.backendId === original.session.backendId && session.targetId === original.session.targetId
      && session.generation === original.session.generation && session.updatedAt === original.session.updatedAt
      && sameInboxCompletion(session.inboxCompletion, original.session.inboxCompletion)
      && session.lastUserInputAt === original.session.lastUserInputAt && unreadActivityAt === original.unreadActivityAt);
    if (source) await queueOfflineInboxChoice(browserInboxJournal(scope.owner), source, choice);
  };
  const cancel = async (profile: ConnectionProfile, id: string) => {
    const scope = current.current.scopes.get(pairedInboxKey(profile));
    if (scope) await browserInboxJournal(scope.owner).cancel(id);
  };
  return { entries, queue, cancel };
}
