import { useLayoutEffect, useRef, useState, type JSX } from "react";
import { nextNativeFileActionId } from "../native-file-actions.js";
import type { LocalSharingOwner } from "./received-provider-notes.js";
import { Button } from "./ui.js";

export function ProviderShareRosterExport({ owner, bridge, shareId, disabled, chinese }: {
  readonly owner: LocalSharingOwner;
  readonly bridge: NonNullable<NonNullable<Window["jokoDesktop"]>["providerSharing"]>;
  readonly shareId: string;
  readonly disabled: boolean;
  readonly chinese: boolean;
}): JSX.Element {
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const pending = useRef<string | undefined>(undefined);
  useLayoutEffect(() => () => {
    const requestId = pending.current;
    pending.current = undefined;
    if (requestId) void bridge.cancelRoster(requestId).catch(() => {});
  }, [bridge, owner.profileId, owner.serverId, shareId]);
  const save = async (document: Document) => {
    if (pending.current || disabled) return;
    const requestId = nextNativeFileActionId(document);
    pending.current = requestId;
    setStatus("saving");
    try {
      const saved = await bridge.exportRoster(owner.profileId, owner.serverId, requestId, shareId);
      if (pending.current === requestId) setStatus(saved ? "saved" : "idle");
    } catch {
      if (pending.current === requestId) setStatus("failed");
    } finally {
      if (pending.current === requestId) pending.current = undefined;
    }
  };
  return <div className="settings-actions">
    <Button disabled={disabled || status === "saving"} onClick={event => { void save(event.currentTarget.ownerDocument); }}>
      {chinese ? "导出成员名册 (CSV)" : "Export member roster (CSV)"}
    </Button>
    {status === "saved" && <span role="status">{chinese ? "成员名册已保存。" : "Member roster saved."}</span>}
    {status === "failed" && <span role="alert">{chinese ? "未能确认保存结果，请检查文件并刷新名册后重试。" : "Could not confirm the save. Check the file and refresh the roster before retrying."}</span>}
  </div>;
}
