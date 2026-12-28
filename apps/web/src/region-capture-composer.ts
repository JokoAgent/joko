import { useLayoutEffect, useRef } from "react";
import type { ComposerAttachmentPolicy } from "./components/composer-behavior.js";
import type { AttachmentDraft, NewSessionLocalDraft, SessionView } from "./model.js";
import { randomUuid } from "./web-crypto.js";

export type CaptureAddress =
  | { kind: "task"; sessionId: string; identity: string }
  | { kind: "new"; contacts?: string; identity: string };
export type CaptureDestination = { address: CaptureAddress; policy: ComposerAttachmentPolicy };
export type SaveDetachedCapture = (destination: CaptureDestination, image: AttachmentDraft, current: () => boolean) => Promise<boolean>;

export function taskCaptureAddress(session: SessionView): CaptureAddress {
  return { kind: "task", sessionId: session.id, identity: JSON.stringify([session.id, session.generation.toString(), session.backendId,
    session.targetId, session.model?.providerId, session.model?.modelId]) };
}

export function newCaptureAddress(draft: Pick<NewSessionLocalDraft, "selection" | "providerId" | "modelId" | "taskModelGroupId" | "contactsDialogue">): CaptureAddress {
  const { selection, contactsDialogue } = draft;
  return { kind: "new", contacts: contactsDialogue?.requestId, identity: JSON.stringify([selection.kind,
    selection.kind === "target" ? selection.targetId : selection.kind === "dialogue" ? selection.backendId : "",
    draft.providerId, draft.modelId, draft.taskModelGroupId, contactsDialogue?.requestId]) };
}

interface CaptureComposer extends CaptureDestination {
  owner?: string;
  root?: HTMLElement;
  locked: boolean;
  disabled: boolean;
  close(): void;
  failed(): void;
  insert(file: File): void;
  insertDuringSend?(file: File): void;
}
interface Entry {
  root: HTMLElement;
  current(): CaptureComposer;
  registered: number;
  focused: number;
}
interface Ticket extends CaptureDestination { owner: string; expires: number }
interface Registry { entries: Set<Entry>; tickets: Map<string, Ticket>; sequence: number }
const registries = new WeakMap<Document, Registry>();
function registry(doc: Document): Registry {
  const existing = registries.get(doc);
  if (existing) return existing;
  const state: Registry = { entries: new Set(), tickets: new Map(), sequence: 0 };
  registries.set(doc, state);
  return state;
}

function visible(root: HTMLElement): boolean {
  const win = root.ownerDocument.defaultView;
  if (!win || !root.isConnected || root.closest("[inert], [hidden], [aria-hidden=true]")) return false;
  const rect = root.getBoundingClientRect();
  let left = Math.max(0, rect.left), right = Math.min(win.innerWidth, rect.right);
  let top = Math.max(0, rect.top), bottom = Math.min(win.innerHeight, rect.bottom);
  for (let parent: HTMLElement | null = root; parent; parent = parent.parentElement) {
    if (left >= right || top >= bottom) return false;
    const style = win.getComputedStyle(parent);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
    if (parent === root || (style.overflowX === "visible" && style.overflowY === "visible")) continue;
    const bounds = parent.getBoundingClientRect();
    if (style.overflowX && style.overflowX !== "visible") { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
    if (style.overflowY && style.overflowY !== "visible") { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
  }
  return right > left && bottom > top;
}

function sameDraft(a: CaptureAddress, b: CaptureAddress) {
  return a.kind === b.kind && a.identity === b.identity;
}
function choose(state: Registry, owner: string, address?: CaptureAddress) {
  return [...state.entries].filter(entry => {
    const source = entry.current();
    return source.owner === owner && entry.root.isConnected && (address ? sameDraft(address, source.address) : visible(entry.root));
  }).sort((a, b) => b.focused - a.focused || b.registered - a.registered)[0];
}

export function registerCaptureComposer(root: HTMLElement, current: () => CaptureComposer) {
  const state = registry(root.ownerDocument);
  const entry: Entry = { root, current, registered: ++state.sequence, focused: 0 };
  const focus = () => { entry.focused = ++state.sequence; };
  if (root.contains(root.ownerDocument.activeElement)) focus();
  root.addEventListener("focusin", focus);
  state.entries.add(entry);
  return () => { root.removeEventListener("focusin", focus); state.entries.delete(entry); };
}

function waitForMenu(doc: Document) {
  const win = doc.defaultView!;
  return new Promise<void>(resolve => {
    let frame = 0, remaining = 2;
    const finish = () => { win.cancelAnimationFrame(frame); win.clearTimeout(timer); resolve(); };
    const timer = win.setTimeout(finish, 1_000);
    const poll = () => {
      if (doc.querySelector(".composer-add-menu__panel")) remaining = 2;
      else if (--remaining <= 0) { finish(); return; }
      frame = win.requestAnimationFrame(poll);
    };
    frame = win.requestAnimationFrame(poll);
  });
}

export function useRegionCaptureComposer(source: CaptureComposer) {
  const latest = useRef(source);
  useLayoutEffect(() => { latest.current = source; });
  const { root, owner, address } = source;
  const win = root?.ownerDocument.defaultView, desktop = win?.jokoDesktop;
  const api = desktop?.regionCapture;
  const activation = useRef<object | undefined>(undefined);
  useLayoutEffect(() => {
    if (!root || !owner || !api) return;
    activation.current = {};
    const release = registerCaptureComposer(root, () => latest.current);
    return () => { activation.current = undefined; release(); };
  }, [root, owner, api, address.kind, address.identity]);
  const start = api?.startForDraft;
  if (!root || !owner || !win || !start || (desktop?.platform !== "win32" && desktop?.platform !== "darwin")
    || source.disabled || source.locked || !source.policy.images) return undefined;
  return async () => {
    const original = activation.current;
    if (!original) return;
    source.close();
    const doc = root.ownerDocument;
    const current = () => activation.current === original && root.isConnected && latest.current.root === root && latest.current.owner === owner
      && sameDraft(address, latest.current.address) && win.jokoDesktop?.regionCapture === api;
    await waitForMenu(doc);
    if (!current()) return;
    if (latest.current.disabled || latest.current.locked || !latest.current.policy.images) { latest.current.failed(); return; }
    // Only the random occurrence goes to the native host. Neither task ids nor
    // draft contents are needed by the screen selection window.
    const key = randomUuid(), state = registry(doc);
    const expires = win.setTimeout(() => state.tickets.delete(key), 6 * 60_000);
    state.tickets.set(key, { owner, address, policy: latest.current.policy, expires });
    if (!await start(owner, key).catch(() => false)) {
      state.tickets.delete(key);
      win.clearTimeout(expires);
      if (current()) latest.current.failed();
    }
  };
}

export function releaseCaptureTickets(doc: Document, owner: string) {
  const state = registries.get(doc);
  if (state) for (const [key, ticket] of state.tickets) if (ticket.owner === owner) {
    doc.defaultView?.clearTimeout(ticket.expires);
    state.tickets.delete(key);
  }
}

export async function attachRegionCapture(options: {
  doc: Document; owner: string; draftKey?: string; image: AttachmentDraft; current(): boolean; save?: SaveDetachedCapture;
}): Promise<"inserted" | "stored" | "unavailable" | "new"> {
  const { doc, owner, draftKey, image, current, save } = options;
  const state = registry(doc), ticket = draftKey ? state.tickets.get(draftKey) : undefined;
  if (!current() || draftKey !== undefined && ticket?.owner !== owner) return "unavailable";
  if (ticket && draftKey) {
    state.tickets.delete(draftKey);
    doc.defaultView?.clearTimeout(ticket.expires);
  }
  const deadline = Date.now() + 30_000;
  let waiting = false, stable: Entry | undefined;
  while (current()) {
    const entry = choose(state, owner, ticket?.address);
    if (!entry) {
      if (!ticket) return waiting ? "unavailable" : "new";
      const detached = () => current() && !choose(state, owner, ticket.address);
      const stored = await save?.(ticket, image, detached);
      if (stored) return "stored";
      if (detached()) return "unavailable";
      continue;
    }
    const source = entry.current();
    if (source.disabled) return "unavailable";
    // A draft may be visible on two surfaces while one is dispatching.
    const otherLocked = [...state.entries].some(other => {
      if (other === entry || !other.root.isConnected) return false;
      const value = other.current();
      return value.owner === owner && sameDraft(value.address, source.address) && value.locked;
    });
    const expired = Date.now() >= deadline;
    if (!otherLocked && (!waiting || stable === entry || expired)) {
      if (!source.locked) { source.insert(image.file); return "inserted"; }
      // A regular send has already taken its immutable input and cleared the
      // editor. Its next draft is editable. Never override any other lock.
      if (expired && source.insertDuringSend) { source.insertDuringSend(image.file); return "inserted"; }
    }
    if (expired) return "unavailable";
    stable = source.locked || otherLocked ? undefined : entry;
    waiting = true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return "unavailable";
}
