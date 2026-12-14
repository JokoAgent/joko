import { Code, ConnectError } from "@connectrpc/connect";
import { LocalOnlyDraft, pairedDraftBytes, type PairedComposerDraft } from "@joko/contracts";
import { pairedDraftDirection, pairedDraftPatch, type DraftCheckpoint, type PairedDraftPort } from "@joko/connection-transport";
import type { LocalState } from "./local-state.js";
import type { AppSnapshot, ConnectionProfile, SessionView, TargetView } from "./model.js";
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

export function newDraftOriginCurrent(row: PairedNewDraftOrigin, snapshot: AppSnapshot): boolean {
  if (!dialogueBackends(snapshot.backends, snapshot.settings.backendSettings).some(item =>
    item.id === row.backendId && item.instanceGeneration === row.backendGeneration)) return false;
  const project = row.target;
  return !project || newSessionTargets(snapshot.targets, snapshot.settings.backendSettings).some(item =>
    item.id === project.id && item.workspaceId === project.workspaceId && item.backendId === row.backendId
    && item.revision === project.revision && item.trusted);
}

async function publishSavedDraft(id: string | undefined, draft: PairedComposerDraft | undefined, port: PairedDraftPort,
  active: () => boolean | Promise<boolean>, checkpoint: (next?: DraftCheckpoint) => Promise<DraftCheckpoint | undefined>) {
  const digest = draft ? sha256HexSync(pairedDraftBytes(id, draft)) : "";
  if (!await active()) return false;
  const head = await port.read(false);
  const base = await checkpoint();
  if (!await active()) return false;
  const direction = pairedDraftDirection(base, head, digest);
  if (direction === "pull" || direction === "conflict") return false;
  let receipt = head;
  if (direction === "push") {
    if (draft?.sessionMentions.length && !head.supportsSessionMentions) throw new LocalOnlyDraft("This node cannot keep task references in paired drafts.");
    if (draft?.artifactMentions.length && !head.supportsArtifactMentions) throw new LocalOnlyDraft("This node cannot keep artifact references in paired drafts.");
    await checkpoint({ revision: head.revision.toString(), digest: head.digest, pending: digest });
    if (!await active()) return false;
    const patch = port.writePatch && draft && pairedDraftPatch(draft, digest, head.fileDigests, sha256HexSync);
    receipt = patch && port.writePatch ? await port.writePatch(head.revision, patch) : await port.write(head.revision, draft);
    if (receipt.revision !== head.revision + 1n || receipt.digest !== digest) throw new Error("Draft acknowledgement changed.");
  }
  if (!await active()) return false;
  await checkpoint({ revision: receipt.revision.toString(), digest });
  return true;
}

const retryable = (error: unknown) => !(error instanceof LocalOnlyDraft) && ![Code.PermissionDenied, Code.Unauthenticated,
  Code.NotFound, Code.FailedPrecondition, Code.InvalidArgument, Code.Unimplemented].includes(ConnectError.from(error).code);

/** Reconnect replays only the saved edit. Choosing a conflict or installing a remote draft requires its editor. */
export async function flushPairedDraftOutbox(
  local: Pick<LocalState, "listPendingPairedDrafts" | "readDraftSnapshot" | "pairedDraftCheckpoint" | "pendingPairedDraftCurrent"
    | "pendingNewComposerDraft" | "newComposerCheckpoint">,
  profile: ConnectionProfile, signal: AbortSignal,
  current: (row: PendingPairedDraft) => boolean, open: (row: PendingPairedDraft) => PairedDraftPort | undefined,
  newComposer?: { current(row: PendingPairedNewDraft): boolean; open(): PairedDraftPort | undefined }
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
      if (await publishSavedDraft(row.id, draft, port, active,
        next => local.pairedDraftCheckpoint(profile, row.id, row.generation, "application", next))) {
        await local.pendingPairedDraftCurrent(profile, row, true);
      }
    } catch (error) {
      if (!signal.aborted && retryable(error)) retry = true;
    }
  }
  if (newComposer && !signal.aborted) {
    try {
      const saved = await local.pendingNewComposerDraft(profile);
      if (!saved) return retry;
      const { row, draft } = saved;
      const active = () => !signal.aborted && newComposer.current(row);
      if (!active()) return retry;
      // Only the ordinary first message is shared. Creation settings stay in this browser.
      const body = await encodeNewComposerDraft({ text: draft.text, editorDocument: draft.editorDocument, attachments: draft.attachments,
        mentions: draft.mentions, inlineMentionRanges: draft.inlineMentionRanges, browserComments: draft.browserComments,
        builtinSkillIntent: draft.builtinSkillIntent, deliveryMode: "prompt" }, signal);
      const port = active() && newComposer.open();
      if (port) await publishSavedDraft(undefined, body, port, active, next => local.newComposerCheckpoint(profile, next, row));
    } catch (error) {
      if (!signal.aborted && retryable(error)) retry = true;
    }
  }
  return retry;
}
