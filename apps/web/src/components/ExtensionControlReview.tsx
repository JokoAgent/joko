import { useEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import { extensionHostUiPermission, type PendingExtensionSettingsOperation } from "../extension-settings-operation.js";
import type { ExtensionCatalogEntryView, ExtensionHostUiDecision, ExtensionSettingsApi } from "../model.js";
import type { Translator } from "./types.js";
import { Button, Modal } from "./ui.js";
import "./extension-host-ui.css";

export function needsExtensionControlReview(entry: ExtensionCatalogEntryView) {
  return entry.hostUiPromptDeferred === false && extensionHostUiPermission(entry)?.granted === false;
}

interface Props {
  readonly controller: AppController;
  readonly t: Translator;
  readonly extension: ExtensionCatalogEntryView;
  readonly scope: string;
  readonly proactive?: boolean;
  readonly disabled?: boolean;
  readonly refresh?: () => Promise<void>;
}

export function ExtensionControlReview(props: Props) {
  const { controller, extension, scope, proactive } = props;
  const { activeProfile, connectionGeneration, connectionState, sessionAccess } = controller.state;
  if (!activeProfile || connectionState !== "connected" || sessionAccess?.role === "guest" || !controller.extensionSettingsApi
    || !extensionHostUiPermission(extension) || proactive && !needsExtensionControlReview(extension)) return null;
  const owner = JSON.stringify([activeProfile.id, activeProfile.deviceId, activeProfile.serverId, activeProfile.origin,
    activeProfile.endpointPublicKey, connectionGeneration, scope, extension.id, extension.revision.toString(), extension.setup.attemptId]);
  return <ControlReview key={owner} {...props} />;
}

function ControlReview({ controller, t, extension, proactive, disabled, refresh }: Props) {
  const permission = extensionHostUiPermission(extension)!;
  const [dialog, setDialog] = useState<Document>();
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState(false);
  const [done, setDone] = useState<ExtensionHostUiDecision | "checked">();
  const [pending, setPending] = useState<PendingExtensionSettingsOperation>();
  const request = useRef<{ api: ExtensionSettingsApi; abort: AbortController; active: boolean } | undefined>(undefined);
  useEffect(() => {
    const abort = new AbortController();
    try {
      const api = controller.extensionSettingsApi!();
      if (!api?.reviewHostUi || !api.pending || !api.checkOriginal) return;
      request.current = { api, abort, active: false };
      void api.pending(extension.id, abort.signal).then(result => {
        if (abort.signal.aborted) return;
        setPending(result);
        setBusy(false);
      }).catch(() => { if (!abort.signal.aborted) setFailure(true); });
    } catch { setFailure(true); }
    return () => { abort.abort(); request.current = undefined; };
  }, []);
  const run = async (choice: ExtensionHostUiDecision | "check") => {
    const owner = request.current;
    if (!owner || owner.active || busy || disabled || owner.abort.signal.aborted) return;
    owner.active = true; setBusy(true); setFailure(false); setDialog(undefined);
    const { api, abort: { signal } } = owner;
    try {
      if (choice === "check") {
        if (!pending || pending.kind !== "reviewExtensionHostUi") return;
        const receipt = await api.checkOriginal!(pending, signal);
        signal.throwIfAborted();
        if (receipt.state === "pending") return;
        setPending(undefined);
        if (receipt.state === "failed") { setFailure(true); return; }
        setDone("checked");
      } else {
        if (pending) return;
        await api.reviewHostUi!(extension, choice, signal);
        signal.throwIfAborted();
        setDone(choice);
      }
      await refresh?.();
    } catch {
      if (!signal.aborted) {
        try {
          const retained = await api.pending!(extension.id, signal);
          if (!signal.aborted) { setPending(retained); setFailure(!retained); }
        } catch { if (!signal.aborted) setFailure(true); }
      }
    } finally { if (!signal.aborted) { owner.active = false; setBusy(false); } }
  };
  if (done === "defer" || done === "checked" || pending && pending.kind !== "reviewExtensionHostUi") return null;
  if (done) return <span role="status">{t(done === "enable" ? "extensions.hostUi.enabled" : "extensions.hostUi.disabled")}</span>;
  const target = permission.granted ? t("extensions.hostUi.disable") : t("extensions.hostUi.enable");
  return <div className={proactive ? "extension-controls-review extension-controls-review--prompt" : "extension-controls-review"}>
    {pending ? <>
      <span role="status">{t("extensions.hostUi.pending")}</span>
      <Button type="button" disabled={busy || disabled} onClick={() => void run("check")}>{t("extensions.settingsOperationCheck")}</Button>
    </> : <>
      {proactive && <strong>{t("extensions.hostUi.prompt", { name: extension.name })}</strong>}
      <Button type="button" disabled={busy || disabled} onClick={event => setDialog(event.currentTarget.ownerDocument)}>{target}</Button>
      {proactive && <Button type="button" tone="ghost" disabled={busy || disabled} onClick={() => void run("defer")}>{t("extensions.hostUi.later")}</Button>}
    </>}
    {failure && <span role="alert">{t("extensions.hostUi.actionFailed")}</span>}
    {dialog && <Modal open size="small" dialogRole="alertdialog" ownerDocument={dialog} initialFocus={() => cancel.current}
      title={extension.name + " · " + target} onClose={() => setDialog(undefined)} closeLabel={t("common.close")}>
      <p>{permission.description}</p>
      <p>{t("extensions.hostUi.scope")}</p>
      <div className="modal-actions">
        <button type="button" className="button button--secondary" ref={cancel} onClick={() => setDialog(undefined)}>{t("common.cancel")}</button>
        <Button type="button" disabled={busy || disabled} tone={permission.granted ? "danger" : "primary"}
          onClick={() => void run(permission.granted ? "disable" : "enable")}>{t("common.confirm")}</Button>
      </div>
    </Modal>}
  </div>;
}
