import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { useLayoutEffect, useRef, useState } from "react";
import {
  ManageReceivedProviderShareNotesRequestSchema, ManageReceivedProviderShareNotesResponseSchema,
  type ProviderSharingReceived, type ReceivedProviderShareNote
} from "@joko/contracts";
import { randomUuid } from "../web-crypto.js";

export interface LocalSharingOwner { readonly profileId: string; readonly serverId: string }

function originalNote(notes: readonly ReceivedProviderShareNote[], row: ProviderSharingReceived) {
  return notes.find(note => note.joinId === row.joinId && note.shareId === row.shareId
    && note.memberId === row.memberId && note.memberGeneration === row.generation);
}

/** Received labels never travel with the ordinary share directory or a guest RPC. */
export function useReceivedProviderNotes(owner: LocalSharingOwner | undefined, rows: readonly ProviderSharingReceived[] | undefined) {
  const [notes, setNotes] = useState<readonly ReceivedProviderShareNote[]>([]);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const saving = useRef(false);
  const bridge = window.jokoDesktop?.providerSharing;
  const profileId = owner?.profileId, serverId = owner?.serverId;
  const active = Boolean(rows && profileId && serverId && bridge);
  useLayoutEffect(() => {
    setNotes([]); setFailed(false);
    return () => { sequence.current++; saving.current = false; };
  }, [profileId, serverId, bridge, active]);
  useLayoutEffect(() => {
    if (!profileId || !serverId || !bridge || !rows || saving.current) return;
    const request = ++sequence.current;
    void bridge.receivedNotes(profileId, serverId, new Uint8Array()).then(bytes => {
      if (request !== sequence.current) return;
      const result = fromBinary(ManageReceivedProviderShareNotesResponseSchema, bytes);
      setNotes(result.notes); setFailed(false);
    }).catch(() => {
      if (request === sequence.current) { setFailed(true); setNotes([]); }
    });
  }, [profileId, serverId, bridge, rows]);
  const save = async (row: ProviderSharingReceived, original: ReceivedProviderShareNote, text: string) => {
    if (!bridge || !profileId || !serverId || saving.current || !rows?.includes(row) || originalNote(notes, row) !== original) return false;
    const request = ++sequence.current;
    saving.current = true;
    try {
      const input = create(ManageReceivedProviderShareNotesRequestSchema, { change: {
        operationId: randomUuid(), joinId: row.joinId, shareId: row.shareId, memberId: row.memberId,
        memberGeneration: row.generation, expectedNoteRevision: original.revision, note: text
      } });
      const bytes = await bridge.receivedNotes(profileId, serverId, toBinary(ManageReceivedProviderShareNotesRequestSchema, input));
      if (request !== sequence.current) return false;
      const result = fromBinary(ManageReceivedProviderShareNotesResponseSchema, bytes);
      const saved = originalNote(result.notes, row);
      if (!saved || saved.text !== text || saved.revision !== original.revision + 1n) return false;
      setNotes(result.notes); setFailed(false);
      return true;
    } finally { if (request === sequence.current) saving.current = false; }
  };
  return { failed, save, find: (row: ProviderSharingReceived) => active && row.state !== "removed" ? originalNote(notes, row) : undefined };
}
