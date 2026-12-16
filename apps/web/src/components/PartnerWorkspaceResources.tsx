import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { PartnerMemoryEditor, partnerMemoryMessages, partnerWorkspaceChannelLabel, partnerWorkspaceMessages,
  type PartnerWorkspaceChannel } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { PartnerConversationView } from "./PartnerConversation.js";
import { Button } from "./ui.js";

export function PartnerWorkspaceResources({ controller, conversation, channels, current, refreshChannels }: {
  controller: AppController;
  conversation: PartnerConversationView;
  channels: readonly PartnerWorkspaceChannel[];
  current: () => boolean;
  refreshChannels: () => void;
}) {
  const [panel, setPanel] = useState<"channels" | "memory">();
  const locale = controller.state.effectiveLocale;
  const copy = partnerWorkspaceMessages(locale);
  const partner = conversation.partner;
  if (!partner?.canonicalSessionId) return null;
  const disclosure = (id: "channels" | "memory", title: string) => <button type="button" aria-expanded={panel === id}
    onClick={() => {
      if (!current()) return;
      if (id === "channels" && panel !== id) refreshChannels();
      setPanel(previous => previous === id ? undefined : id);
    }}>
    {panel === id ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}{title}
  </button>;
  return <section className="partner-workbench__resources">
    <div>{disclosure("channels", copy.channels)}{disclosure("memory", partnerMemoryMessages(locale).title)}</div>
    {panel === "channels" && <section aria-label={copy.channels}>
      {!channels.length && <p className="muted">{copy.none}</p>}
      {channels.map((entry, index) => {
        const { name, status } = partnerWorkspaceChannelLabel(entry, locale);
        return <p className="partner-workbench__channel" key={index}><strong>{name}</strong><span className="muted">{status}</span></p>;
      })}
      {conversation.openMessagingSettings && <Button onClick={() => {
        if (current()) conversation.openMessagingSettings?.();
      }}>{copy.manageChannels}</Button>}
    </section>}
    {panel === "memory" && <WorkspaceMemories controller={controller} partnerId={partner.id} sessionId={partner.canonicalSessionId}
      homeTargetId={partner.homeTargetId} ownerKey={conversation.ownerKey} current={current}
      manage={() => { if (current()) conversation.openLearningSettings("memory"); }} />}
  </section>;
}

function WorkspaceMemories({ controller, partnerId, sessionId, homeTargetId, ownerKey, current, manage }: {
  controller: AppController; partnerId: string; sessionId: string; homeTargetId: string; ownerKey: string;
  current: () => boolean; manage: () => void;
}) {
  const locale = controller.state.effectiveLocale;
  const m = partnerMemoryMessages(locale);
  const editor = useMemo(() => new PartnerMemoryEditor(controller.partnerMemoryApi(partnerId, ownerKey),
    { partnerId, canonicalSessionId: sessionId, homeTargetId }), [controller, partnerId, sessionId, homeTargetId, ownerKey]);
  const state = useSyncExternalStore(editor.subscribe, editor.snapshot);
  useEffect(() => {
    editor.activate();
    void editor.refresh();
    return () => editor.suspend();
  }, [editor]);
  return <section aria-label={m.title}>
    {state.view === "list" ? <>
      <label className="field">{m.search}<input type="search" value={state.query} maxLength={200}
        onChange={event => { if (current()) editor.search(event.currentTarget.value); }} /></label>
      {state.catalog?.truncated && <p role="status">{m.truncated}</p>}
      {state.catalog?.groups.every(group => !group.count) && <p className="muted">{state.query.trim() ? m.noResults : m.empty}</p>}
      {state.catalog?.groups.map(group => !group.count ? null : <section key={group.kind}>
        <h4>{m[group.kind]} · {group.count}</h4>
        {group.entries.map(entry => <button type="button" className="partner-workbench__option" key={entry.id}
          disabled={state.busy} onClick={() => { if (current()) void editor.open(entry.id); }}>
          <strong>{entry.title}</strong>{entry.preview && <small>{entry.preview}</small>}
        </button>)}
      </section>)}
    </> : <>
      <Button disabled={state.busy} onClick={() => { if (current()) void editor.back(); }}>{m.back}</Button>
      {state.detail && <article><h4>{state.detail.title}</h4>{state.detail.nativeFile && <p className="muted">{m.nativeFile}</p>}<p>{state.detail.body}</p></article>}
    </>}
    {state.busy && <p role="status">{m.loading}</p>}
    {state.error && <p role="alert">{m[state.error]}</p>}
    <div className="partner-workbench__actions">
      <Button disabled={state.busy} onClick={() => { if (current()) void editor.refresh(); }}>{m.refresh}</Button>
      <Button onClick={manage}>{partnerWorkspaceMessages(locale).manageMemory}</Button>
    </div>
  </section>;
}
