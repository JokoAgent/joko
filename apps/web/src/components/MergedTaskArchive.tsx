import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ExtensionCardArchiveStatus as Status, type ExtensionCard } from "@joko/contracts";
import { composerDraftIsEmpty } from "../composer-quote-document.js";
import type { AppController } from "../controller.js";
import type { SessionView } from "../model.js";
import { automaticArchiveSlot, matchExtensionCardPullRequest } from "./extension-card-pr-slots.js";
import type { RunAction, Translator } from "./types.js";
import { Button } from "./ui.js";

interface Candidate {
  readonly session: SessionView;
  readonly card: ExtensionCard;
  readonly merged: boolean;
  readonly cycle: string;
}

interface Visit extends Candidate {
  readonly abort: AbortController;
  retry?: ReturnType<typeof setTimeout>;
  left: boolean;
  submitting: boolean;
}

function identity(session: SessionView) {
  return JSON.stringify([session.id, session.backendId, session.targetId, session.createdAt, String(session.generation)]);
}

function eligible(session: SessionView): boolean {
  return !session.archived && !session.hidden && !session.pinned && !session.partnerSnoozeAllowed
    && !session.collaborationWorker && !session.pairedWorkerOrigin && !session.messagingOrigin
    && !session.remoteWorkspace && !session.derivationOrigin?.sideChat && !session.provisionalDraftId;
}

function candidate(controller: AppController, session: SessionView): Candidate | undefined {
  if (!eligible(session)) return;
  const requests = session.codeHostPullRequests ?? [];
  if (!requests.length || requests.some(pr => pr.projection?.state === "closed")) return;
  const timeline = controller.state.snapshot.timelineBySession.get(session.id);
  if (!timeline) return;
  for (let i = timeline.length - 1; i >= 0; i--) {
    const card = timeline[i]?.extensionCard;
    if (!card?.updatedAt || card.sessionId !== session.id) continue;
    const slot = automaticArchiveSlot(card);
    if (!slot || !matchExtensionCardPullRequest(slot, requests)) continue;
    return { session, card, merged: requests.every(pr => pr.projection?.state === "merged"),
      cycle: JSON.stringify([identity(session), requests.map(pr => pr.key).sort()]) };
  }
}

function sameCard(a: ExtensionCard, b: ExtensionCard) {
  return a.cardId === b.cardId && a.extensionId === b.extensionId && a.html === b.html
    && a.updatedAt?.seconds === b.updatedAt?.seconds && a.updatedAt?.nanos === b.updatedAt?.nanos;
}

function stop(visit: Visit) {
  clearTimeout(visit.retry);
  visit.abort.abort();
}

interface Receipt { readonly session: SessionView; readonly dirty: boolean }

/** Mounted once per authenticated connection. Only a committed change of task
 * visibility counts as leaving. Poster unmount, reconnect and disposal do not. */
export function MergedTaskArchive({ controller, viewed, t, runAction }: {
  controller: AppController; viewed: readonly string[]; t: Translator; runAction: RunAction;
}) {
  const latest = useRef(controller);
  const visits = useRef(new Map<string, Visit>());
  const cancelled = useRef(new Set<string>());
  const [hints, setHints] = useState<readonly Visit[]>([]);
  const [receipt, setReceipt] = useState<Receipt>();
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(undefined), 8_000);
    return () => clearTimeout(timer);
  }, [receipt]);
  useLayoutEffect(() => () => {
    for (const visit of visits.current.values()) stop(visit);
    visits.current.clear();
  }, []);

  function retire(visit: Visit) {
    if (visits.current.get(visit.session.id) !== visit) return;
    visits.current.delete(visit.session.id);
    stop(visit);
    setHints(prev => prev.includes(visit) ? prev.filter(item => item !== visit) : prev);
  }

  async function check(visit: Visit) {
    const { card, session, abort: { signal } } = visit;
    const { id } = session;
    const current = () => {
      const state = latest.current.state;
      const task = state.snapshot.sessions.find(item => item.id === id);
      return !signal.aborted && visits.current.get(id) === visit && task && eligible(task)
        && identity(task) === identity(session) && task.lastUserInputAt === session.lastUserInputAt
        && !state.pairedDraftSessionIds?.has(id);
    };
    try {
      const api = latest.current.extensionCardApi();
      if (!api?.reviewArchive || !api.archiveAfterMerge || !current()) return;
      const review = await api.reviewArchive({ sessionId: id, cardId: card.cardId, cardUpdatedAt: card.updatedAt,
        sessionGeneration: session.generation, ...(session.lastUserInputAt === undefined ? {} : { lastUserInputAtMs: BigInt(session.lastUserInputAt) }) }, { signal });
      if (!current()) return;
      if (review.status === Status.WAITING) {
        visit.retry = setTimeout(() => { delete visit.retry; void check(visit); }, 5 * 60_000);
        return;
      }
      if (review.status === Status.DIRTY) {
        if (visit.left) setReceipt({ session, dirty: true });
        return;
      }
      if (review.status !== Status.READY || !review.reviewDigest) return;
      if (!visit.left) {
        setHints(prev => prev.includes(visit) ? prev : [...prev, visit]);
        return;
      }
      const draft = await latest.current.readDraft(id);
      if (!current() || (draft && !composerDraftIsEmpty(draft))) return;
      visit.submitting = true;
      await api.archiveAfterMerge(id, card.cardId, review.reviewDigest, signal);
      if (!signal.aborted) setReceipt({ session, dirty: false });
    } catch {
      // Unknown status, unavailable draft storage and retired authorities all keep the task open.
    } finally {
      if (visit.left && !visit.retry) retire(visit);
    }
  }

  useLayoutEffect(() => {
    latest.current = controller;
    const active = new Set(viewed);
    const sessions = controller.state.snapshot.sessions;
    for (const [id, visit] of visits.current) {
      const task = sessions.find(item => item.id === id);
      if (visit.submitting) continue;
      if (!task || !eligible(task) || identity(task) !== identity(visit.session)) { retire(visit); continue; }
      if (task.lastUserInputAt !== visit.session.lastUserInputAt) {
        if (visit.merged || visit.left) cancelled.current.add(visit.cycle);
        retire(visit);
        continue;
      }
      if (active.has(id)) {
        if (visit.left) retire(visit);
      } else if (!visit.left) {
        // A new signal fences even a late READY response from the still-visible review.
        retire(visit);
        if (cancelled.current.has(visit.cycle)) continue;
        const left: Visit = { ...visit, left: true, abort: new AbortController() };
        delete left.retry;
        visits.current.set(id, left);
        void check(left);
      }
    }
    for (const id of active) {
      const task = sessions.find(item => item.id === id);
      const next = task && candidate(controller, task);
      const previous = visits.current.get(id);
      if (previous?.submitting) continue;
      if (next && task?.codeHostPullRequests?.some(pr => pr.projection?.state === "open")) cancelled.current.delete(next.cycle);
      if (previous && (!next || next.cycle !== previous.cycle || !sameCard(next.card, previous.card)
        || next.merged !== previous.merged || cancelled.current.has(next.cycle))) retire(previous);
      if (!next || visits.current.has(id) || cancelled.current.has(next.cycle)) continue;
      const visit: Visit = { ...next, left: false, submitting: false, abort: new AbortController() };
      visits.current.set(id, visit);
      if (next.merged) void check(visit);
    }
  });

  return <>
    {hints.map(visit => <div key={visit.session.id} className="offline-banner" role="status">
      <span>{t("extensionCards.archiveOnLeave", { title: visit.session.name })}</span>
      <Button tone="ghost" onClick={() => { cancelled.current.add(visit.cycle); retire(visit); }}>{t("extensionCards.keepOpen")}</Button>
    </div>)}
    {receipt && <div className="offline-banner" role="status">
      <span>{t(receipt.dirty ? "extensionCards.archiveDirty" : "extensionCards.archivedAfterMerge", { title: receipt.session.name })}</span>
      {!receipt.dirty && <Button tone="ghost" onClick={() => {
        const original = receipt.session;
        setReceipt(undefined);
        runAction("unarchive:" + original.id, async () => {
          const task = latest.current.state.snapshot.sessions.find(item => item.id === original.id);
          if (!task?.archived || identity(task) !== identity(original)) return;
          await latest.current.archiveSession(original.id, false);
        });
      }}>{t("extensionCards.undoArchive")}</Button>}
    </div>}
  </>;
}
