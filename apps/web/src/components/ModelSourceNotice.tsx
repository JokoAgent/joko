import { isProviderSharingBackendId, type ProviderSharingApi, type ProviderSharingReceived } from "@joko/contracts";
import { AlertTriangle } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { AppController } from "../controller.js";
import type { BackendView, ModelView } from "../model.js";
import { modelSourceAccess, type ModelSourceSelection } from "../model-source-access.js";
import { ProviderLoginDialog } from "./ProviderLoginDialog.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";
import "./model-source-notice.css";

interface ShareOwner {
  readonly api: ProviderSharingApi;
  readonly backendId: string;
  readonly providerId: string;
}

function originalReceivedShare(owner: ShareOwner, rows: readonly ProviderSharingReceived[]): ProviderSharingReceived | undefined {
  const matches = rows.filter(row => row.joinId !== "" && row.backendId === owner.backendId && row.providerId === owner.providerId);
  return matches.length === 1 ? matches[0] : undefined;
}

export function ModelSourceNotice({ controller, backend, selection, model, pairedCodexReconnect, t }: {
  readonly controller: AppController;
  readonly backend: BackendView | undefined;
  readonly selection: ModelSourceSelection | undefined;
  readonly model: ModelView | undefined;
  readonly pairedCodexReconnect?: boolean;
  readonly t: Translator;
}): JSX.Element | null {
  const [loginOpen, setLoginOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState(false);
  const checkOwnerRef = useRef<AbortController | undefined>(undefined);
  const checkFlightRef = useRef<object | undefined>(undefined);
  const access = modelSourceAccess(backend, selection, model, controller.state.snapshot.providers);
  const { activeProfile, connectionState, connectionGeneration, snapshot } = controller.state;
  const routeBackendId = selection?.backendId, routeProviderId = selection?.providerId, routeModelId = selection?.modelId;
  // A withdrawn or still-loading directory can have no model row at all.
  // Keep the correct recovery destination without treating a name as a grant.
  const declaredShare = model?.source
    ? model.source.kind === "share" && model.backendId === routeBackendId && model.providerId === routeProviderId && model.modelId === routeModelId
    : !!routeBackendId && isProviderSharingBackendId(routeBackendId) && (!backend || backend.id === routeBackendId
      && backend.capabilities?.get("model.remote_execution")?.supported === true);
  const checkDirectory = !access.available && connectionState === "connected" && (declaredShare || model?.source === undefined);
  const api = controller.providerSharing;
  const shareOwner = useMemo<ShareOwner | undefined>(() => checkDirectory && api && routeBackendId && routeProviderId
    ? { api, backendId: routeBackendId, providerId: routeProviderId } : undefined,
  [checkDirectory, api, activeProfile?.id, activeProfile?.serverId, connectionGeneration, snapshot.generation, routeBackendId, routeProviderId, routeModelId]);
  const [shareRead, setShareRead] = useState<{ readonly owner: ShareOwner; readonly share?: ProviderSharingReceived }>();
  useEffect(() => {
    if (!shareOwner) return;
    const request = new AbortController();
    void shareOwner.api.list(request.signal).then(result => {
      if (!request.signal.aborted) setShareRead({ owner: shareOwner, share: originalReceivedShare(shareOwner, result.received) });
    }, () => {
      if (!request.signal.aborted) setShareRead({ owner: shareOwner });
    });
    return () => request.abort();
  }, [shareOwner]);
  const received = shareRead && shareRead.owner === shareOwner ? shareRead.share : undefined;
  const receivedShare = declaredShare || received !== undefined;
  const readingShare = shareOwner !== undefined && shareRead?.owner !== shareOwner;
  const shareReason = received?.state === "paused" ? "modelPicker.sharePaused"
    : received?.state === "removed" ? "modelPicker.shareRemoved"
    : received?.state === "unavailable" ? "modelPicker.shareUnavailable"
    : declaredShare && !received ? readingShare ? "common.working" : "modelPicker.shareDirectoryUnknown" : undefined;
  useEffect(() => {
    const owner = new AbortController(); checkOwnerRef.current = owner;
    checkFlightRef.current = undefined;
    setChecking(false); setCheckError(false); setLoginOpen(false);
    return () => {
      owner.abort();
      if (checkOwnerRef.current === owner) { checkOwnerRef.current = undefined; checkFlightRef.current = undefined; }
    };
  }, [controller.getArtifactUrl, activeProfile?.id, activeProfile?.serverId, snapshot.generation, connectionState, connectionGeneration,
    backend?.id, routeBackendId, routeProviderId, routeModelId, shareOwner]);
  const authentication = receivedShare ? undefined : access.authentication;
  useEffect(() => { if (access.available || receivedShare) setLoginOpen(false); }, [access.available, receivedShare]);
  if (access.available || backend === undefined && selection === undefined) return null;
  const authenticationState = receivedShare ? undefined : access.authenticationState;
  const pending = authenticationState === "pending" || authenticationState === "refreshing";
  const canSignIn = authentication?.supportsLogin === true && authentication.loginMethods.length > 0
    && authentication.routingEnabled !== false && model?.routingEnabled !== false;
  const canCheck = backend !== undefined || receivedShare;
  const disabled = connectionState !== "connected" || pending || checking || readingShare;
  const refresh = async (): Promise<void> => {
    const owner = checkOwnerRef.current;
    if (owner === undefined || checkFlightRef.current !== undefined || disabled || !canCheck) return;
    const flight = {}; checkFlightRef.current = flight;
    setChecking(true); setCheckError(false);
    try {
      if (receivedShare && shareOwner) {
        const result = await shareOwner.api.refresh(owner.signal);
        if (owner.signal.aborted) return;
        setShareRead({ owner: shareOwner, share: originalReceivedShare(shareOwner, result.received) });
      }
      if (selection === undefined || receivedShare) await controller.refresh();
      else if (backend) await controller.refreshProviderModels(backend.id, selection.providerId, false);
    }
    catch { if (checkOwnerRef.current === owner) setCheckError(true); }
    finally { if (checkOwnerRef.current === owner && checkFlightRef.current === flight) { checkFlightRef.current = undefined; setChecking(false); } }
  };
  return <>
    <div className="composer__source-notice" role="status">
      <AlertTriangle aria-hidden="true" />
      <span><strong>{selection === undefined ? `${backend?.name ?? ""} · ${t("settings.backendNativeDefault")}`
        : `${model?.name ?? selection.modelId} · ${received?.providerName || model?.providerName || selection.providerId}`}</strong>
        {shareReason ? <span>{t(shareReason)}</span> : access.reason !== undefined && access.reason !== "authentication"
          && <span>{t(`modelPicker.${access.reason}`)}</span>}
        {authenticationState !== undefined && <span>{t(`providerAuth.${authenticationState}`)}</span>}
        <span>{t(pairedCodexReconnect ? "modelPicker.pairedCodexReconnect" : "modelPicker.sourceRecoveryDraft")}</span>
        {checkError && <span role="alert">{t("modelPicker.sourceCheckFailed")}</span>}
      </span>
      <div className="composer__source-actions">
        {canCheck && <Button disabled={disabled} onClick={() => { void refresh(); }}>{t(checking ? "common.working" : "modelPicker.checkSource")}</Button>}
        <Button disabled={disabled}
          onClick={(event) => {
            if (canSignIn) setLoginOpen(true);
            else {
              const ownerWindow = event.currentTarget.ownerDocument.defaultView;
              if (ownerWindow !== null) ownerWindow.location.hash = receivedShare ? "#/settings/sharing"
                : access.reason === "nativeUnavailable" ? "#/settings/about/backends" : "#/settings/providers";
            }
          }}>{t(canSignIn ? "providerLogin.signIn" : "modelPicker.connectSource")}</Button>
      </div>
    </div>
    {loginOpen && !receivedShare && authentication !== undefined && <ProviderLoginDialog controller={controller}
      backendId={authentication.backendId} provider={authentication} loginMethods={authentication.loginMethods}
      t={t} onClose={() => setLoginOpen(false)} />}
  </>;
}
