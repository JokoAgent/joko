import { Code, ConnectError, type Client } from "@connectrpc/connect";
import { extensionCardPendingFromProto, extensionCardShortcutIcon, extensionCardShortcutText,
  type ExtensionCardService, type ExtensionCardShortcutIcon, type ExtensionCardTaskShortcut } from "@joko/contracts";

type Rpc = Pick<Client<typeof ExtensionCardService>, "listTaskShortcuts" | "dispatchTaskShortcut" | "pollShortcutPreview" | "readShortcutResource">;
export interface TaskShortcutPreview {
  readonly sessionId: string;
  readonly clickId: string;
  current(): boolean;
  poll(knownRevision: string, signal: AbortSignal): ReturnType<Rpc["pollShortcutPreview"]>;
  resource(revision: string, path: string, sha256: string, offset: number, signal: AbortSignal): ReturnType<Rpc["readShortcutResource"]>;
  close(): void;
}
export interface TaskShortcutItem {
  readonly cardId: string;
  readonly actionId: string;
  readonly revision: string;
  readonly icon: ExtensionCardShortcutIcon;
  readonly label: string;
  readonly title?: string;
  readonly pending: boolean;
}

export interface TaskShortcutAccess {
  readonly sessionId: string;
  readonly owner: AbortSignal;
  list(signal: AbortSignal): Promise<readonly ExtensionCardTaskShortcut[]>;
  dispatch(item: TaskShortcutItem, signal: AbortSignal): Promise<{ accepted: boolean; clickId: string; preview?: TaskShortcutPreview }>;
}

export function createTaskShortcutAccess(client: Partial<Rpc>, sessionId: string, owner: AbortSignal,
  assertCurrent: () => void, previewCurrent?: () => boolean): TaskShortcutAccess | undefined {
  const { listTaskShortcuts, dispatchTaskShortcut, pollShortcutPreview, readShortcutResource } = client;
  if (!listTaskShortcuts || !dispatchTaskShortcut || owner.aborted || !sessionId) return;
  const guard = (signal: AbortSignal) => { signal.throwIfAborted(); owner.throwIfAborted(); assertCurrent(); };
  return {
    sessionId, owner,
    async list(signal) {
      guard(signal);
      const result = await listTaskShortcuts({ sessionId }, { signal: AbortSignal.any([signal, owner]) });
      guard(signal);
      return result.shortcuts;
    },
    async dispatch({ cardId, actionId, revision }, signal) {
      guard(signal);
      const read = previewCurrent && readShortcutResource && pollShortcutPreview;
      const result = await dispatchTaskShortcut({ sessionId, cardId, actionId, revision, ...(read && { supportsPreview: true }) },
        { signal: AbortSignal.any([signal, owner]) });
      if (read && readShortcutResource && result.accepted && result.clickId && result.previewToken) {
        const { clickId, previewToken } = result;
        const key = { sessionId, cardId, clickId, previewToken };
        const closed = new AbortController();
        const current = () => !closed.signal.aborted && previewCurrent();
        const requirePreview = (signal: AbortSignal) => {
          signal.throwIfAborted(); closed.signal.throwIfAborted();
          if (!current()) throw new Error("The original plugin preview ended.");
        };
        const preview: TaskShortcutPreview = {
          sessionId, clickId, current,
          async poll(knownRevision, signal) {
            requirePreview(signal);
            const response = await read({ ...key, knownRevision }, { signal: AbortSignal.any([signal, closed.signal]), timeoutMs: 8_000 });
            requirePreview(signal);
            return response;
          },
          async resource(revision, path, sha256, offset, signal) {
            requirePreview(signal);
            const response = await readShortcutResource({ ...key, revision, path, sha256, offset },
              { signal: AbortSignal.any([signal, closed.signal]), timeoutMs: 8_000 });
            requirePreview(signal);
            if (response.revision !== revision || response.sha256 !== sha256 || response.offset !== offset)
              throw new Error("The preview resource changed.");
            return response;
          },
          close() {
            if (closed.signal.aborted) return;
            closed.abort();
            // Release through the original credential, never through a newly selected task.
            void read({ ...key, close: true }, { timeoutMs: 3_000 }).catch(() => undefined);
          }
        };
        try { guard(signal); } catch (error) { preview.close(); throw error; }
        return { accepted: true, clickId, preview };
      }
      guard(signal);
      return { accepted: result.accepted, clickId: result.clickId };
    }
  };
}

// A reconnect creates a fresh transport lifetime even if the device, profile
// and task IDs are unchanged. Cache only explicit RPC capability misses.
// Map keys are inert tokens so the bounded LRU never retains an old
// connection's signal or its other listeners.
const identities = new WeakMap<AbortSignal, object>();
const unsupported = new Map<object, number>();
function identity(owner: AbortSignal) {
  const key = identities.get(owner) ?? {};
  identities.set(owner, key);
  return key;
}
const observed = new WeakMap<AbortSignal, number>();
const sending = new WeakMap<AbortSignal, Set<string>>();
function cooling(owner: AbortSignal): boolean {
  const key = identity(owner), until = unsupported.get(key);
  if (!until) return false;
  unsupported.delete(key);
  if (until <= Date.now()) return false;
  unsupported.set(key, until);
  return true;
}

function readItems(rows: readonly ExtensionCardTaskShortcut[]): TaskShortcutItem[] {
  const items: TaskShortcutItem[] = [];
  const cards = new Set<string>();
  for (const { cardId, actionId, icon, label, title, revision, pending } of rows.slice(0, 16)) {
    const known = extensionCardShortcutIcon(icon);
    if (!known || cards.has(cardId) || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/u.test(cardId)
      || !/^[A-Za-z0-9_:-]{1,128}$/u.test(actionId) || !/^[a-f0-9]{64}$/u.test(revision)
      || typeof pending !== "boolean" || !label.trim() || Array.from(label).length > 163) continue;
    const clean = label.replace(/\s+/gu, " ").trim();
    if (Array.from(clean).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) continue;
    cards.add(cardId);
    const displayTitle = extensionCardShortcutText(title);
    items.push({ cardId, actionId, icon: known, label: clean, ...(displayTitle && { title: displayTitle }), revision, pending });
  }
  return items;
}

export type TaskShortcutState = {
  readonly items: readonly TaskShortcutItem[];
  readonly busy?: string;
  readonly refreshing?: boolean;
};

export class TaskShortcutFeed {
  #request?: AbortController;
  #timer?: ReturnType<typeof setTimeout>;
  #lifetime = new AbortController();
  #state: TaskShortcutState = { items: [] };
  #observing = new Map<string, string>();
  constructor(private readonly api: TaskShortcutAccess, private readonly publish: (state: TaskShortcutState) => void,
    private readonly report?: (failure: "rejected" | "unconfirmed") => void) {}

  #current() { return !this.api.owner.aborted && !this.#lifetime.signal.aborted; }
  #update(state: TaskShortcutState) {
    if (!this.#current()) return;
    this.#state = state;
    this.publish(state);
  }
  #cancelRead() {
    clearTimeout(this.#timer);
    this.#request?.abort();
    this.#request = undefined;
  }
  #retire = () => {
    this.dispose();
    this.publish({ items: [] });
  };
  dispose = () => {
    this.#lifetime.abort();
    this.#cancelRead();
    this.api.owner.removeEventListener("abort", this.#retire);
  };
  start() {
    if (!this.#current()) return;
    this.api.owner.addEventListener("abort", this.#retire, { once: true });
    void this.#load();
  }
  changed() {
    if (!this.#current()) return;
    this.#cancelRead();
    if (!this.#state.refreshing) this.#update({ ...this.#state, refreshing: true });
    this.#timer = setTimeout(() => { void this.#load(); }, 200);
  }
  async #load() {
    if (!this.#current()) return;
    this.#cancelRead();
    const { owner } = this.api;
    if (cooling(owner)) { this.#update({ items: [] }); return; }
    const version = observed.get(owner) ?? 0;
    const request = this.#request = new AbortController();
    try {
      const result = await this.api.list(request.signal);
      if (!this.#current() || request.signal.aborted) return;
      observed.set(owner, (observed.get(owner) ?? 0) + 1);
      unsupported.delete(identity(owner));
      const items = readItems(result);
      for (const [cardId, clickId] of this.#observing) {
        const row = result.find(item => item.cardId === cardId);
        const state = row?.actionState && extensionCardPendingFromProto(row.actionState);
        if (!state || state.clickId !== clickId || state.actionId !== row?.actionId) {
          this.#observing.delete(cardId);
        } else if (state.phase === "rejected" || state.phase === "unconfirmed") {
          this.#observing.delete(cardId);
          this.report?.(state.phase);
        }
      }
      this.#update({ ...this.#state, refreshing: false, items });
      if ((items.some(item => item.pending) || this.#observing.size > 0) && this.#current() && !request.signal.aborted) {
        this.#timer = setTimeout(() => { void this.#load(); }, 1000);
      }
    } catch (error) {
      if (!this.#current() || request.signal.aborted) return;
      if (error instanceof ConnectError && error.code === Code.Unimplemented && version === (observed.get(owner) ?? 0)) {
        unsupported.set(identity(owner), Date.now() + 300_000);
        if (unsupported.size > 128) unsupported.delete(unsupported.keys().next().value!);
      }
      this.#update({ ...this.#state, refreshing: false, items: [] });
    }
  }
  async send(item: TaskShortcutItem, openPreview?: (preview: TaskShortcutPreview) => void) {
    const { sessionId, owner } = this.api;
    const tasks = sending.get(owner) ?? new Set<string>();
    if (!this.#current() || this.#state.refreshing || item.pending || !this.#state.items.includes(item) || tasks.has(sessionId)) return;
    tasks.add(sessionId);
    sending.set(owner, tasks);
    this.#update({ items: this.#state.items, busy: item.cardId });
    let failure: "unconfirmed" | "rejected" | undefined;
    try {
      try {
        const response = await this.api.dispatch(item, this.#lifetime.signal);
        if (response.preview) {
          if (openPreview && this.#current() && response.accepted) openPreview(response.preview);
          else response.preview.close();
        }
        if (!response.accepted) failure = "rejected";
        else if (response.clickId && this.#current()) this.#observing.set(item.cardId, response.clickId);
      } catch { failure = "unconfirmed"; }
      // Only refresh discovery. An unknown delivery must never be replayed.
      await this.#load();
      if (this.#current()) return failure;
    } finally {
      tasks.delete(sessionId);
      this.#update({ items: this.#state.items, refreshing: !!this.#state.refreshing });
    }
  }
}
