import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { partnerAutonomyMessages, PartnerChannelReader, type PartnerAutonomyApi, type PartnerGlanceRow } from "@joko/contracts";
import { Button } from "./ui.js";

export function PartnerChannelDetail({ api, partnerId, revision, row, locale, onChanged }: {
  api: Pick<PartnerAutonomyApi, "pinChannel" | "readChannel">; partnerId: string; revision: bigint;
  row: PartnerGlanceRow; locale?: string; onChanged: () => void;
}) {
  const m = partnerAutonomyMessages(locale);
  const element = useRef<HTMLDivElement>(null);
  const reader = useMemo(() => new PartnerChannelReader(api, partnerId, revision, row), [api, partnerId, revision, row]);
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot);
  useEffect(() => {
    const owner = element.current!.ownerDocument;
    const update = () => { if (owner.hidden) reader.close(); else void reader.load(); };
    owner.addEventListener("visibilitychange", update);
    update();
    return () => { owner.removeEventListener("visibilitychange", update); reader.close(); };
  }, [reader]);
  return <div ref={element} className="partner-channel-detail" aria-busy={!!state.busy}>
    <Button disabled={state.busy || state.failed} onClick={() => void reader.togglePin(onChanged)}>
      {row.channel!.pinned ? m.unpinChannel : m.pinChannel}
    </Button>
    {state.before && <Button disabled={state.busy} onClick={() => void reader.load(true)}>{m.previous}</Button>}
    {state.failed ? <p role="alert">{m.channelFailed} <Button onClick={onChanged}>{m.refresh}</Button></p>
      : !state.messages.length && <p>{state.busy ? m.loading : m.channelEmpty}</p>}
    {state.messages.map(message => <p key={String(message.cursor)}><strong>{message.assistant ? m.assistant : m.sender}</strong>
      <br />{message.text}{message.truncated && "…"}</p>)}
  </div>;
}
