import { useEffect, useRef, useState, type JSX } from "react";
import type { DesktopRemoteDesktopConsentPrompt } from "@joko/contracts";
import { Button, Modal } from "./ui.js";

export function RemoteDesktopConsentDialog({ locale }: { readonly locale: string }): JSX.Element | null {
  const consent = window.jokoDesktop?.remoteDesktop?.consent;
  const [prompt, setPrompt] = useState<DesktopRemoteDesktopConsentPrompt>();
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!consent) return;
    let active = true;
    let notified = false;
    const unsubscribe = consent.subscribe(value => { notified = true; if (active) setPrompt(value); });
    void consent.read().then(value => { if (active && !notified) setPrompt(value); }).catch(() => undefined);
    return () => { active = false; unsubscribe(); };
  }, [consent]);
  if (!consent || !prompt) return null;
  const chinese = locale === "zh-CN";
  const decide = async (approve: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await consent.answer(prompt.requestId, approve); }
    finally { setBusy(false); }
  };
  return <Modal open title={chinese ? "启用远程桌面？" : "Enable Remote Desktop?"}
    description={chinese ? `${prompt.controllerName} 请求此电脑启用远程桌面。` : `${prompt.controllerName} is asking to enable Remote Desktop on this computer.`}
    dismissOnBackdrop={false} onClose={() => void decide(false).catch(() => undefined)} initialFocus={() => cancel.current}>
    <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{prompt.purpose}</p>
    <p>{chinese ? "同意后，已获准的设备可连接。你可以随时在设置中关闭远程桌面。" : "Approved devices can connect after you enable it. You can turn it off in Settings."}</p>
    <div className="dialog-actions">
      <button type="button" className="button button--secondary" ref={cancel} disabled={busy}
        onClick={() => void decide(false).catch(() => undefined)}>{chinese ? "拒绝" : "Decline"}</button>
      <Button tone="primary" disabled={busy} onClick={() => void decide(true).catch(() => undefined)}>{chinese ? "启用远程桌面" : "Enable Remote Desktop"}</Button>
    </div>
  </Modal>;
}
