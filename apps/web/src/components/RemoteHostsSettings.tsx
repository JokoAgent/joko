import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { Download, Fingerprint, Link2, Package, Pencil, Plug, PlugZap, RefreshCw, Server, Trash2 } from "lucide-react";
import { projectHomeDirectorySuffix } from "@joko/contracts";
import { projectDirectoryLabel } from "@joko/contracts";

import type { AppController } from "../controller.js";
import type {
  AppSnapshot,
  RemoteBackendRuntimeInstallEventView,
  RemoteBackendRuntimeView,
  RemoteHostCapabilitiesView,
  RemoteHostDirectoryListingView,
  RemoteHostDraft,
  RemoteHostKeyIdentityView,
  RemoteHostView
} from "../model.js";
import { randomUuid } from "../web-crypto.js";
import type { RunAction, Translator } from "./types.js";
import { Button, ErrorBanner, IconButton, Modal, ModalBackButton, Pill, SelectControl, SwitchControl } from "./ui.js";
import { PairedDeviceSsh } from "./PairedDeviceSsh.js";
import { RemoteHostKeySetup } from "./RemoteHostKeySetup.js";
import { ReceivingSshEnrollment, SourceSshEnrollments } from "./SetupSshEnrollment.js";
import type { ReviewedSetupSshHost } from "../setup-migration.js";
import type { KeyApi } from "./SshKeySettings.js";

const NO_CAPABILITIES: RemoteHostCapabilitiesView = {
  catalog: false,
  management: false,
  connectionControl: false,
  connectionTest: false,
  trustReset: false,
  commandExecution: false,
  processStreaming: false,
  fileTransfer: false,
  tcpForwarding: false,
  backendRuntimeSetup: false
};

type RemoteHostApi = KeyApi & Pick<AppController, "getRemoteHostCapabilities" | "watchRemoteHosts" | "listRemoteHostDirectories" | "refreshRemoteHostCatalog" | "createRemoteHost" | "updateRemoteHost" | "deleteRemoteHost" | "setRemoteHostAutoConnect" | "connectRemoteHost" | "disconnectRemoteHost" | "testRemoteHostConnection" | "clearRemoteHostTrust" | "probeRemoteBackendRuntime" | "installRemoteBackendRuntime" | "uninstallRemoteBackendRuntime" | "saveCredential" | "updateTarget">;
interface CatalogScope {
  readonly id: string;
  readonly abort: AbortController;
  readonly pending: Set<string>;
  ownerDocument?: Document;
}
interface CatalogState {
  readonly scope: CatalogScope;
  readonly hosts: readonly RemoteHostView[];
  readonly capabilities: RemoteHostCapabilitiesView;
  readonly capabilitiesReady: boolean;
  readonly streamReady: boolean;
  readonly loading: boolean;
  readonly error?: string;
}
interface HostEditorInstance {
  readonly id: number;
  readonly scope: CatalogScope;
  readonly api: RemoteHostApi;
  readonly targetId: string;
  readonly host?: RemoteHostView;
  readonly initial?: RemoteHostDraft;
  readonly setup?: ReviewedSetupSshHost;
  readonly returnFocus: HTMLElement;
}
type PerformAction = (key: string, action: () => Promise<unknown>, after?: () => void) => void;

export function RemoteHostsSettings({ controller, snapshot, activeTargetId, showHeading = true, t }: {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly activeTargetId?: string;
  readonly runAction: RunAction;
  readonly showHeading?: boolean;
  readonly t: Translator;
}): JSX.Element {
  const targets = useMemo(() => snapshot.targets.filter((target) => !target.archived), [snapshot.targets]);
  const [selectedTargetId, setTargetId] = useState(() => preferredTargetId(targets, activeTargetId));
  const targetId = targets.some(target => target.id === selectedTargetId) ? selectedTargetId : preferredTargetId(targets, activeTargetId);
  const rootRef = useRef<HTMLDivElement>(null);
  const activeScopeRef = useRef<CatalogScope | undefined>(undefined);
  const [occurrence, setOccurrence] = useState(0);
  const [editing, setEditing] = useState<HostEditorInstance>();
  const [trustReview, setTrustReview] = useState<{
    readonly scope: CatalogScope;
    readonly host: RemoteHostView;
    readonly replacement: RemoteHostKeyIdentityView;
    readonly returnFocus: HTMLElement;
  }>();
  const editorSequence = useRef(0);
  const bindingDrafts = useRef(new WeakMap<RemoteHostApi, Map<string, BindingDraft>>());
  const api = useMemo<RemoteHostApi>(() => ({
    listSshKeys: controller.listSshKeys,
    generateSshKey: controller.generateSshKey,
    addSshKeyToAgent: controller.addSshKeyToAgent,
    readSshPublicKey: controller.readSshPublicKey,
    getSshKeyInstallCommand: controller.getSshKeyInstallCommand,
    getRemoteHostCapabilities: controller.getRemoteHostCapabilities,
    watchRemoteHosts: controller.watchRemoteHosts,
    listRemoteHostDirectories: controller.listRemoteHostDirectories,
    refreshRemoteHostCatalog: controller.refreshRemoteHostCatalog,
    createRemoteHost: controller.createRemoteHost,
    updateRemoteHost: controller.updateRemoteHost,
    deleteRemoteHost: controller.deleteRemoteHost,
    setRemoteHostAutoConnect: controller.setRemoteHostAutoConnect,
    connectRemoteHost: controller.connectRemoteHost,
    disconnectRemoteHost: controller.disconnectRemoteHost,
    testRemoteHostConnection: controller.testRemoteHostConnection,
    clearRemoteHostTrust: controller.clearRemoteHostTrust,
    probeRemoteBackendRuntime: controller.probeRemoteBackendRuntime,
    installRemoteBackendRuntime: controller.installRemoteBackendRuntime,
    uninstallRemoteBackendRuntime: controller.uninstallRemoteBackendRuntime,
    saveCredential: controller.saveCredential,
    updateTarget: controller.updateTarget
  }), [controller.listSshKeys, controller.generateSshKey, controller.addSshKeyToAgent, controller.readSshPublicKey, controller.getSshKeyInstallCommand, controller.getRemoteHostCapabilities, controller.watchRemoteHosts, controller.listRemoteHostDirectories, controller.refreshRemoteHostCatalog, controller.createRemoteHost, controller.updateRemoteHost, controller.deleteRemoteHost, controller.setRemoteHostAutoConnect, controller.connectRemoteHost, controller.disconnectRemoteHost, controller.testRemoteHostConnection, controller.clearRemoteHostTrust, controller.probeRemoteBackendRuntime, controller.installRemoteBackendRuntime, controller.uninstallRemoteBackendRuntime, controller.saveCredential, controller.updateTarget]);
  const scope = useMemo<CatalogScope>(() => ({ id: randomUuid(), abort: new AbortController(), pending: new Set() }), [api, targetId, occurrence, controller.state.connectionState, controller.state.route, controller.state.navigationRevision]);
  const emptyCatalog = (): CatalogState => ({ scope, hosts: [], capabilities: NO_CAPABILITIES, capabilitiesReady: false, streamReady: false, loading: targetId !== "" && controller.state.connectionState === "connected" });
  const [catalog, setCatalog] = useState<CatalogState>(emptyCatalog);
  const view = catalog.scope === scope ? catalog : emptyCatalog();
  const { hosts, capabilities, loading, error } = view;
  const ready = view.capabilitiesReady && view.streamReady && !scope.abort.signal.aborted;
  const target = targets.find((candidate) => candidate.id === targetId);
  const selection = controller.setupSshHost, setupHost = selection?.host;
  const isCurrent = (owner: CatalogScope = scope): boolean => activeScopeRef.current === owner && !owner.abort.signal.aborted && rootRef.current?.isConnected === true && rootRef.current.ownerDocument === owner.ownerDocument;
  const tRef = useRef(t); tRef.current = t;
  if (!bindingDrafts.current.has(api)) bindingDrafts.current.set(api, new Map());
  const drafts = bindingDrafts.current.get(api)!;

  useLayoutEffect(() => {
    if (scope.abort.signal.aborted) { setOccurrence(value => value + 1); return; }
    activeScopeRef.current = scope;
    scope.ownerDocument = rootRef.current?.ownerDocument;
    const win = scope.ownerDocument?.defaultView;
    const retire = (): void => {
      scope.abort.abort();
      setCatalog(current => current.scope === scope ? { ...current, streamReady: false, loading: false } : current);
    };
    const resume = (): void => { if (activeScopeRef.current === scope) setOccurrence(value => value + 1); };
    win?.addEventListener("pagehide", retire);
    win?.addEventListener("pageshow", resume);
    return () => {
      scope.abort.abort();
      if (activeScopeRef.current === scope) activeScopeRef.current = undefined;
      win?.removeEventListener("pagehide", retire);
      win?.removeEventListener("pageshow", resume);
    };
  }, [scope]);
  useLayoutEffect(() => {
    if (!scope.abort.signal.aborted && scope.ownerDocument !== undefined && rootRef.current?.ownerDocument !== scope.ownerDocument) {
      scope.abort.abort(); setOccurrence(value => value + 1);
    }
  });
  useEffect(() => {
    setCatalog(emptyCatalog());
    if (targetId === "" || controller.state.connectionState !== "connected" || !isCurrent()) return;
    const update = (patch: Partial<CatalogState>): void => {
      if (isCurrent()) setCatalog(current => current.scope === scope ? { ...current, ...patch } : current);
    };
    const endStream = (): void => {
      if (!isCurrent()) return;
      update({ streamReady: false, loading: false, error: tRef.current("settings.remoteHosts.watchFailed") });
      scope.abort.abort();
    };
    void api.getRemoteHostCapabilities(targetId, scope.abort.signal).then(next => {
      update({ capabilities: next, capabilitiesReady: true });
    }).catch(() => {
      update({ loading: false, error: tRef.current("settings.remoteHosts.loadFailed") });
    });
    void (async () => {
      try {
        for await (const nextHosts of api.watchRemoteHosts(targetId, scope.abort.signal)) {
          if (!isCurrent()) return;
          update({ hosts: nextHosts, streamReady: true, loading: false });
        }
        endStream();
      } catch {
        endStream();
      }
    })();
  }, [scope]);

  const perform: PerformAction = (key, action, after) => {
    if (!isCurrent() || !ready || scope.pending.has(key)) return;
    scope.pending.add(key);
    setCatalog(current => ({ ...current, error: undefined }));
    void (async () => {
      try { await action(); if (isCurrent()) after?.(); }
      catch { if (isCurrent()) setCatalog(current => ({ ...current, error: tRef.current("settings.remoteHosts.actionFailed") })); }
      finally {
        scope.pending.delete(key);
        if (isCurrent()) setCatalog(current => ({ ...current }));
      }
    })();
  };
  const openEditor = (returnFocus: HTMLElement, host?: RemoteHostView, initial?: RemoteHostDraft): void => {
    if (isCurrent() && ready && capabilities.management) setEditing({ id: ++editorSequence.current, scope, api, targetId, host, initial,
      setup: initial ? selection : undefined, returnFocus });
  };
  const editIsCurrent = (): boolean => editing !== undefined && isCurrent(editing.scope);
  const review = ready && trustReview?.scope === scope && hosts.some(host => host.id === trustReview.host.id
    && host.revision <= trustReview.host.revision) ? trustReview : undefined;

  return <div ref={rootRef} style={{ display: "contents" }}>
    {targets.length === 0 ? <>{showHeading && <SettingsHeading t={t} />}<section className="settings-card"><p className="muted">{t("settings.remoteHosts.noTargets")}</p></section></> : <>
    {showHeading && <SettingsHeading t={t} actions={<>
      <Button
        disabled={!ready || !capabilities.catalog || scope.pending.has("import")}
        title={!loading && !capabilities.catalog ? t("settings.remoteHosts.catalogUnavailable") : undefined}
        onClick={() => perform("import", () => api.refreshRemoteHostCatalog(targetId))}
      ><RefreshCw aria-hidden="true" />{t("settings.remoteHosts.refresh")}</Button>
      <Button tone="primary" disabled={!ready || !capabilities.management} title={!capabilities.management ? t("settings.remoteHosts.managementUnavailable") : undefined} onClick={(event) => openEditor(event.currentTarget)}>
        {t("settings.remoteHosts.add")}
      </Button>
    </>} />}
    {error !== undefined && <ErrorBanner message={error} onClose={() => setCatalog(current => ({ ...current, error: undefined }))} />}
    {!loading && !ready && <Button onClick={() => setOccurrence(value => value + 1)}>{t("settings.remoteHosts.reconnect")}</Button>}
    <section className="settings-card remote-host-target-card">
      <label className="field">
        <span>{t("settings.remoteHosts.target")}</span>
        <SelectControl value={targetId} onChange={(event) => { scope.abort.abort(); setTargetId(event.target.value); }}>
          {targets.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
        </SelectControl>
      </label>
      {target && ready && capabilities.management && capabilities.connectionControl && controller.pairedSsh &&
        <PairedDeviceSsh key={`paired:${scope.id}`} hosts={hosts} api={controller.pairedSsh} controller={controller} target={target} signal={scope.abort.signal} t={t} />}
      {setupHost && target && <div>
        <p>{t("settings.setupSsh.receiving", { host: setupHost.hostId, project: target.name })}</p>
        {hosts.some(host => host.id === setupHost.hostId) ? <p>{t("settings.setupSsh.existing")}</p> : <Button
          disabled={!ready || !capabilities.management}
          onClick={event => openEditor(event.currentTarget, undefined, { id: setupHost.hostId, hostname: setupHost.hostname, port: setupHost.port,
            user: setupHost.user, authentication: "nodeKey", reviewedTrust: { algorithm: setupHost.hostKeyAlgorithm,
              sha256Fingerprint: setupHost.hostKeyFingerprint, expectedTargetRevision: target.revision, requestId: randomUuid() }
          })}>{t("settings.setupSsh.continue")}</Button>}
        <Button tone="ghost" onClick={() => { if (selection) controller.finishSetupSshHost?.(selection); }}>{t("common.cancel")}</Button>
      </div>}
      {target !== undefined && target.remoteWorkspace?.kind !== "device_peer" && <RemoteWorkspaceBinding
        key={`workspace:${scope.id}`}
        api={api}
        target={target}
        sourceTargetName={targets.find((candidate) => target.remoteWorkspace?.kind === "ssh"
          && candidate.id === target.remoteWorkspace.hostTargetId)?.name}
        hosts={hosts}
        capabilities={capabilities}
        ready={ready}
        scope={scope}
        isCurrent={isCurrent}
        busy={scope.pending.has("workspace")}
        perform={perform}
        drafts={drafts}
        t={t}
      />}
    </section>
    {!loading && (!capabilities.catalog || !capabilities.management) && <p className="muted settings-unavailable-hint" role="status">{
      t(!capabilities.management ? "settings.remoteHosts.managementUnavailable" : "settings.remoteHosts.catalogUnavailable")
    }</p>}
    <section className="settings-card settings-list remote-host-list" aria-busy={loading}>
      {hosts.map((host) => <article key={host.id} className="remote-host-row" aria-busy={scope.pending.has(host.id)}>
        <div className="remote-host-row__identity">
          <Server aria-hidden="true" />
          <span>
            <strong>{host.displayName ?? host.id}</strong>
            <small>{host.displayName && host.displayName !== host.id ? `${host.id} · ` : ""}{host.user}@{host.hostname}:{host.port} · {t(`settings.remoteHosts.${host.authentication}`)}{host.agentProxy ? ` · ${host.agentProxy.mode === "tunnel" ? t("settings.remoteHosts.agentProxyTunnelBadge", { port: host.agentProxy.remotePort }) : t("settings.remoteHosts.agentProxyEnvBadge")}` : ""}</small>
            {host.trust !== undefined && <small className="remote-host-fingerprint"><Fingerprint aria-hidden="true" />{host.trust.algorithm} · {host.trust.sha256Fingerprint}</small>}
            {host.status.failure !== undefined && <small className="remote-host-failure">{host.status.failure.code === "nodeKeyChanged" || host.status.failure.code === "nodeKeyUnavailable" ? t(`settings.remoteHosts.failure.${host.status.failure.code}`) : t("settings.remoteHosts.failure", { code: host.status.failure.code })}</small>}
          </span>
        </div>
        <div className="remote-host-row__actions">
          <span><strong>{t("settings.remoteHosts.autoConnect")}</strong><small>{t("settings.remoteHosts.autoConnectBody")}</small></span>
          <SwitchControl
            checked={host.autoConnect}
            disabled={!ready || !capabilities.management || scope.pending.has(host.id)}
            aria-label={t("settings.remoteHosts.autoConnect")}
            onChange={(event) => perform(
              host.id,
              () => api.setRemoteHostAutoConnect(
                targetId,
                host.id,
                host.revision,
                host.autoConnectRevision,
                event.target.checked
              )
            )}
          />
          <Pill tone={host.status.state === "ready" ? "success" : host.status.state === "failed" ? "danger" : host.status.state === "connecting" || host.status.state === "authenticating" ? "warning" : "neutral"}>
            {t(`settings.remoteHosts.status.${host.status.state}`)}
          </Pill>
          {capabilities.connectionTest && <Button
            disabled={!ready || scope.pending.has(host.id) || host.status.state === "connecting" || host.status.state === "authenticating"}
            onClick={(event) => {
              const returnFocus = event.currentTarget;
              perform(host.id, async () => {
                const result = await api.testRemoteHostConnection(targetId, host.id, host.revision);
                if (isCurrent() && capabilities.trustReset && result.trust && result.observedHostKey) {
                  setTrustReview({ scope, host: result, replacement: result.observedHostKey, returnFocus });
                }
              });
            }}
          ><PlugZap aria-hidden="true" />{t("settings.remoteHosts.test")}</Button>}
          {capabilities.connectionControl && <Button
            disabled={!ready || scope.pending.has(host.id) || host.status.state === "connecting" || host.status.state === "authenticating"}
            onClick={() => perform(
              host.id,
              () => host.status.state === "ready"
                ? api.disconnectRemoteHost(targetId, host.id, host.revision)
                : api.connectRemoteHost(targetId, host.id, host.revision)
            )}
          ><Plug aria-hidden="true" />{t(host.status.state === "ready" ? "settings.remoteHosts.disconnect" : "settings.remoteHosts.connect")}</Button>}
          {capabilities.management && <IconButton label={t("common.edit")} disabled={!ready || scope.pending.has(host.id)} onClick={(event) => openEditor(event.currentTarget, host)}><Pencil aria-hidden="true" /></IconButton>}
          {capabilities.management && <IconButton
            label={t("common.delete")}
            disabled={!ready || scope.pending.has(host.id) || targets.some((candidate) =>
              candidate.remoteWorkspace?.kind === "ssh"
              && candidate.remoteWorkspace.hostTargetId === targetId && candidate.remoteWorkspace.hostId === host.id)}
            onClick={() => perform(host.id, () => api.deleteRemoteHost(targetId, host.id, host.revision))}
          ><Trash2 aria-hidden="true" /></IconButton>}
        </div>
        {target !== undefined && capabilities.backendRuntimeSetup && <RemoteBackendRuntimeSetup
          key={`${scope.id}:${target.revision}:${host.id}:${host.revision}`}
          api={api}
          scope={scope}
          target={target}
          host={host}
          ready={ready}
          t={t}
        />}
      </article>)}
      {!loading && hosts.length === 0 && <p className="muted">{t("settings.remoteHosts.empty")}</p>}
    </section>
    {controller.state.activeProfile?.managedLocal && controller.listSetupSshEnrollments && controller.resolveSetupSshEnrollment && target && ready
      && <SourceSshEnrollments key={scope.id} targetId={targetId} signal={scope.abort.signal} t={t}
        api={{ listSetupSshEnrollments: controller.listSetupSshEnrollments, resolveSetupSshEnrollment: controller.resolveSetupSshEnrollment }} />}
    </>}
    {editing !== undefined && <RemoteHostEditor
      key={editing.id}
      instance={editing}
      isCurrent={editIsCurrent}
      available={ready && capabilities.management && editIsCurrent()}
      credentials={snapshot.settings.credentials.filter((credential) => credential.kind === "sshPrivateKey")}
      onSaved={() => { if (editing.setup) controller.finishSetupSshHost?.(editing.setup); }}
      onClose={() => setEditing(undefined)}
      t={t}
    />}
    {review !== undefined && <Modal open title={t("settings.remoteHosts.trustReviewTitle")} dialogRole="alertdialog"
      description={t("settings.remoteHosts.trustReviewBody", { host: review.host.hostname, port: review.host.port })}
      restoreFocusFallback={() => review.returnFocus} onClose={() => setTrustReview(undefined)}>
      <dl>
        <dt>{t("settings.remoteHosts.trustReviewOriginal")}</dt>
        <dd>{review.host.trust?.algorithm} · {review.host.trust?.sha256Fingerprint}</dd>
        <dt>{t("settings.remoteHosts.trustReviewObserved")}</dt>
        <dd>{review.replacement.algorithm} · {review.replacement.sha256Fingerprint}</dd>
      </dl>
      <div className="modal__actions">
        <Button onClick={() => setTrustReview(undefined)}>{t("common.cancel")}</Button>
        <Button tone="danger" onClick={() => {
          setTrustReview(undefined);
          perform(review.host.id, () => api.clearRemoteHostTrust(review.host.targetId, review.host.id, review.host.revision, review.replacement));
        }}>{t("settings.remoteHosts.trustReviewConfirm")}</Button>
      </div>
    </Modal>}
  </div>;
}

function SettingsHeading({ t, actions }: { readonly t: Translator; readonly actions?: JSX.Element }): JSX.Element {
  return <header className={actions === undefined ? "settings-section-heading" : "settings-section-heading settings-section-heading--with-actions"}><div className="settings-section-heading__copy"><h3>{t("settings.remoteHosts.title")}</h3><p>{t("settings.remoteHosts.body")}</p></div>{actions !== undefined && <div className="settings-section-heading__actions">{actions}</div>}</header>;
}

interface BindingDraft {
  readonly baseRevision: bigint;
  readonly hostId: string;
  readonly workspaceRoot: string;
  readonly rootTyped?: boolean;
  readonly dirty: boolean;
  readonly submitted?: { readonly kind: "serviceNode" } | { readonly kind: "remote"; readonly hostId: string; readonly workspaceRoot: string };
}

function RemoteBackendRuntimeSetup({ api, scope, target, host, ready, t }: {
  readonly api: RemoteHostApi;
  readonly scope: CatalogScope;
  readonly target: AppSnapshot["targets"][number];
  readonly host: RemoteHostView;
  readonly ready: boolean;
  readonly t: Translator;
}): JSX.Element {
  const eligible = ready && host.status.state === "ready" && host.trust !== undefined && target.trusted;
  const mounted = useRef(true);
  const actionToken = useRef(0);
  const [runtime, setRuntime] = useState<RemoteBackendRuntimeView>();
  const [phase, setPhase] = useState<RemoteBackendRuntimeInstallEventView["phase"]>();
  const [probing, setProbing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [clientOutcomeUnknown, setClientOutcomeUnknown] = useState(false);
  const [probeRequest, setProbeRequest] = useState(0);
  const [uninstallFocus, setUninstallFocus] = useState<HTMLElement>();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      actionToken.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!eligible || busy) return;
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    scope.abort.signal.addEventListener("abort", abort, { once: true });
    let timer: number | undefined;
    setProbing(true);
    setRuntime((current) => current?.targetRevision === target.revision && current.hostRevision === host.revision
      ? current
      : undefined);
    void api.probeRemoteBackendRuntime(target.id, host.id, target.revision, host.revision, controller.signal).then((next) => {
      if (!mounted.current || controller.signal.aborted) return;
      setRuntime(next);
      setClientOutcomeUnknown(false);
      setError(undefined);
      setPhase(undefined);
      if (next.state === "installing" || next.state === "probing") {
        timer = window.setTimeout(() => setProbeRequest((value) => value + 1), 1_500);
      }
    }).catch(() => {
      if (mounted.current && !controller.signal.aborted) {
        setError((current) => current ?? t("settings.remoteHosts.runtime.probeFailed"));
      }
    }).finally(() => {
      if (mounted.current && !controller.signal.aborted) setProbing(false);
    });
    return () => {
      controller.abort();
      scope.abort.signal.removeEventListener("abort", abort);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, scope, target.id, target.revision, host.id, host.revision, eligible, busy, probeRequest, t]);

  const install = (reinstall: boolean): void => {
    if (!eligible || busy) return;
    const token = ++actionToken.current;
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    scope.abort.signal.addEventListener("abort", abort, { once: true });
    setBusy(true);
    setError(undefined);
    setClientOutcomeUnknown(false);
    setPhase("probing");
    void (async () => {
      try {
        for await (const event of api.installRemoteBackendRuntime(target.id, host.id, target.revision, host.revision, reinstall, controller.signal)) {
          if (!mounted.current || controller.signal.aborted || actionToken.current !== token) return;
          setRuntime(event.runtime);
          setClientOutcomeUnknown(false);
          setPhase(event.phase);
        }
      } catch {
        if (mounted.current && !controller.signal.aborted && actionToken.current === token) {
          setRuntime(undefined);
          setPhase(undefined);
          setClientOutcomeUnknown(true);
          setError(t("settings.remoteHosts.runtime.installFailed"));
        }
      } finally {
        scope.abort.signal.removeEventListener("abort", abort);
        if (mounted.current && !controller.signal.aborted && actionToken.current === token) {
          setBusy(false);
          setProbeRequest((value) => value + 1);
        }
      }
    })();
  };

  const uninstall = (): void => {
    if (!eligible || busy || runtime?.canUninstall !== true) return;
    const token = ++actionToken.current;
    setUninstallFocus(undefined);
    setBusy(true);
    setError(undefined);
    setClientOutcomeUnknown(false);
    void api.uninstallRemoteBackendRuntime(target.id, host.id, target.revision, host.revision).then((next) => {
      if (!mounted.current || scope.abort.signal.aborted || actionToken.current !== token) return;
      setRuntime(next);
      setClientOutcomeUnknown(false);
      setPhase(undefined);
    }).catch(() => {
      if (mounted.current && !scope.abort.signal.aborted && actionToken.current === token) {
        setRuntime(undefined);
        setPhase(undefined);
        setClientOutcomeUnknown(true);
        setError(t("settings.remoteHosts.runtime.uninstallFailed"));
      }
    }).finally(() => {
      if (mounted.current && !scope.abort.signal.aborted && actionToken.current === token) setBusy(false);
    });
  };

  const state = clientOutcomeUnknown ? "outcomeUnknown" : probing && runtime === undefined ? "probing" : runtime?.state;
  const statusTone = state === "ready" ? "success" : state === "failed" || state === "outcomeUnknown" ? "danger" : state === "probing" || state === "installing" ? "warning" : "neutral";
  return <div className="remote-runtime-setup" aria-busy={probing || busy}>
    <div className="remote-runtime-setup__identity">
      <Package aria-hidden="true" />
      <span>
        <strong>{runtime?.displayName ?? t("settings.remoteHosts.runtime.title")}</strong>
        <small>{runtime === undefined ? t("settings.remoteHosts.runtime.checking") : t("settings.remoteHosts.runtime.version", { version: runtime.expectedVersion })}</small>
        {runtime?.installedVersion !== undefined && <small>{t("settings.remoteHosts.runtime.installedVersion", { version: runtime.installedVersion })}</small>}
        {!eligible && <small>{t("settings.remoteHosts.runtime.hostNotReady")}</small>}
        {runtime?.failure !== undefined && <small className="remote-host-failure">{t("settings.remoteHosts.runtime.failure", {
          reason: t(`settings.remoteHosts.runtime.failure.${runtime.failure.code}`)
        })}</small>}
        {error !== undefined && <small className="remote-host-failure" role="status">{error}</small>}
        {phase !== undefined && phase !== "complete" && phase !== "failed" && phase !== "outcomeUnknown" && <small role="status">{t(`settings.remoteHosts.runtime.phase.${phase}`)}</small>}
      </span>
    </div>
    <div className="remote-runtime-setup__actions">
      {state !== undefined && <Pill tone={statusTone}>{t(`settings.remoteHosts.runtime.state.${state}`)}</Pill>}
      <Button disabled={!eligible || busy || probing} onClick={() => setProbeRequest((value) => value + 1)}><RefreshCw aria-hidden="true" />{t("settings.remoteHosts.runtime.refresh")}</Button>
      {runtime?.canInstall === true && <Button tone="primary" disabled={!eligible || busy} onClick={() => install(false)}><Download aria-hidden="true" />{t("settings.remoteHosts.runtime.install")}</Button>}
      {runtime?.canReinstall === true && <Button disabled={!eligible || busy} onClick={() => install(true)}><RefreshCw aria-hidden="true" />{t("settings.remoteHosts.runtime.reinstall")}</Button>}
      {runtime?.canUninstall === true && <Button tone="danger" disabled={!eligible || busy} onClick={(event) => setUninstallFocus(event.currentTarget)}><Trash2 aria-hidden="true" />{t("settings.remoteHosts.runtime.uninstall")}</Button>}
    </div>
    {uninstallFocus !== undefined && <Modal
      danger
      open
      ownerDocument={uninstallFocus.ownerDocument}
      title={t("settings.remoteHosts.runtime.uninstallTitle", { name: runtime?.displayName ?? t("settings.remoteHosts.runtime.title") })}
      description={t("settings.remoteHosts.runtime.uninstallBody")}
      size="small"
      onClose={() => setUninstallFocus(undefined)}
    ><div className="modal__actions"><Button onClick={() => setUninstallFocus(undefined)}>{t("common.cancel")}</Button><Button tone="danger" onClick={uninstall}>{t("settings.remoteHosts.runtime.uninstall")}</Button></div></Modal>}
  </div>;
}

interface RemoteDirectoryBrowserState {
  readonly owner: string;
  readonly requestedPath: string;
  readonly status: "loading" | "ready" | "error";
  readonly listing?: RemoteHostDirectoryListingView;
  readonly error?: string;
}

function RemoteWorkspaceBinding({ api, target, sourceTargetName, hosts, capabilities, ready, scope, isCurrent, busy, perform, drafts, t }: {
  readonly api: RemoteHostApi;
  readonly target: AppSnapshot["targets"][number];
  readonly sourceTargetName?: string;
  readonly hosts: readonly RemoteHostView[];
  readonly capabilities: RemoteHostCapabilitiesView;
  readonly ready: boolean;
  readonly scope: CatalogScope;
  readonly isCurrent: (owner?: CatalogScope) => boolean;
  readonly busy: boolean;
  readonly perform: PerformAction;
  readonly drafts: Map<string, BindingDraft>;
  readonly t: Translator;
}): JSX.Element {
  const bindable = useMemo(() => hosts.filter((host) => host.status.state === "ready" && host.trust !== undefined), [hosts]);
  const sshBinding = target.remoteWorkspace?.kind === "ssh" ? target.remoteWorkspace : undefined;
  const externalBinding = sshBinding !== undefined && sshBinding.hostTargetId !== target.id;
  const baseline = (): BindingDraft => ({ baseRevision: target.revision,
    hostId: externalBinding ? "" : sshBinding?.hostId ?? bindable[0]?.id ?? "",
    workspaceRoot: sshBinding?.workspaceRoot ?? "", dirty: false });
  const [draft, setDraft] = useState<BindingDraft>(() => drafts.get(target.id) ?? baseline());
  const updateDraft = (next: BindingDraft): void => { drafts.set(target.id, next); setDraft(next); };
  const { hostId, workspaceRoot } = draft;
  const bindingRoot = draft.rootTyped ? workspaceRoot.trim() : workspaceRoot;
  const selectedHost = bindable.find(host => host.id === hostId);
  const browserOwner = `${scope.id}:${target.id}:${target.revision}:${hostId}:${selectedHost?.revision ?? ""}`;
  const browserOwnerRef = useRef(browserOwner); browserOwnerRef.current = browserOwner;
  const browserRef = useRef<HTMLDivElement>(null);
  const browserAbortRef = useRef<AbortController | undefined>(undefined);
  const browserGenerationRef = useRef(0);
  const [browser, setBrowser] = useState<RemoteDirectoryBrowserState>();
  useEffect(() => {
    browserGenerationRef.current += 1;
    browserAbortRef.current?.abort();
    setBrowser(undefined);
    return () => { browserGenerationRef.current += 1; browserAbortRef.current?.abort(); };
  }, [browserOwner]);
  useEffect(() => {
    const applied = draft.submitted !== undefined && target.revision !== draft.baseRevision && (draft.submitted.kind === "serviceNode"
      ? target.remoteWorkspace === undefined
      : sshBinding?.hostTargetId === target.id && sshBinding.hostId === draft.submitted.hostId
        && sshBinding.workspaceRoot === draft.submitted.workspaceRoot);
    if ((!draft.dirty && target.revision !== draft.baseRevision) || applied) updateDraft(baseline());
    else if (!draft.dirty && !externalBinding && draft.hostId === "" && bindable[0] !== undefined) updateDraft({ ...draft, hostId: bindable[0].id });
  }, [target.revision, sshBinding?.hostTargetId, sshBinding?.hostId, sshBinding?.workspaceRoot, bindable, draft]);
  const transportsReady = capabilities.processStreaming && capabilities.fileTransfer;
  const conflict = draft.dirty && target.revision !== draft.baseRevision;
  const selectedReady = bindable.some(host => host.id === hostId);
  const closeBrowser = (): void => {
    browserGenerationRef.current += 1;
    browserAbortRef.current?.abort();
    setBrowser(undefined);
  };
  const browsePath = (path: string): void => {
    if (!isCurrent(scope) || !ready || busy || conflict || !transportsReady || selectedHost === undefined) return;
    const ownerDocument = browserRef.current?.ownerDocument;
    if (ownerDocument === undefined || !browserRef.current?.isConnected) return;
    browserAbortRef.current?.abort();
    const abort = new AbortController();
    browserAbortRef.current = abort;
    const generation = ++browserGenerationRef.current;
    const owner = browserOwner;
    const expectedHostRevision = selectedHost.revision;
    setBrowser({ owner, requestedPath: path, status: "loading" });
    const ownsResult = (): boolean => browserGenerationRef.current === generation && !abort.signal.aborted
      && isCurrent(scope) && browserOwnerRef.current === owner && browserRef.current?.isConnected === true
      && browserRef.current.ownerDocument === ownerDocument && ownerDocument.defaultView !== null
      && !ownerDocument.defaultView.closed;
    void api.listRemoteHostDirectories(target.id, selectedHost.id, target.revision, expectedHostRevision, path, abort.signal).then(listing => {
      if (ownsResult() && listing.targetId === target.id && listing.hostId === selectedHost.id
        && listing.targetRevision === target.revision && listing.hostRevision === expectedHostRevision) {
        setBrowser({ owner, requestedPath: path, status: "ready", listing });
      }
    }).catch((cause: unknown) => {
      if (ownsResult()) setBrowser({ owner, requestedPath: path, status: "error",
        error: cause instanceof Error ? cause.message : t("settings.remoteHosts.browseFailed") });
    });
  };
  const visibleBrowser = browser?.owner === browserOwner ? browser : undefined;
  const submit = (workspaceLocation: NonNullable<BindingDraft["submitted"]>): void => {
    if (busy || conflict) return;
    perform("workspace", () => api.updateTarget(target.id, { workspaceLocation }, draft.baseRevision), () => updateDraft({ ...draft, dirty: true, submitted: workspaceLocation }));
  };
  return <div ref={browserRef} className="remote-workspace-binding">
    <div className="remote-workspace-binding__heading">
      <span><strong>{t("settings.remoteHosts.workspace")}</strong><small>{sshBinding === undefined ? t("settings.remoteHosts.serviceNodeActive")
        : externalBinding ? t("settings.remoteHosts.externalBinding", { host: sshBinding.hostId,
          project: sourceTargetName ?? sshBinding.hostTargetId }) : t("settings.remoteHosts.remoteActive")}</small></span>
      {sshBinding !== undefined && <Button disabled={!ready || busy || conflict} onClick={() => submit({ kind: "serviceNode" })}>{t("settings.remoteHosts.useServiceNode")}</Button>}
    </div>
    <div className="remote-workspace-binding__fields">
      <label className="field"><span>{t("settings.remoteHosts.host")}</span><SelectControl disabled={busy} value={hostId} onChange={(event) => updateDraft({ ...draft, hostId: event.target.value, dirty: true, submitted: undefined })}><option value="">{t("settings.remoteHosts.selectHost")}</option>{hostId !== "" && !selectedReady && <option value={hostId} disabled>{hostId} · {t("settings.remoteHosts.hostUnavailable")}</option>}{bindable.map((host) => <option key={host.id} value={host.id}>{host.displayName ? `${host.displayName} (${host.id})` : host.id}</option>)}</SelectControl></label>
      <label className="field"><span>{t("settings.remoteHosts.workspaceRoot")}</span><input disabled={busy} value={workspaceRoot} onChange={(event) => updateDraft({ ...draft, workspaceRoot: event.target.value, rootTyped: true, dirty: true, submitted: undefined })} placeholder="/home/user/project" /></label>
      <Button disabled={!ready || busy || conflict || !transportsReady || !selectedReady} onClick={() => {
        const path = bindingRoot;
        browsePath(path.startsWith("/") || projectHomeDirectorySuffix(path) !== undefined ? path : "");
      }}>{t("settings.remoteHosts.browse")}</Button>
      <Button tone="primary" disabled={!ready || busy || conflict || !transportsReady || !selectedReady || bindingRoot === ""} onClick={() => submit({ kind: "remote", hostId, workspaceRoot: bindingRoot })}><Link2 aria-hidden="true" />{t("settings.remoteHosts.bind")}</Button>
    </div>
    {visibleBrowser !== undefined && <div className="remote-workspace-binding__browser">
      <p>{t("settings.remoteHosts.browseBody")}</p>
      <strong>{projectDirectoryLabel(visibleBrowser.listing?.path || visibleBrowser.requestedPath || t("settings.remoteHosts.browseHome"))}</strong>
      {!ready ? <p role="alert">{t("settings.remoteHosts.browseDisconnected")}</p>
        : visibleBrowser.status === "loading" ? <p role="status">{t("common.loading")}</p>
        : visibleBrowser.status === "error" ? <p role="alert">{visibleBrowser.error}</p>
        : <>
          {visibleBrowser.listing?.directories.length === 0 && <p role="status">{t("settings.remoteHosts.browseEmpty")}</p>}
          <ul className="remote-workspace-binding__directories">{visibleBrowser.listing?.directories.map(entry => <li key={JSON.stringify([entry.path, entry.name])}><button type="button" onClick={() => browsePath(entry.path)}>{projectDirectoryLabel(entry.name)}</button></li>)}</ul>
          {visibleBrowser.listing?.truncated && <p role="status">{t("settings.remoteHosts.browseTruncated")}</p>}
        </>}
      <div className="remote-workspace-binding__browser-actions">
        <Button onClick={closeBrowser}>{t("common.cancel")}</Button>
        <Button disabled={!ready || visibleBrowser.status === "loading"} onClick={() => browsePath("")}>{t("settings.remoteHosts.browseHome")}</Button>
        {visibleBrowser.listing !== undefined && <Button disabled={!ready || visibleBrowser.status === "loading" || visibleBrowser.listing.parentPath === visibleBrowser.listing.path} onClick={() => browsePath(visibleBrowser.listing!.parentPath)}>{t("settings.remoteHosts.browseParent")}</Button>}
        {visibleBrowser.status === "error" && <Button disabled={!ready} onClick={() => browsePath(visibleBrowser.requestedPath)}>{t("common.retry")}</Button>}
        <Button tone="primary" disabled={!ready || visibleBrowser.status !== "ready" || visibleBrowser.listing === undefined || conflict || busy} onClick={() => {
          if (browserOwnerRef.current !== visibleBrowser.owner || !isCurrent(scope) || visibleBrowser.listing === undefined) return;
          updateDraft({ ...draft, workspaceRoot: visibleBrowser.listing.path, rootTyped: false, dirty: true, submitted: undefined });
          closeBrowser();
        }}>{t("settings.remoteHosts.browseChoose")}</Button>
      </div>
    </div>}
    {conflict && <p role="status">{t("settings.remoteHosts.projectChanged")} <Button disabled={busy} onClick={() => updateDraft(baseline())}>{t("settings.remoteHosts.reload")}</Button></p>}
    {!transportsReady && <p className="muted">{t("settings.remoteHosts.transportUnavailable")}</p>}
  </div>;
}

function RemoteHostEditor({ instance, isCurrent, available, credentials, onSaved, onClose, t }: {
  readonly instance: HostEditorInstance;
  readonly isCurrent: () => boolean;
  readonly available: boolean;
  readonly credentials: AppSnapshot["settings"]["credentials"];
  readonly onSaved: () => void;
  readonly onClose: () => void;
  readonly t: Translator;
}): JSX.Element {
  const { host, targetId, api } = instance;
  const [draft, setDraft] = useState<RemoteHostDraft>(() => instance.initial ?? hostDraft(host));
  const [privateKey, setPrivateKey] = useState("");
  const [proxyMode, setProxyMode] = useState<"disabled" | "tunnel" | "env">(() =>
    (instance.initial ?? hostDraft(host)).agentProxy?.mode ?? "disabled"
  );
  const [proxyLocalHost, setProxyLocalHost] = useState<"127.0.0.1" | "::1" | "localhost">(() => {
    const existing = (instance.initial ?? hostDraft(host)).agentProxy;
    return existing?.mode === "tunnel" ? existing.localHost : "127.0.0.1";
  });
  const [proxyLocalPort, setProxyLocalPort] = useState<number>(() => {
    const existing = (instance.initial ?? hostDraft(host)).agentProxy;
    return existing?.mode === "tunnel" ? existing.localPort : 7890;
  });
  const [proxyRemotePort, setProxyRemotePort] = useState<number>(() => {
    const existing = (instance.initial ?? hostDraft(host)).agentProxy;
    return existing?.mode === "tunnel" ? existing.remotePort : 17893;
  });
  const [proxyUrl, setProxyUrl] = useState<string>(() => {
    const existing = (instance.initial ?? hostDraft(host)).agentProxy;
    return existing?.mode === "env" ? existing.proxyUrl : "";
  });
  const [proxyDirty, setProxyDirty] = useState(false);
  const [nodeKeyReady, setNodeKeyReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retired, setRetired] = useState(false);
  const [error, setError] = useState<string>();
  const pendingRef = useRef(false);
  const attemptRef = useRef<AbortController | undefined>(undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    const retire = (): void => {
      attemptRef.current?.abort(); pendingRef.current = false;
      setSaving(false); setPrivateKey(""); setRetired(true);
    };
    if (instance.scope.abort.signal.aborted) retire();
    else instance.scope.abort.signal.addEventListener("abort", retire, { once: true });
    return () => { attemptRef.current?.abort(); instance.scope.abort.signal.removeEventListener("abort", retire); };
  }, [instance]);
  const proxyValid = proxyMode === "disabled"
    || (proxyMode === "tunnel"
      && Number.isInteger(proxyLocalPort) && proxyLocalPort >= 1 && proxyLocalPort <= 65_535
      && Number.isInteger(proxyRemotePort) && proxyRemotePort >= 1_024 && proxyRemotePort <= 65_535)
    || (proxyMode === "env" && isValidAgentProxyUrlInput(proxyUrl));
  const valid = draft.id.trim() !== "" && draft.hostname.trim() !== "" && draft.user.trim() !== "" &&
    Number.isInteger(draft.port) && draft.port > 0 && draft.port <= 65_535 && proxyValid &&
    (draft.authentication === "systemAgent" || draft.authentication === "nodeKey" && nodeKeyReady || draft.authentication === "privateKey" && (privateKey.trim() !== "" || draft.credentialReferenceId !== undefined));
  const close = (): void => {
    attemptRef.current?.abort();
    if (isCurrent() && instance.returnFocus.isConnected && instance.returnFocus.ownerDocument === formRef.current?.ownerDocument) instance.returnFocus.focus({ preventScroll: true });
    onClose();
  };
  const save = (): void => {
    if (!available || retired || !isCurrent() || pendingRef.current || !valid) return;
    pendingRef.current = true;
    const attempt = new AbortController(); attemptRef.current = attempt;
    const current = (): boolean => !attempt.signal.aborted && attemptRef.current === attempt && isCurrent();
    setSaving(true); setError(undefined);
    const nextAgentProxy = !proxyDirty && host !== undefined
      ? draft.agentProxy
      : proxyMode === "disabled"
        ? (host?.agentProxy !== undefined ? null : undefined)
        : proxyMode === "env"
          ? { enabled: true as const, mode: "env" as const, proxyUrl: proxyUrl.trim() }
          : { enabled: true as const, mode: "tunnel" as const, localHost: proxyLocalHost, localPort: proxyLocalPort, remotePort: proxyRemotePort };
    const submissionDraft: RemoteHostDraft = {
      ...draft,
      ...(nextAgentProxy === undefined ? {} : { agentProxy: nextAgentProxy })
    };
    void saveRemoteHostDraft({ controller: api, targetId, host, draft: submissionDraft, privateKey, context: {
      signal: attempt.signal, isCurrent: current,
      onCredentialSaved: credentialReferenceId => {
        if (current()) { setDraft(value => ({ ...value, credentialReferenceId })); setPrivateKey(""); }
      }
    } }).then(() => { if (current()) { onSaved(); close(); } }).catch(() => {
      if (current()) setError(t("settings.remoteHosts.saveFailed"));
    }).finally(() => {
      if (attemptRef.current === attempt && !attempt.signal.aborted) { pendingRef.current = false; setSaving(false); }
    });
  };
  const disabled = saving || retired || !available;
  return <Modal open ownerDocument={instance.returnFocus.ownerDocument} restoreFocus={false} dismissOnBackdrop={!saving} title={t(host === undefined ? "settings.remoteHosts.addTitle" : "settings.remoteHosts.editTitle")} description={t("settings.remoteHosts.editorBody")} onClose={close} headerLeading={<ModalBackButton label={t("common.back")} onClick={close} />}>
    <form ref={formRef} className="settings-form remote-host-editor" aria-busy={saving} onSubmit={(event) => { event.preventDefault(); save(); }}>
      {retired && <p role="status">{t("settings.remoteHosts.editorRetired")}</p>}
      {error !== undefined && <ErrorBanner message={error} onClose={() => setError(undefined)} />}
      {draft.reviewedTrust && <p>{t("settings.setupSsh.fingerprint")} <code>{draft.reviewedTrust.algorithm} · {draft.reviewedTrust.sha256Fingerprint}</code></p>}
      <fieldset disabled={disabled} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
      <div className="settings-form__grid">
        <label className="field"><span>{t("settings.remoteHosts.alias")}</span><input required disabled={host !== undefined} readOnly={draft.reviewedTrust !== undefined} value={draft.id} maxLength={128} onChange={(event) => setDraft((current) => ({ ...current, id: event.target.value }))} /></label>
        <label className="field"><span>{t("settings.remoteHosts.displayName")}</span><input value={draft.displayName ?? ""} maxLength={128} placeholder={t("settings.remoteHosts.displayNamePlaceholder")} onChange={(event) => setDraft((current) => ({ ...current, displayName: event.target.value }))} /></label>
        <label className="field"><span>{t("settings.remoteHosts.hostname")}</span><input required readOnly={draft.reviewedTrust !== undefined} value={draft.hostname} maxLength={253} onChange={(event) => setDraft((current) => ({ ...current, hostname: event.target.value }))} /></label>
        <label className="field"><span>{t("settings.remoteHosts.port")}</span><input required readOnly={draft.reviewedTrust !== undefined} type="number" min={1} max={65535} value={draft.port} onChange={(event) => setDraft((current) => ({ ...current, port: Number(event.target.value) }))} /></label>
        <label className="field"><span>{t("settings.remoteHosts.user")}</span><input required readOnly={draft.reviewedTrust !== undefined} value={draft.user} maxLength={128} onChange={(event) => setDraft((current) => ({ ...current, user: event.target.value }))} /></label>
        <label className="field settings-form__wide"><span>{t("settings.remoteHosts.authentication")}</span><SelectControl value={draft.authentication} disabled={draft.reviewedTrust !== undefined} onChange={(event) => { setPrivateKey(""); setNodeKeyReady(false); setDraft((current) => ({ ...current, authentication: event.target.value as RemoteHostDraft["authentication"], credentialReferenceId: undefined, nodeKey: undefined })); }}><option value="systemAgent">{t("settings.remoteHosts.systemAgent")}</option><option value="nodeKey">{t("settings.remoteHosts.nodeKey")}</option><option value="privateKey">{t("settings.remoteHosts.privateKey")}</option></SelectControl></label>
        {draft.authentication === "nodeKey" && <RemoteHostKeySetup api={api} signal={instance.scope.abort.signal} ownerDocument={instance.returnFocus.ownerDocument} draft={draft} disabled={disabled} onValidityChange={setNodeKeyReady} onSelect={key => setDraft(value => ({ ...value, nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint } }))} t={t} />}
        {instance.setup && draft.nodeKey && nodeKeyReady && <ReceivingSshEnrollment key={JSON.stringify([draft.nodeKey.id, draft.nodeKey.expectedFingerprint])}
          selection={instance.setup} keyRef={draft.nodeKey} signal={instance.scope.abort.signal} disabled={disabled} t={t} />}
        {draft.authentication === "privateKey" && <>
          <label className="field settings-form__wide"><span>{t("settings.remoteHosts.savedKey")}</span><SelectControl value={draft.credentialReferenceId ?? ""} onChange={(event) => setDraft((current) => ({ ...current, credentialReferenceId: event.target.value || undefined }))}><option value="">{t("settings.remoteHosts.newKey")}</option>{draft.credentialReferenceId !== undefined && !credentials.some(credential => credential.id === draft.credentialReferenceId) && <option value={draft.credentialReferenceId}>{t("settings.remoteHosts.selectedKey")}</option>}{credentials.map((credential) => <option key={credential.id} value={credential.id}>{credential.name}</option>)}</SelectControl></label>
          <label className="field settings-form__wide"><span>{t("settings.remoteHosts.privateKeyValue")}</span><textarea value={privateKey} autoComplete="off" spellCheck={false} rows={6} onChange={(event) => setPrivateKey(event.target.value)} placeholder={draft.credentialReferenceId === undefined ? t("settings.remoteHosts.privateKeyRequired") : t("settings.remoteHosts.privateKeyOptional")} /></label>
        </>}
        <label className="field settings-form__wide"><span>{t("settings.remoteHosts.agentProxy")}</span><SelectControl value={proxyMode} onChange={(event) => { setProxyDirty(true); setProxyMode(event.target.value as "disabled" | "tunnel" | "env"); }}><option value="disabled">{t("settings.remoteHosts.agentProxyDisabled")}</option><option value="tunnel">{t("settings.remoteHosts.agentProxyTunnel")}</option><option value="env">{t("settings.remoteHosts.agentProxyEnv")}</option></SelectControl></label>
        {proxyMode === "tunnel" && <>
          <label className="field"><span>{t("settings.remoteHosts.agentProxyLocalHost")}</span><SelectControl value={proxyLocalHost} onChange={(event) => { setProxyDirty(true); setProxyLocalHost(event.target.value as "127.0.0.1" | "::1" | "localhost"); }}><option value="127.0.0.1">127.0.0.1</option><option value="localhost">localhost</option><option value="::1">::1</option></SelectControl></label>
          <label className="field"><span>{t("settings.remoteHosts.agentProxyLocalPort")}</span><input type="number" min={1} max={65535} value={proxyLocalPort} onChange={(event) => { setProxyDirty(true); setProxyLocalPort(Number(event.target.value)); }} /></label>
          <label className="field"><span>{t("settings.remoteHosts.agentProxyRemotePort")}</span><input type="number" min={1024} max={65535} value={proxyRemotePort} onChange={(event) => { setProxyDirty(true); setProxyRemotePort(Number(event.target.value)); }} /></label>
        </>}
        {proxyMode === "env" && <label className="field settings-form__wide"><span>{t("settings.remoteHosts.agentProxyUrl")}</span><input value={proxyUrl} maxLength={2048} placeholder={t("settings.remoteHosts.agentProxyUrlPlaceholder")} onChange={(event) => { setProxyDirty(true); setProxyUrl(event.target.value); }} /></label>}
      </div>
      </fieldset>
      <div className="modal__actions"><Button type="submit" tone="primary" disabled={disabled || !valid}>{t(draft.reviewedTrust ? "settings.setupSsh.confirmTrust" : "common.save")}</Button></div>
    </form>
  </Modal>;
}

export async function saveRemoteHostDraft(input: {
  readonly controller: Pick<AppController, "saveCredential" | "createRemoteHost" | "updateRemoteHost">;
  readonly targetId: string;
  readonly host?: Pick<RemoteHostView, "id" | "revision">;
  readonly draft: RemoteHostDraft;
  readonly privateKey: string;
  readonly context: {
    readonly signal: AbortSignal;
    readonly isCurrent: () => boolean;
    readonly onCredentialSaved: (referenceId: string) => void;
  };
}): Promise<RemoteHostView> {
  const assertCurrent = (): void => {
    if (input.context.signal.aborted || !input.context.isCurrent()) throw new DOMException("The remote host editor is no longer active.", "AbortError");
  };
  assertCurrent();
  let credentialReferenceId = input.draft.credentialReferenceId;
  if (input.draft.authentication === "privateKey" && input.privateKey.trim() !== "") {
    credentialReferenceId = `ssh-key-${randomUuid()}`;
    await input.controller.saveCredential({
      id: credentialReferenceId,
      name: `${input.draft.id.trim()} SSH key`,
      kind: "sshPrivateKey",
      providerId: "",
      secret: input.privateKey
    }, input.context.signal);
    assertCurrent();
    input.context.onCredentialSaved(credentialReferenceId);
  }
  const draft = {
    ...input.draft,
    nodeKey: input.draft.authentication === "nodeKey" ? input.draft.nodeKey : undefined,
    ...(input.draft.authentication === "privateKey"
      ? { credentialReferenceId }
      : { credentialReferenceId: undefined })
  };
  assertCurrent();
  return input.host === undefined
    ? input.controller.createRemoteHost(input.targetId, draft)
    : input.controller.updateRemoteHost(input.targetId, input.host.id, input.host.revision, draft);
}

function isValidAgentProxyUrlInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/u.test(trimmed) || trimmed.includes("'") || trimmed.includes('"')) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "socks5:" || parsed.protocol === "socks5h:")
      && parsed.hostname.length > 0
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

function hostDraft(host: RemoteHostView | undefined): RemoteHostDraft {
  return host === undefined
    ? { id: "", hostname: "", port: 22, user: "", authentication: "systemAgent" }
    : {
        id: host.id,
        ...(host.displayName === undefined ? {} : { displayName: host.displayName }),
        hostname: host.hostname,
        port: host.port,
        user: host.user,
        authentication: host.authentication,
        ...(host.nodeKey === undefined ? {} : { nodeKey: host.nodeKey }),
        ...(host.credentialReferenceId === undefined ? {} : { credentialReferenceId: host.credentialReferenceId }),
        ...(host.agentProxy === undefined ? {} : { agentProxy: host.agentProxy })
      };
}

function preferredTargetId(targets: readonly AppSnapshot["targets"][number][], activeTargetId?: string): string {
  return targets.some((target) => target.id === activeTargetId) ? activeTargetId! : targets[0]?.id ?? "";
}
