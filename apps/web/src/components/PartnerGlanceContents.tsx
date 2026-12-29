import { useEffect, useState, type JSX } from "react";
import { confirmPartnerGlanceFile, partnerGlanceFiles, partnerAutonomyMessages, type PartnerAutonomyApi, type PartnerTaskOutput,
  type PartnerHomeApi, type PartnerHomeDestination, type ListPartnerHomeTargetsResponse } from "@joko/contracts";
import { usePartnerConversation } from "./PartnerConversation.js";
import { Button } from "./ui.js";

// Each foreground visit owns its own request. A late read from the previous visit must never repopulate the panel.
function watchGlance(owner: Document, clear: () => void, read: (signal: AbortSignal) => void) {
  let request: AbortController | undefined;
  const refresh = () => {
    request?.abort();
    clear();
    if (owner.hidden) return;
    request = new AbortController();
    read(request.signal);
  };
  refresh();
  owner.addEventListener("visibilitychange", refresh);
  return () => { request?.abort(); owner.removeEventListener("visibilitychange", refresh); };
}

export function PartnerGlanceContents({ api, partnerId, locale, owner, close, openVerified }: { readonly api: PartnerAutonomyApi;
  readonly partnerId: string; readonly locale?: string; readonly owner: Document; readonly close: () => void;
  readonly openVerified: (verify: (signal: AbortSignal) => Promise<() => void>, onFailure: () => void) => Promise<void> }): JSX.Element {
  const m = partnerAutonomyMessages(locale), conversation = usePartnerConversation();
  const [all, setAll] = useState(false);
  const [outputs, setOutputs] = useState<readonly PartnerTaskOutput[]>([]), [outputFailed, setOutputFailed] = useState(false), [outputRefresh, setOutputRefresh] = useState(0);
  useEffect(() => watchGlance(owner, () => {
    setOutputs([]); setOutputFailed(false); setAll(false);
  }, signal => {
    void api.outputs(partnerId, signal).then(value => { if (!signal.aborted) setOutputs(value); })
      .catch(() => { if (!signal.aborted) setOutputFailed(true); });
  }), [owner, api, partnerId, outputRefresh]);
  const openOutput = (source: PartnerTaskOutput, path: string) => openVerified(async signal => {
    const current = await api.outputs(partnerId, signal).catch(error => {
      if (!signal.aborted) setOutputs([]);
      throw error;
    });
    confirmPartnerGlanceFile(current, source, path);
    return () => conversation?.openOutputFile?.(source.sessionId, path);
  }, () => setOutputFailed(true));
  const files = partnerGlanceFiles(outputs);
  return <>
    {conversation?.homeApi && conversation.openHomeSettings ? <PartnerGlanceComputers key={`${conversation.homeApi.ownerKey}:${partnerId}`} api={conversation.homeApi} partnerId={partnerId} locale={locale} owner={owner}
      onSelect={destination => { close(); conversation.openHomeSettings?.(destination); }} /> : <section><h3>{m.computers}</h3><span>{conversation?.homeLabel || m.here}</span></section>}
    {(files.length > 0 || outputFailed) && <section><h3>{m.outputs}</h3>{outputFailed && <Button onClick={() => setOutputRefresh(value => value + 1)}>{m.failed} {m.refresh}</Button>}
      <ul>{(all ? files : files.slice(0, 3)).map(({ output, file }) => <li key={JSON.stringify([output.sourceKind, output.sourceId, file.path])}>
        <button type="button" onClick={() => void openOutput(output, file.path)}><span>{file.path.split(/[\\/]/u).at(-1)}</span><small>{output.title}</small></button>
      </li>)}</ul>{files.length > 3 && <Button aria-expanded={all} onClick={() => setAll(value => !value)}>{all ? m.less : m.more} ({files.length})</Button>}
    </section>}
  </>;
}

/** Reads only the existing residence catalog; choosing a row opens its ordinary confirmation. */
export function PartnerGlanceComputers({ api, partnerId, locale, owner, onSelect }: { readonly api: PartnerHomeApi; readonly partnerId: string; readonly locale?: string;
  readonly owner: Document; readonly onSelect: (destination: PartnerHomeDestination) => void }): JSX.Element {
  const m = partnerAutonomyMessages(locale), [catalog, setCatalog] = useState<ListPartnerHomeTargetsResponse>(), [failed, setFailed] = useState(false), [offline, setOffline] = useState(false), [refresh, setRefresh] = useState(0);
  useEffect(() => watchGlance(owner, () => {
    setCatalog(undefined); setFailed(false); setOffline(false);
  }, signal => {
    void api.list(partnerId, signal).then(value => {
      if (!value.home) throw new Error("The home computer is unavailable.");
      if (!signal.aborted) setCatalog(value);
    }).catch(() => { if (!signal.aborted) setFailed(true); });
  }), [owner, api, partnerId, refresh]);
  const others = catalog?.targets.filter(target => target.destination?.location.case === "serviceNode" ? !catalog.home?.serviceNode
    : target.destination?.location.case === "peer" && target.destination.location.value.targetDeviceId !== catalog.home?.deviceId) ?? [];
  const disconnected = others.filter(target => !target.available);
  return <section><h3>{m.computers}</h3>{catalog?.home ? <p><strong>{catalog.home.deviceName}</strong><small> · {m.here} · {catalog.home.available ? m.online : m.offline}</small></p> : !failed && <p>{m.loading}</p>}
    {others.filter(target => target.available).map((target, index) => <button type="button" key={index} disabled={catalog?.home?.changing || !target.destination} onClick={() => target.destination && onSelect(target.destination)}><span>{target.deviceName}</span><small> · {m.online}</small></button>)}
    {disconnected.length > 0 && <Button tone="ghost" aria-expanded={offline} onClick={() => setOffline(value => !value)}>{m.offlineCount.replace("{count}", String(disconnected.length))}</Button>}
    {offline && disconnected.map((target, index) => <p key={index}><span>{target.deviceName}</span><small> · {m.offline}</small></p>)}
    {failed && <p role="alert">{m.computersFailed}<Button onClick={() => setRefresh(value => value + 1)}>{m.refresh}</Button></p>}
  </section>;
}
