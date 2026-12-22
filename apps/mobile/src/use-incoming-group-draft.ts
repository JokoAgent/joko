import { useEffect, useRef, useState } from "react";
import type { MobileComposerDraftStore } from "./composer-draft-store";
import { MOBILE_MAXIMUM_ATTACHMENTS, type MobileLocalComposerAttachment } from "./mobile-attachments";
import { mobileComposerInput, type MobileComposerDraft } from "./mobile-composer-document";
import { mobilePartnerGroupDraftSessionId } from "./mobile-incoming-share-order";

export type GroupShareStore = Pick<MobileComposerDraftStore, "readSnapshot" | "clearIfRevision">;
export function groupShareContent(draft: MobileComposerDraft) {
  const files = draft.attachments.filter((file): file is MobileLocalComposerAttachment => file.state === "local");
  if (files.length !== draft.attachments.length) throw new Error("Unavailable group share.");
  const text = draft.text.trim() ? mobileComposerInput({ ...draft, attachments: [] }).parts
    .flatMap(part => part.content.case === "text" ? [part.content.value] : []).join("") : "";
  return { text, files };
}

// Consume a confirmed native import only in the live main composer. Leave the
// whole batch in the draft store while the current tray is too full to accept it.
export function useIncomingGroupDraft(store: GroupShareStore | undefined, profileId: string | undefined, groupId: string | undefined,
  ready: boolean, existing: readonly MobileLocalComposerAttachment[], append: (value: ReturnType<typeof groupShareContent>) => void,
  locale: string) {
  const apply = useRef(append);
  apply.current = append;
  const [notice, setNotice] = useState<string>();
  const fileIds = JSON.stringify(existing.map(item => item.attachmentId));
  useEffect(() => {
    setNotice(undefined);
    if (!profileId || !groupId || !store || !ready) return;
    let active = true;
    const identity = { profileId, sessionId: mobilePartnerGroupDraftSessionId(groupId) };
    void store.readSnapshot(identity).then(async ({ draft, revision }) => {
      if (!active || !draft) return;
      const incoming = groupShareContent(draft);
      const seen = new Set<string>(JSON.parse(fileIds));
      const files = incoming.files.filter(item => !seen.has(item.attachmentId));
      if (seen.size + files.length > MOBILE_MAXIMUM_ATTACHMENTS) {
        setNotice(locale === "zh-CN" ? "附件数量超限。移除或发送现有附件后将加入分享内容。" :
          "Remove or send existing attachments to make room for the shared items.");
        return;
      }
      apply.current({ text: incoming.text, files });
      await store.clearIfRevision(identity, revision);
    }).catch(() => {
      if (active) setNotice(locale === "zh-CN" ? "无法读取或确认分享草稿，请重新打开群聊。" :
        "Couldn’t read or confirm the shared draft. Reopen this group to retry.");
    });
    return () => { active = false; };
  }, [store, profileId, groupId, ready, fileIds, locale]);
  return notice;
}
