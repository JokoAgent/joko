import { useEffect, useEffectEvent, useState } from "react";
import type { AppController } from "../controller.js";
import type { Translator } from "./types.js";
import { parseConversationLink, taskLinkSourceProfileId } from "@joko/contracts";
import { remoteMachineProfileKey } from "../machine-federation.js";
import { readReferencedMessage, referencedTimelineText } from "../referenced-message.js";
import { summarizeComposerMessageReference } from "./composer-route-reference-resolution.js";

function HistoryLabel({ read, placeholder }: { read: () => Promise<string | null>; placeholder: string }) {
  const [label, setLabel] = useState<string>();
  // The key changes with the address, source connection and target generation.
  const request = useEffectEvent(read);
  useEffect(() => {
    let active = true;
    void request().then(value => {
      if (active && value) setLabel(summarizeComposerMessageReference(value));
    }).catch(() => { /* An unavailable message keeps its generic label. */ });
    return () => { active = false; };
  }, []);
  return label || placeholder;
}

type TaskLinkLabelProps = {
  href: string;
  controller: AppController | undefined;
  ownerKey: string;
} & ({ remoteOnly: true; placeholder: string; sessionId: string } | { remoteOnly?: false; t: Translator });

export function TaskLinkLabel(props: TaskLinkLabelProps) {
  const { href, controller, ownerKey } = props;
  const link = parseConversationLink(href);
  if (link?.kind !== "session") return props.remoteOnly ? props.placeholder : href;
  const placeholder = props.remoteOnly ? props.placeholder : props.t(link.messageId ? "timeline.messageLink" : "timeline.taskLink");
  if (!controller || (props.remoteOnly && (props.sessionId !== link.sessionId
    || (!link.serverId && !link.profileId)))) return placeholder;
  const { state } = controller, active = state.activeProfile;
  if (!active || !state.ready || state.connectionState !== "connected" || state.sessionAccess || state.taskSource?.kind === "joined") return placeholder;
  const id = taskLinkSourceProfileId(state.profiles.map(row => ({ profileId: row.id, serverId: row.serverId })),
    active.id, link.profileId, link.serverId);
  const profile = state.profiles.find(row => row.id === id);
  if (!profile || (props.remoteOnly && profile.id === active.id)) return placeholder;
  const remote = profile.id === active.id ? undefined : state.remoteMachineSnapshots?.[profile.id];
  if (profile.id !== active.id && (!remote || state.machinePresenceByProfile[profile.id] !== "online")) return placeholder;
  const source = remote?.profile ?? active;
  const profileKey = remoteMachineProfileKey(profile);
  if (profileKey !== remoteMachineProfileKey(source) || source.deviceId !== profile.deviceId) return placeholder;
  const snapshot = remote?.snapshot ?? state.snapshot;
  const sessions = snapshot.sessions.filter(row => row.id === link.sessionId);
  if (sessions.length !== 1) return placeholder;
  const session = sessions[0]!;
  if (!link.messageId) return session.name.trim() || (props.remoteOnly ? placeholder : props.t("session.unnamed"));
  const target = { sessionId: session.id, messageId: link.messageId, eventId: link.messageEventId };
  const text = referencedTimelineText(snapshot.timelineBySession.get(session.id) ?? [], target, "label");
  if (text) return summarizeComposerMessageReference(text);
  const key = JSON.stringify([ownerKey, active.id, active.deviceId, active.serverId, state.connectionGeneration, href, profileKey, source.deviceId, remote?.epoch,
    session.backendId, session.targetId, String(session.generation)]);
  return <HistoryLabel key={key} placeholder={placeholder} read={async () => remote
    ? controller.readRemoteMessageLabel?.(source.id, remote.epoch, target) ?? null
    : readReferencedMessage(controller, target, "label")} />;
}
