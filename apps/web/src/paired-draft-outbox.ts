import { Code, ConnectError } from "@connectrpc/connect";
import { LocalOnlyDraft, pairedDraftBytes } from "@joko/contracts";
import { pairedDraftDirection, pairedDraftPatch, type PairedDraftPort } from "@joko/connection-transport";
import type { LocalState } from "./local-state.js";
import type { ConnectionProfile, SessionView } from "./model.js";
import { encodeWebDraft } from "./paired-composer-draft.js";
import { sha256HexSync } from "./web-crypto.js";

export type PairedDraftTask = Pick<SessionView, "targetId" | "backendId" | "generation">;
export interface PendingPairedDraft extends PairedDraftTask {
  id: string;
  owner: string;
  revision: number;
}

/** Reconnect replays only the saved edit. Choosing a conflict or installing a remote draft requires its editor. */
export async function flushPairedDraftOutbox(
  local: Pick<LocalState, "listPendingPairedDrafts" | "readDraftSnapshot" | "pairedDraftCheckpoint" | "pendingPairedDraftCurrent">,
  profile: ConnectionProfile, signal: AbortSignal,
  current: (row: PendingPairedDraft) => boolean, open: (row: PendingPairedDraft) => PairedDraftPort | undefined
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
      const digest = draft ? sha256HexSync(pairedDraftBytes(row.id, draft)) : "";
      const head = await port.read(false);
      const base = await local.pairedDraftCheckpoint(profile, row.id, row.generation, "application");
      if (!await active()) continue;
      const direction = pairedDraftDirection(base, head, digest);
      if (direction === "pull" || direction === "conflict") continue;
      let receipt = head;
      if (direction === "push") {
        await local.pairedDraftCheckpoint(profile, row.id, row.generation, "application", {
          revision: head.revision.toString(), digest: head.digest, pending: digest
        });
        if (!await active()) continue;
        const patch = port.writePatch && draft && pairedDraftPatch(draft, digest, head.fileDigests, sha256HexSync);
        receipt = patch && port.writePatch ? await port.writePatch(head.revision, patch) : await port.write(head.revision, draft);
        if (receipt.revision !== head.revision + 1n || receipt.digest !== digest) throw new Error("Draft acknowledgement changed.");
      }
      if (!await active()) continue;
      await local.pairedDraftCheckpoint(profile, row.id, row.generation, "application", { revision: receipt.revision.toString(), digest });
      await local.pendingPairedDraftCurrent(profile, row, true);
    } catch (error) {
      if (!signal.aborted && !(error instanceof LocalOnlyDraft) && ![Code.PermissionDenied, Code.Unauthenticated, Code.NotFound,
        Code.FailedPrecondition, Code.InvalidArgument, Code.Unimplemented].includes(ConnectError.from(error).code)) retry = true;
    }
  }
  return retry;
}
