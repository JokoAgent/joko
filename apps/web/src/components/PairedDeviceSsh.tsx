import { useLayoutEffect, useRef, useState, type JSX } from "react";
import { deviceSshAddresses, type DeviceSshGrant } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { PairedSshError, pairedHostId, pairedTunnelHost, connectPairedSsh, withdrawPairedSsh,
  type PairedSshApi, type PairedSshReview } from "../paired-device-ssh.js";
import type { Translator } from "./types.js";
import { Button, SelectControl } from "./ui.js";

export function PairedDeviceSsh({ api, controller, target, hosts, signal, t }: {
  readonly api: PairedSshApi;
  readonly controller: AppController;
  readonly target: PairedSshReview["target"];
  readonly hosts: readonly import("../model.js").RemoteHostView[];
  readonly signal: AbortSignal;
  readonly t: Translator;
}): JSX.Element {
  const [selected, select] = useState(api.sources[0]?.id ?? "");
  const source = api.sources.find(item => item.id === selected) ?? api.sources[0];
  const [review, setReview] = useState<PairedSshReview>();
  const [address, setAddress] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [failure, setFailure] = useState<PairedSshError>();
  const [complete, setComplete] = useState<"connected" | "withdrawn">();
  const [busy, setBusy] = useState(false);
  const [withdraw, setWithdraw] = useState(false);
  const owner = useRef<AbortController | undefined>(undefined);
  const saving = useRef(false);

  useLayoutEffect(() => {
    const next = new AbortController();
    owner.current = next;
    saving.current = false;
    setReview(undefined); setFailure(undefined); setComplete(undefined); setBusy(false); setWithdraw(false);
    return () => { next.abort(); if (owner.current === next) owner.current = undefined; };
  }, [source?.id, source?.origin, source?.serverId, source?.deviceId, source?.endpointPublicKey, source?.transportKind, api.localDeviceId, target.id, target.revision, signal]);

  const grant = review?.grant;
  const endpoint = grant?.endpoint;
  const tunnel = review ? pairedTunnelHost(review.session, review.grant) : undefined;
  const pin = endpoint?.hostKeys.find(key => key.fingerprint === fingerprint);
  const run = async (action: "review" | "connect" | "withdraw") => {
    if (!source || !owner.current || saving.current) return;
    const captured = owner.current;
    const request = AbortSignal.any([signal, captured.signal]);
    if (request.aborted) return;
    const current = () => owner.current === captured && !request.aborted;
    saving.current = true;
    setBusy(true); setComplete(undefined); setWithdraw(false); setFailure(undefined);
    try {
      if (action === "review") {
        setReview(undefined);
        const session = api.open(source.id, request);
        const snapshot: DeviceSshGrant = await session.request("");
        session.assertCurrent();
        if (!current()) return;
        const previous = hosts.find(host => host.id === pairedHostId(session.source, snapshot.targetDeviceId));
        const fallback = pairedTunnelHost(session, snapshot);
        const addresses = deviceSshAddresses(snapshot.endpoint?.addresses ?? []);
        const keys = snapshot.endpoint?.hostKeys ?? [];
        const trusted = keys.find(key => key.algorithm === previous?.trust?.algorithm && key.fingerprint === previous.trust.sha256Fingerprint);
        setReview({ session, grant: snapshot, hosts: controller, signal: request, target, reviewedHost: previous ?? null });
        setAddress(previous && (previous.hostname === fallback || addresses.includes(previous.hostname))
          ? previous.hostname : addresses[0] ?? fallback ?? "");
        setFingerprint(trusted?.fingerprint ?? keys[0]?.fingerprint ?? "");
        return;
      }
      if (!review) throw new PairedSshError("changed");
      const prepare = window.jokoDesktop?.prepareDeviceSshIdentity;
      if (!prepare) throw new PairedSshError("unavailable");
      if (action === "withdraw") {
        await withdrawPairedSsh(review, api.localDeviceId, prepare);
      } else {
        if (!pin) throw new PairedSshError("unavailable");
        await connectPairedSsh(review, { localDeviceId: api.localDeviceId, address, pin, prepare,
          replaceFingerprint: failure?.reason === "repair" ? failure.fingerprint : undefined });
      }
      if (current()) {
        setComplete(action === "connect" ? "connected" : "withdrawn");
        setReview(undefined);
      }
    } catch (error) {
      if (!current()) return;
      const cause = error instanceof PairedSshError ? error : new PairedSshError(action === "review" ? "unavailable" : "changed");
      setFailure(cause);
      if (cause.reason !== "repair" && cause.reason !== "conflict") setReview(undefined);
    } finally {
      if (current()) { saving.current = false; setBusy(false); }
    }
  };

  return <div className="paired-device-ssh">
    <label className="field">
      <span>{t("settings.pairedSsh.title")}</span>
      <SelectControl value={source?.id ?? ""} disabled={busy} onChange={event => select(event.currentTarget.value)}>
        {api.sources.map(peer => <option key={peer.id} value={peer.id}>{peer.name}</option>)}
      </SelectControl>
    </label>
    <div className="setting-row">
      <span>{t("settings.pairedSsh.body")}</span>
      <Button tone="ghost" disabled={!source || busy} onClick={() => { void run("review"); }}>{t("settings.pairedSsh.review")}</Button>
    </div>
    {failure && <p role="alert">{t(`settings.pairedSsh.${failure.reason}`)}</p>}
    {complete && <p role="status">{t(`settings.pairedSsh.${complete}`)}</p>}
    {grant && <>
      <strong>{grant.targetName}</strong>
      <span className="ssh-key-fingerprint">{grant.targetDeviceId}</span>
      {grant.pendingReconciliation && <p role="alert">{t("settings.pairedSsh.pending")}</p>}
      {grant.fingerprint && <div className="setting-row">
        <div>
          <span>{t("settings.pairedSsh.current")}</span>
          <span className="ssh-key-fingerprint">{grant.fingerprint}</span>
          {withdraw && <span>{t("settings.pairedSsh.withdrawBody")}</span>}
        </div>
        {withdraw ? <>
          <Button tone="ghost" disabled={busy} onClick={() => setWithdraw(false)}>{t("common.cancel")}</Button>
          <Button tone="danger" disabled={busy} onClick={() => { void run("withdraw"); }}>{t("common.confirm")}</Button>
        </> : <Button tone="ghost" disabled={busy} onClick={() => setWithdraw(true)}>{t("settings.pairedSsh.withdraw")}</Button>}
      </div>}
      {!endpoint?.reachable || !address || !pin ? <p role="status">{t("settings.pairedSsh.unavailable")}</p> : <>
        <label className="field">
          <span>{t("settings.deviceSsh.endpoint", { user: endpoint.user, port: String(endpoint.port) })}</span>
          <SelectControl value={address} disabled={busy} onChange={event => setAddress(event.currentTarget.value)}>
            {deviceSshAddresses(endpoint.addresses).map(host => <option key={host} value={host}>{host}</option>)}
            {tunnel && <option value={tunnel}>{t("settings.pairedSsh.tunnel")}</option>}
          </SelectControl>
        </label>
        <label className="field">
          <span>{t("settings.pairedSsh.pin")}</span>
          <SelectControl value={pin.fingerprint} disabled={busy} onChange={event => setFingerprint(event.currentTarget.value)}>
            {endpoint.hostKeys.map(key => <option key={key.fingerprint} value={key.fingerprint}>{key.algorithm}</option>)}
          </SelectControl>
        </label>
        <span className="ssh-key-fingerprint">{pin.fingerprint}</span>
        {review?.reviewedHost && (address !== review.reviewedHost.hostname || endpoint.port !== review.reviewedHost.port) &&
          <p role="status">{t("settings.pairedSsh.move", { previous: review.reviewedHost.hostname,
            port: String(review.reviewedHost.port) })}</p>}
        <div className="setting-row">
          <span>{t("settings.pairedSsh.confirmBody")}</span>
          <Button tone="primary" disabled={busy || withdraw} onClick={() => { void run("connect"); }}>
            {t(failure?.reason === "repair" ? "settings.pairedSsh.replace" : "settings.pairedSsh.connect")}
          </Button>
        </div>
      </>}
    </>}
  </div>;
}
