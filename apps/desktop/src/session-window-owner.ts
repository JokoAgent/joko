import {
  isDesktopPartnerWindowOwner,
  isDesktopSessionWindowOwner,
  type DesktopPartnerWindowOwner,
  type DesktopSessionWindowOwner
} from "./channels.js";

export interface SessionWindowRecord<W> {
  readonly window: W;
  readonly owner: DesktopSessionWindowOwner;
  readonly draftSlot: number;
}

/** Native instances own their lifetime and draft slot, including repeated windows of one task. */
export class SessionWindowRegistry<W extends { readonly id: number; readonly webContents: C; isDestroyed(): boolean }, C extends object> {
  readonly #windows = new Map<number, SessionWindowRecord<W> & { readonly contents: C; readonly id: number }>();
  readonly #contents = new Map<C, SessionWindowRecord<W> & { readonly contents: C; readonly id: number }>();
  readonly #instances = new WeakMap<W, SessionWindowRecord<W> & { readonly contents: C; readonly id: number }>();

  register(window: W, owner: DesktopSessionWindowOwner): SessionWindowRecord<W> {
    if (!isDesktopSessionWindowOwner(owner)) throw new TypeError("Task window owner is invalid.");
    if (!Number.isSafeInteger(window.id) || window.id < 1 || window.isDestroyed()) throw new TypeError("Task window instance is invalid.");
    const existing = this.#windows.get(window.id);
    if (existing?.window === window) {
      if (existing.owner.profileId !== owner.profileId || existing.owner.sessionId !== owner.sessionId) throw new Error("Task window owner cannot change.");
      return existing;
    }
    const contents = window.webContents;
    const contentsOwner = this.#contents.get(contents);
    if (contentsOwner !== undefined && contentsOwner !== existing) throw new Error("Task window contents already belong to another instance.");
    if (existing !== undefined) this.retire(existing.window);
    const occupied = new Set([...this.#windows.values()].filter(record => record.owner.profileId === owner.profileId
      && record.owner.sessionId === owner.sessionId).map(record => record.draftSlot));
    let draftSlot = 0;
    while (occupied.has(draftSlot)) draftSlot++;
    const record = Object.freeze({ window, owner: Object.freeze({ profileId: owner.profileId, sessionId: owner.sessionId }), draftSlot, contents, id: window.id });
    this.#windows.set(window.id, record); this.#contents.set(contents, record); this.#instances.set(window, record);
    return record;
  }

  get(id: number): W | undefined { return this.#windows.get(id)?.window; }
  *values(): IterableIterator<W> { for (const record of this.#windows.values()) yield record.window; }
  has(id: number): boolean { return this.#windows.has(id); }
  ownerForContents(contents: C): DesktopSessionWindowOwner | undefined { return this.#contents.get(contents)?.owner; }
  contextForContents(contents: C): (DesktopSessionWindowOwner & { readonly draftSlot: number }) | undefined {
    const record = this.#contents.get(contents);
    return record === undefined ? undefined : Object.freeze({ ...record.owner, draftSlot: record.draftSlot });
  }
  hasContents(contents: C): boolean { return this.#contents.has(contents); }
  retire(window: W): void {
    const record = this.#instances.get(window);
    if (record === undefined || this.#windows.get(record.id) !== record) return;
    this.#instances.delete(window); this.#windows.delete(record.id);
    if (this.#contents.get(record.contents) === record) this.#contents.delete(record.contents);
  }
  clear(): void { for (const record of this.#windows.values()) this.#instances.delete(record.window); this.#windows.clear(); this.#contents.clear(); }
}

interface ConversationWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  readonly webContents: { isDestroyed(): boolean };
}

function compareWindows<W extends ConversationWindow>(
  a: { window: W; lastFocus: number }, b: { window: W; lastFocus: number }
): number {
  return Number(b.window.isFocused()) - Number(a.window.isFocused())
    || Number(a.window.isMinimized()) - Number(b.window.isMinimized()) || b.lastFocus - a.lastFocus;
}

export function groupAlertWindow<W extends ConversationWindow>(
  entries: Iterable<{ readonly window: W; readonly owner: DesktopPartnerWindowOwner; readonly lastFocus: number }>,
  target: DesktopPartnerWindowOwner
): W | undefined {
  if (target.kind !== "group") return;
  const matches = [...entries].filter(({ window, owner }) => owner.kind === "group" && owner.profileId === target.profileId
    && owner.serverId === target.serverId && owner.conversationId === target.conversationId
    && !window.isDestroyed() && !window.webContents.isDestroyed());
  matches.sort(compareWindows);
  return matches[0]?.window;
}

/** The final counter belongs to one renderer. The node, device, endpoint,
 * source and task generations must still agree across application windows. */
export function taskAlertAddress(key: unknown) {
  if (typeof key !== "string" || key.length > 1024) return;
  let fields: unknown;
  try { fields = JSON.parse(key); } catch { return; }
  if (!Array.isArray(fields) || fields.length !== 7 || JSON.stringify(fields) !== key) return;
  const [profileId, serverId, source, generation, sessionId, profileKey, connection] = fields as unknown[];
  if (typeof profileId !== "string" || typeof serverId !== "string" || typeof sessionId !== "string"
    || !isDesktopSessionWindowOwner({ profileId, sessionId }) || !serverId || serverId.length > 256
    || typeof source !== "string" || !/^\d+$/u.test(source) || typeof generation !== "string" || !/^\d+$/u.test(generation)
    || typeof profileKey !== "string" || !profileKey || !(connection === null || typeof connection === "number"
      && Number.isSafeInteger(connection) && connection > 0)) return;
  return { profileId, serverId, sessionId, identity: JSON.stringify(fields.slice(0, 6)) };
}

type TaskAlertAddress = NonNullable<ReturnType<typeof taskAlertAddress>>;

export function taskAlertWindow<W extends ConversationWindow>(
  entries: Iterable<{ readonly window: W; readonly owner: DesktopSessionWindowOwner | DesktopPartnerWindowOwner;
    readonly lastFocus: number; readonly booting: boolean; readonly sessions: readonly string[] }>,
  target: TaskAlertAddress, partnerId?: string
): W | undefined {
  const matches = [...entries].filter(({ window, owner, sessions, booting }) => {
    if (window.isDestroyed() || window.webContents.isDestroyed() || owner.profileId !== target.profileId) return false;
    const visible = sessions.some(key => taskAlertAddress(key)?.identity === target.identity);
    if ("conversationId" in owner) {
      return owner.kind === "private" && owner.serverId === target.serverId && (partnerId === undefined || owner.conversationId === partnerId)
        && (visible || booting && owner.conversationId === partnerId);
    }
    return owner.sessionId === target.sessionId && (visible || booting);
  });
  return matches.sort(compareWindows)[0]?.window;
}

/** A Partner window is bound to the exact node as well as the profile. */
export function partnerWindowOwnerMayRequest(
  task: DesktopSessionWindowOwner | undefined,
  partner: DesktopPartnerWindowOwner | undefined,
  requested: DesktopPartnerWindowOwner
): boolean {
  return isDesktopPartnerWindowOwner(requested)
    && (task === undefined || (isDesktopSessionWindowOwner(task) && requested.profileId === task.profileId))
    && (partner === undefined || (isDesktopPartnerWindowOwner(partner)
      && requested.profileId === partner.profileId && requested.serverId === partner.serverId));
}

/** A child Task window may only create another window on its bound profile. */
export function sessionWindowOwnerMayRequest(
  sender: DesktopSessionWindowOwner | undefined,
  requested: DesktopSessionWindowOwner
): boolean {
  return isDesktopSessionWindowOwner(requested)
    && (sender === undefined || (isDesktopSessionWindowOwner(sender) && sender.profileId === requested.profileId));
}
