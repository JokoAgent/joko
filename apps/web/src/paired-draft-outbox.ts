import { Code, ConnectError } from "@connectrpc/connect";
import { LocalOnlyDraft, pairedDraftBytes } from "@joko/contracts";
import { consumeNewComposerDraft, publishPairedDraftEdit, type DraftCheckpoint, type NewComposerClearReceipt, type PairedDraftPort } from "@joko/connection-transport";
import type { LocalState } from "./local-state.js";
import type { AppSnapshot, ConnectionProfile, NewSessionLocalDraft, SessionView, TargetView } from "./model.js";
import { dialogueBackends, newSessionTargets } from "./components/new-session-options.js";
import { encodeNewComposerDraft, encodeWebDraft } from "./paired-composer-draft.js";
import { sha256HexSync } from "./web-crypto.js";

export type PairedDraftTask = Pick<SessionView, "targetId" | "backendId" | "generation">;
export interface PendingPairedDraft extends PairedDraftTask {
  id: string;
  owner: string;
  revision: number;
}

export interface PairedNewDraftOrigin {
  owner: string;
  profileId: string;
  backendId: string;
  backendGeneration?: number;
  target?: Pick<TargetView, "id" | "revision" | "workspaceId">;
}
export interface PendingPairedNewDraft extends PairedNewDraftOrigin { token: string }
export interface PairedNewDraftClear extends NewComposerClearReceipt {
  readonly origin: PairedNewDraftOrigin;
}
export interface PendingPairedNewDraftClear extends PairedNewDraftClear {
  readonly operationId: string;
}

export function newDraftOriginCurrent(row: PairedNewDraftOrigin, snapshot: AppSnapshot): boolean {
  if (!dialogueBackends(snapshot.backends, snapshot.settings.backendSettings).some(item =>
    item.id === row.backendId && item.instanceGeneration === row.backendGeneration)) return false;
  const project = row.target;
  return !project || newSessionTargets(snapshot.targets, snapshot.settings.backendSettings).some(item =>
    item.id === project.id && item.workspaceId === project.workspaceId && item.backendId === row.backendId
    && item.revision === project.revision && item.trusted);
}

const retryable = (error: unknown) => !(error instanceof LocalOnlyDraft) && ![Code.PermissionDenied, Code.Unauthenticated,
  Code.NotFound, Code.FailedPrecondition, Code.InvalidArgument, Code.Unimplemented].includes(ConnectError.from(error).code);

export async function preparePairedNewDraftClear(origin: PairedNewDraftOrigin, base: DraftCheckpoint | undefined,
  form: NewSessionLocalDraft, signal: AbortSignal): Promise<PairedNewDraftClear | undefined> {
  if (!base || !base.digest && !base.pending) return;
  const body = await encodeNewComposerDraft({ ...form, deliveryMode: "prompt" }, signal);
  if (!body) return;
  const submitted = sha256HexSync(pairedDraftBytes(undefined, body));
  if (base.digest === submitted || base.pending === submitted) return { origin, base, submitted };
}

/** Reconnect replays only the saved edit. Choosing a conflict or installing a remote draft requires its editor. */
export async function flushPairedDraftOutbox(
  local: Pick<LocalState, "listPendingPairedDrafts" | "readDraftSnapshot" | "pairedDraftCheckpoint" | "pendingPairedDraftCurrent"
    | "pendingNewComposerDraft" | "pendingNewComposerDraftCurrent" | "newComposerCheckpoint"
    | "pendingNewComposerClear" | "finishNewComposerClear">,
  profile: ConnectionProfile, signal: AbortSignal,
  current: (row: PendingPairedDraft) => boolean, open: (row: PendingPairedDraft) => PairedDraftPort | undefined,
  newComposer?: { current(row: PairedNewDraftOrigin): boolean; open(): PairedDraftPort | undefined }
): Promise<boolean> {
  let retry = false;
  for (const row of await local.listPendingPairedDrafts(profile)) {
    if (signal.aborted) break;
    if (!current(row)) continue;
    const active = async () => !signal.aborted && current(row) && await local.pendingPairedDraftCurrent(profile, row)
      && !signal.aborted && current(row);
    try {
      const snap = await local.readDraftSnapshot(profile.serverId, profile.id, row.id, "application");
      if (snap.revision !== row.revision || !snap.draft) {
        await local.pendingPairedDraftCurrent(profile, row, true);
        continue;
      }
      if (!await active()) continue;
      const port = open(row);
      if (!port) continue;
      const draft = await encodeWebDraft(snap.draft, signal);
      if (await publishPairedDraftEdit(row.id, draft, { ...port,
        checkpoint: next => local.pairedDraftCheckpoint(profile, row.id, row.generation, "application", next)
      }, active, sha256HexSync)) {
        await local.pendingPairedDraftCurrent(profile, row, true);
      }
    } catch (error) {
      if (!signal.aborted && retryable(error)) retry = true;
    }
  }
  if (newComposer && !signal.aborted) {
    const clear = await local.pendingNewComposerClear(profile);
    if (clear && newComposer.current(clear.origin)) {
      const active = async () => !signal.aborted && newComposer.current(clear.origin)
        && (await local.pendingNewComposerClear(profile))?.operationId === clear.operationId && !signal.aborted && newComposer.current(clear.origin);
      try {
        const port = await active() && newComposer.open();
        if (port) {
          await consumeNewComposerDraft({ ...port, checkpoint: next => local.newComposerCheckpoint(profile, next) }, clear, active);
          if (await active()) await local.finishNewComposerClear(profile, clear.operationId);
        }
      } catch (error) {
        if (!signal.aborted && retryable(error)) retry = true;
        else if (await active()) await local.finishNewComposerClear(profile, clear.operationId);
      }
    }
    try {
      const saved = await local.pendingNewComposerDraft(profile);
      if (!saved) return retry;
      const { row, draft } = saved;
      const active = async () => !signal.aborted && newComposer.current(row) && await local.pendingNewComposerDraftCurrent(profile, row)
        && !signal.aborted && newComposer.current(row);
      if (!await active()) return retry;
      // Only the ordinary first message is shared. Creation settings stay in this browser.
      const body = await encodeNewComposerDraft({ text: draft.text, editorDocument: draft.editorDocument, attachments: draft.attachments,
        mentions: draft.mentions, inlineMentionRanges: draft.inlineMentionRanges, browserComments: draft.browserComments,
        builtinSkillIntent: draft.builtinSkillIntent, deliveryMode: "prompt",
        ...(draft.voiceDictation === true ? { voiceDictation: true } : {}) }, signal);
      const port = await active() && newComposer.open();
      if (port) await publishPairedDraftEdit(undefined, body, { ...port, checkpoint: next => local.newComposerCheckpoint(profile, next, row) },
        active, sha256HexSync);
    } catch (error) {
      if (!signal.aborted && retryable(error)) retry = true;
    }
  }
  return retry;
}
