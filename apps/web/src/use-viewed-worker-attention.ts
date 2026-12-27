import { useLayoutEffect, useRef } from "react";
import type { AppController } from "./controller.js";
import { authenticatedConnectionKey } from "./connection-owner.js";
import type { SessionView } from "./model.js";
import {
  retrySessionAttentionAcknowledgement,
  sessionAttentionAcknowledgementRetryDelayMs,
  sidebarAttentionReadKey,
  viewerAttentionCursorWhenHistoryReady
} from "./sidebar-layout.js";

export function workerPaneOwner(connection: string | undefined, session: SessionView | undefined): string | undefined {
  return connection !== undefined && session && (session.collaborationWorker || session.pairedWorkerOrigin)
    ? JSON.stringify([connection, sidebarAttentionReadKey(session)])
    : undefined;
}

// A pane can move between the primary, secondary and compact trees while the same
// request is in flight. All panes in one authenticated window share the receipt.
export type WorkerAttentionReceipts = Map<string, Promise<void>>;

export function useViewedWorkerAttention(
  controller: AppController,
  session: SessionView | undefined,
  history: Parameters<typeof viewerAttentionCursorWhenHistoryReady>[2],
  visible: boolean,
  receipts: WorkerAttentionReceipts
): void {
  const { state } = controller;
  const owner = workerPaneOwner(authenticatedConnectionKey(state), session);
  const cursor = owner && session && visible && !state.sessionAccess && state.taskSource?.kind !== "joined"
    && state.snapshot.backends.find(backend => backend.id === session.backendId)?.capabilities.get("session.attention")?.supported
    ? viewerAttentionCursorWhenHistoryReady(session, state.snapshot.generation, history, true) : undefined;
  const key = cursor && JSON.stringify([owner, cursor.generation.toString(), cursor.sequence.toString(), cursor.opaqueToken]);
  const latest = useRef({ controller, session, cursor });
  useLayoutEffect(() => { latest.current = { controller, session, cursor }; });
  useLayoutEffect(() => {
    if (!key) return;
    let disposed = false;
    let failures = 0;
    let timer: number | undefined;
    const submit = (): void => {
      const current = latest.current;
      if (disposed || !current.session || !current.cursor || document.visibilityState !== "visible" || !document.hasFocus()) return;
      let receipt = receipts.get(key);
      if (!receipt) {
        receipt = current.controller.acknowledgeSessionAttention(current.session.id, current.cursor);
        receipts.set(key, receipt);
        if (receipts.size > 512) receipts.delete(receipts.keys().next().value!);
      }
      void receipt.catch((error: unknown) => {
        if (!retrySessionAttentionAcknowledgement(error)) return;
        if (receipts.get(key) === receipt) receipts.delete(key);
        if (!disposed) timer = window.setTimeout(submit, sessionAttentionAcknowledgementRetryDelayMs(++failures));
      });
    };
    // Let split layout effects publish the committed visible IDs before consuming a cursor.
    void Promise.resolve().then(submit);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [key, receipts]);
}
