import { useLayoutEffect, useRef } from "react";
import type { ButtonHTMLAttributes } from "react";
import { authenticatedConnectionKey } from "./connection-owner.js";
import type { AppController } from "./controller.js";
import { partnerSourceKey, validatePartnerSourceOwner, validatePartnerSourceSession, type PartnerSourceRow } from "./partner-sources.js";
import { cancelSessionWindowDragPreview } from "./session-window-drag-preview.js";
import type { SessionSplitLayout } from "./session-split-layout.js";
import { randomUuid } from "./web-crypto.js";

export interface PartnerDrop {
  readonly owner: string;
  readonly source: string;
  readonly epoch: number;
  readonly id: string;
  readonly revision: bigint;
}

const type = "application/x-joko-partner-split";
const drags = new WeakMap<Document, { token: string; row: HTMLButtonElement; drop: PartnerDrop; clear(): void }>();

export function localPartnerDrop(controller: AppController, source: string, row: PartnerSourceRow): PartnerDrop | undefined {
  const { activeProfile, partnerSources } = controller.state;
  const owner = authenticatedConnectionKey(controller.state);
  if (!owner || !activeProfile || partnerSourceKey(activeProfile) !== source || row.initializationState !== "ready") return;
  const directory = partnerSources?.find(item => item.key === source && item.status === "online");
  if (!directory?.rows.some(item => item.id === row.id && item.revision === row.revision)) return;
  return { owner, source, epoch: directory.epoch, id: row.id, revision: row.revision };
}

// Keep the conversation and credential scope in the originating document. A
// cross-window drag must never resolve to a coincidentally matching local id.
export function withPartnerSplitDrag(props: ButtonHTMLAttributes<HTMLButtonElement>, drop: PartnerDrop | undefined): ButtonHTMLAttributes<HTMLButtonElement> {
  if (!drop) return props;
  return { ...props, draggable: true, onDragStart(event) {
    const row = event.currentTarget, doc = row.ownerDocument;
    drags.get(doc)?.clear();
    props.onDragStart?.(event);
    if (event.defaultPrevented) return;
    const token = randomUuid();
    const clear = () => {
      if (drags.get(doc)?.token === token) drags.delete(doc);
      doc.removeEventListener("dragend", clear, true);
      doc.removeEventListener("visibilitychange", clear);
      doc.removeEventListener("keydown", cancel, true);
      doc.defaultView?.removeEventListener("pagehide", clear);
    };
    const cancel = (key: KeyboardEvent) => { if (key.key === "Escape") clear(); };
    try {
      event.dataTransfer.effectAllowed = "copyMove";
      event.dataTransfer.setData(type, token);
    } catch {
      if (doc.defaultView) cancelSessionWindowDragPreview(doc.defaultView);
      event.preventDefault();
      return;
    }
    drags.set(doc, { token, row, drop, clear });
    doc.addEventListener("dragend", clear, true);
    doc.addEventListener("visibilitychange", clear);
    doc.addEventListener("keydown", cancel, true);
    doc.defaultView?.addEventListener("pagehide", clear);
    event.stopPropagation();
  }, onDragEnd(event) {
    drags.get(event.currentTarget.ownerDocument)?.clear();
    props.onDragEnd?.(event);
  } };
}

export function acceptsPartnerDrop(doc: Document, data: DataTransfer): boolean {
  return !!drags.get(doc)?.row.isConnected && doc.visibilityState === "visible" && Array.from(data.types).includes(type);
}

export function takePartnerDrop(doc: Document, data: DataTransfer): PartnerDrop | undefined {
  const active = drags.get(doc);
  if (!active || !acceptsPartnerDrop(doc, data) || data.getData(type) !== active.token) return;
  active.clear();
  if (doc.defaultView) cancelSessionWindowDragPreview(doc.defaultView);
  return active.drop;
}

function checkPartnerDrop(controller: AppController, drop: PartnerDrop) {
  const state = controller.state, profile = state.activeProfile;
  if (!profile || document.visibilityState !== "visible" || authenticatedConnectionKey(state) !== drop.owner
    || partnerSourceKey(profile) !== drop.source || !state.partnerSources?.some(source =>
      source.key === drop.source && source.epoch === drop.epoch && source.status === "online"
      && source.rows.some(row => row.id === drop.id && row.revision === drop.revision && row.initializationState === "ready"))) {
    throw new Error("The selected partner changed.");
  }
  validatePartnerSourceOwner(profile, state.snapshot);
  return state.snapshot;
}

export async function resolvePartnerDrop(current: () => AppController, drop: PartnerDrop, signal: AbortSignal) {
  signal.throwIfAborted();
  const controller = current();
  checkPartnerDrop(controller, drop);
  const [partner, links] = await Promise.all([controller.getPartner(drop.id, signal), controller.listPartnerSessions(drop.id, signal)]);
  signal.throwIfAborted();
  const snapshot = checkPartnerDrop(current(), drop);
  if (partner.revision !== drop.revision) throw new Error("The selected partner changed.");
  return validatePartnerSourceSession(drop.id, partner, links, snapshot).session.id;
}

export function usePartnerSplitDrop(controller: AppController, taskScope: string | undefined, layout: SessionSplitLayout) {
  const current = useRef(controller);
  current.current = controller;
  const pending = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    const retire = () => { pending.current?.abort(); pending.current = undefined; };
    document.addEventListener("visibilitychange", retire);
    return () => { document.removeEventListener("visibilitychange", retire); retire(); };
  }, [taskScope, layout]);
  return (drop: PartnerDrop, open: (sessionId: string) => void, failed: () => void) => {
    if (!taskScope) return;
    pending.current?.abort();
    const request = pending.current = new AbortController();
    void resolvePartnerDrop(() => current.current, drop, request.signal).then(id => {
      if (!request.signal.aborted) open(id);
    }).catch(() => { if (!request.signal.aborted) failed(); }).finally(() => {
      if (pending.current === request) pending.current = undefined;
    });
  };
}
