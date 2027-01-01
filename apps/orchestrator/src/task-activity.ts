import type { ConnectionRecord, OperationalStore } from "@joko/store";

export class TaskActivityRequestError extends Error {
  constructor(readonly reason: "invalid" | "unavailable" | "capacity", message: string) { super(message); }
}

export interface TaskActivitySnapshot {
  readonly revision: bigint;
  readonly worktreePreferencesRevision: bigint;
  readonly activeDevices: readonly { readonly deviceId: string; readonly displayName: string }[];
  readonly activeCollaborationLeadSessionIds: readonly string[];
}
type Authority = Pick<ConnectionRecord, "id" | "authKeyDigest">;
interface TaskActivityAuthority {
  readonly current: (connection: Authority) => ConnectionRecord;
  readonly local: (connection: Authority) => boolean;
  readonly onRevoked: (connectionId: string, listener: () => void) => () => void;
}
export interface TaskArchiveProtection {
  readonly ready: boolean;
  readonly draftSessionIds: readonly string[];
}
interface View {
  readonly protection?: TaskArchiveProtection;
  readonly authority: Authority;
  readonly deviceId: string;
  readonly sessions: Set<string>;
  readonly detach: () => void;
}

/** Volatile, authenticated task-page subscriptions. A general connection or
 * task-list observer contributes no task activity. Each stream owns its lease. */
export class TaskActivityRegistry {
  readonly #store: OperationalStore;
  readonly #authority: TaskActivityAuthority;
  readonly #views = new Map<symbol, View>();
  readonly #connectionCounts = new Map<string, number>();
  readonly #sessionViews = new Map<string, Set<symbol>>();
  readonly #listeners = new Set<() => void>();
  #detachStore?: () => void;
  readonly #protectionListeners = new Set<() => void>();
  #observeCollaboration?: (changed: (leadSessionIds: readonly string[]) => void) => () => void;
  #stopObservingCollaboration?: () => void;
  #snapshot: TaskActivitySnapshot = Object.freeze({ revision: 0n, worktreePreferencesRevision: 0n,
    activeDevices: Object.freeze([]), activeCollaborationLeadSessionIds: Object.freeze([]) });
  #projection = "[[],[]]";

  constructor(store: OperationalStore, authority: TaskActivityAuthority) {
    this.#store = store; this.#authority = authority;
  }

  setCollaborationObserver(observe: (changed: (leadSessionIds: readonly string[]) => void) => () => void): void {
    this.#observeCollaboration = observe;
  }
  observeArchiveProtection(listener: () => void): () => void {
    this.#protectionListeners.add(listener);
    return () => { this.#protectionListeners.delete(listener); };
  }
  storageSettingsChanged(): void {
    this.#publish(this.#snapshot.activeDevices, this.#snapshot.activeCollaborationLeadSessionIds, true);
  }
  worktreePreferencesChanged(): void {
    this.#publish(this.#snapshot.activeDevices, this.#snapshot.activeCollaborationLeadSessionIds, true,
      this.#snapshot.worktreePreferencesRevision + 1n);
  }
  /** This union is private to the service. Missing or stale coverage blocks unattended writes. */
  archiveProtection(): { ready: boolean; viewed: ReadonlySet<string>; drafts: ReadonlySet<string> } {
    let ready = this.#views.size > 0;
    const viewed = new Set<string>(), drafts = new Set<string>();
    for (const view of this.#views.values()) {
      try { this.#authority.current(view.authority); }
      catch { ready = false; continue; }
      if (!view.protection?.ready) ready = false;
      for (const id of view.sessions) viewed.add(id);
      for (const id of view.protection?.draftSessionIds ?? []) drafts.add(id);
    }
    return { ready, viewed, drafts };
  }
  close(): void {
    this.#protectionListeners.clear();
    for (const token of this.#views.keys()) this.#remove(token);
    this.#stopObservingCollaboration?.();
    this.#stopObservingCollaboration = undefined;
    this.#detachStore?.();
    this.#detachStore = undefined;
    this.#listeners.clear();
  }
  open(connection: Authority, sessionIds: readonly string[], protection?: TaskArchiveProtection): () => void {
    const current = this.#authority.current(connection);
    if (protection && (typeof protection.ready !== "boolean" || !Array.isArray(protection.draftSessionIds)
      || protection.draftSessionIds.length > 4096 || protection.draftSessionIds.some(id =>
        typeof id !== "string" || !id || id.length > 512 || /[\0\r\n]/u.test(id)))) {
      throw new TaskActivityRequestError("invalid", "Invalid task draft protection.");
    }
    if (!Array.isArray(sessionIds) || sessionIds.length > 16 || sessionIds.some(id => typeof id !== "string"
      || !id || id.length > 512 || /[\0\r\n]/u.test(id)) || new Set(sessionIds).size !== sessionIds.length) {
      throw new TaskActivityRequestError("invalid", "Task activity requires a bounded set of specific task identities.");
    }
    for (const id of sessionIds) if (!this.#live(id)) throw new TaskActivityRequestError("unavailable", "The viewed task is unavailable.");
    if (this.#views.size >= 4096) throw new TaskActivityRequestError("capacity", "Task activity subscription capacity is exhausted.");
    const connectionCount = this.#connectionCounts.get(current.id) ?? 0;
    if (connectionCount >= 32) throw new TaskActivityRequestError("capacity", "This connection's task activity subscription capacity is exhausted.");
    const token = Symbol(), authority = { id: current.id, authKeyDigest: current.authKeyDigest };
    const release = () => {
      if (this.#remove(token)) this.#refresh();
    };
    const detach = this.#authority.onRevoked(current.id, release);
    this.#views.set(token, { authority, deviceId: current.deviceId, sessions: new Set(sessionIds), detach,
      ...(protection && { protection: { ready: protection.ready, draftSessionIds: [...new Set(protection.draftSessionIds)] } }) });
    this.#connectionCounts.set(current.id, connectionCount + 1);
    for (const sessionId of sessionIds) {
      const views = this.#sessionViews.get(sessionId) ?? new Set<symbol>();
      views.add(token);
      this.#sessionViews.set(sessionId, views);
    }
    try {
      this.#detachStore ??= this.#store.subscribe(event => {
        const { payload } = event;
        if (payload.type === "device_changed" &&
          [...this.#views.values()].some(view => view.deviceId === payload.device.id)) this.#refresh();
        if (payload.type === "session_changed") this.#sessionChanged(event.sessionId);
      });
      this.#refresh();
      return release;
    } catch (error) {
      this.#remove(token);
      throw error;
    }
  }
  snapshot(): TaskActivitySnapshot { return this.#snapshot; }
  refreshConnection(connectionId: string): void {
    if (this.#connectionCounts.has(connectionId)) this.#refresh();
  }
  hasRemoteTaskView(sessionId: string): boolean {
    const views = this.#sessionViews.get(sessionId);
    if (!views || !this.#live(sessionId)) return false;
    const checked = new Set<string>();
    for (const token of views) {
      const view = this.#views.get(token)!;
      if (checked.has(view.authority.id)) continue;
      checked.add(view.authority.id);
      try {
        this.#authority.current(view.authority);
        if (!this.#authority.local(view.authority)) return true;
      } catch { /* A retired authority has no active view. */ }
    }
    return false;
  }
  hasConnectionTaskView(sessionId: string, connection: Authority): boolean {
    const views = this.#sessionViews.get(sessionId);
    if (!views || !this.#live(sessionId)) return false;
    const current = this.#authority.current(connection);
    for (const token of views) {
      const view = this.#views.get(token);
      if (view?.authority.id === current.id && view.authority.authKeyDigest === current.authKeyDigest
        && view.deviceId === current.deviceId) return true;
    }
    return false;
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) {
      this.#stopObservingCollaboration = this.#observeCollaboration?.(ids => this.#publish(this.#snapshot.activeDevices, ids));
    }
    return () => {
      this.#listeners.delete(listener);
      if (!this.#listeners.size) {
        this.#stopObservingCollaboration?.();
        this.#stopObservingCollaboration = undefined;
        this.#publish(this.#snapshot.activeDevices, []);
      }
    };
  }
  #live(sessionId: string): boolean {
    const session = this.#store.findSession(sessionId);
    return session !== undefined && session.descriptor.deletedAt === undefined;
  }
  #sessionChanged(sessionId: string): void {
    const views = this.#sessionViews.get(sessionId);
    if (!views || this.#live(sessionId)) return;
    this.#sessionViews.delete(sessionId);
    for (const token of views) this.#views.get(token)?.sessions.delete(sessionId);
    this.#refresh();
  }
  #remove(token: symbol): boolean {
    const view = this.#views.get(token);
    if (!view) return false;
    this.#views.delete(token);
    const remaining = this.#connectionCounts.get(view.authority.id)! - 1;
    if (remaining > 0) this.#connectionCounts.set(view.authority.id, remaining);
    else this.#connectionCounts.delete(view.authority.id);
    for (const sessionId of view.sessions) {
      const views = this.#sessionViews.get(sessionId)!;
      views.delete(token);
      if (!views.size) this.#sessionViews.delete(sessionId);
    }
    if (!this.#views.size) { this.#detachStore?.(); this.#detachStore = undefined; }
    view.detach();
    return true;
  }
  #refresh(): void {
    const devices = new Map<string, { readonly deviceId: string; readonly displayName: string }>();
    const valid = new Map<string, boolean>();
    for (const [token, view] of this.#views) {
      if (!view.sessions.size) continue;
      const { id } = view.authority;
      if (!valid.has(id)) {
        try { this.#authority.current(view.authority); valid.set(id, true); }
        catch { valid.set(id, false); }
        if (valid.get(id) && !devices.has(view.deviceId) && !this.#authority.local(view.authority)) {
          const device = this.#store.getDevice(view.deviceId);
          if (device.state === "active") devices.set(device.id, Object.freeze({ deviceId: device.id, displayName: device.name }));
        }
      }
      if (!valid.get(id)) this.#remove(token);
    }
    const activeDevices = [...devices.values()].sort((a, b) => a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0);
    this.#publish(activeDevices, this.#snapshot.activeCollaborationLeadSessionIds);
    for (const listener of this.#protectionListeners) listener();
  }

  #publish(activeDevices: TaskActivitySnapshot["activeDevices"], activeCollaborationLeadSessionIds: readonly string[],
    force = false, worktreePreferencesRevision = this.#snapshot.worktreePreferencesRevision): void {
    const projection = JSON.stringify([activeDevices, activeCollaborationLeadSessionIds]);
    if (!force && projection === this.#projection) return;
    this.#projection = projection;
    this.#snapshot = Object.freeze({ revision: this.#snapshot.revision + 1n, worktreePreferencesRevision, activeDevices: Object.freeze(activeDevices),
      activeCollaborationLeadSessionIds: Object.freeze(activeCollaborationLeadSessionIds) });
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* One observer must not block other streams. */ }
    }
  }
}
