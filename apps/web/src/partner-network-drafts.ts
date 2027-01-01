import type { GroupQuote, NetworkTrackedMention, PartnerNetworkAttachment, SendPartnerNetworkRequest } from "@joko/contracts";
import type { AttachmentDraft, ConnectionProfile } from "./model.js";

export interface NetworkComposerDraft {
  readonly quotes?: readonly GroupQuote[];
  readonly topicTitle?: string; readonly text: string; readonly mentions: readonly string[]; readonly mentionAll: boolean; readonly forcePlan: boolean;
  readonly quoteId: string; readonly attachments: readonly PartnerNetworkAttachment[]; readonly tracked: readonly NetworkTrackedMention[];
  readonly localAttachments?: readonly AttachmentDraft[];
  readonly editing?: { readonly request: SendPartnerNetworkRequest; readonly useOriginalAudience: boolean };
}
export function networkDraftScope(profile: ConnectionProfile | undefined, roomId: string, joinId: string): string {
  return JSON.stringify([profile?.serverId, profile?.id, profile?.deviceId, roomId, joinId]);
}

const drafts = new Map<string, NetworkComposerDraft>();
const editors = new Map<string, Set<() => void>>();

/** The main room and every open thread must retire before their unmount handlers can park drafts again. */
export function watchNetworkDraftRemoval(scope: string, retire: () => void): () => void {
  const active = editors.get(scope) ?? new Set<() => void>();
  editors.set(scope, active);
  active.add(retire);
  return () => {
    active.delete(retire);
    if (!active.size) editors.delete(scope);
  };
}

export function discardNetworkDrafts(scope: string): void {
  for (const id of drafts.keys()) if (JSON.parse(id)[0] === scope) drafts.delete(id);
  for (const retire of editors.get(scope) ?? []) retire();
}
const key = (ownerRoom: string, thread: string) => JSON.stringify([ownerRoom, thread]);
export function readNetworkDraft(ownerRoom: string, thread: string): NetworkComposerDraft {
  return drafts.get(key(ownerRoom, thread)) ?? { text: "", mentions: [], mentionAll: false, forcePlan: false, quoteId: "", attachments: [], tracked: [] };
}
/** This run retains each draft's original files and editable vectors beside its uploaded references. */
export function writeNetworkDraft(ownerRoom: string, thread: string, draft: NetworkComposerDraft): void {
  const id = key(ownerRoom, thread); drafts.delete(id);
  if (draft.text || draft.quotes?.length || draft.topicTitle || draft.quoteId || draft.attachments.length || draft.localAttachments?.length || draft.forcePlan || draft.mentions.length || draft.mentionAll) drafts.set(id, { ...draft, attachments: [...draft.attachments], mentions: [...draft.mentions], tracked: [...draft.tracked], localAttachments: [...draft.localAttachments ?? []] });
  while (drafts.size > 100) drafts.delete(drafts.keys().next().value!);
}
