import type { Session } from "@joko/contracts";
import { Alert } from "react-native";
import type { MobileClient } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";

/** A system alert can outlive its menu, task revision or paired connection. */
export function confirmMobileSessionDeletion(
  client: MobileClient, session: Session, locale: MobileSupportedLocale,
  isCurrent: () => boolean, remove: () => void
): void {
  const { activeProfileId, owner, node } = client.state;
  const { sessionId, displayName, activeCollaborationLead } = session;
  const revision = session.version?.revision?.value;
  let open = true;
  const dismiss = () => { open = false; };
  const confirm = () => {
    if (!open) return;
    dismiss();
    const current = client.state;
    const task = current.owner?.sessions.find(candidate => candidate.sessionId === sessionId);
    if (!isCurrent() || current.status !== "connected" || current.activeProfileId !== activeProfileId
      || current.node?.serverId !== node?.serverId || current.owner?.generation !== owner?.generation
      || !task || task.version?.revision?.value !== revision || task.displayName !== displayName
      || task.activeCollaborationLead !== activeCollaborationLead || task.collaborationWorker !== session.collaborationWorker
      || task.archived !== session.archived) return;
    remove();
  };
  const body = mobileMessage(locale, "home.deleteBody");
  Alert.alert(mobileMessage(locale, "home.deleteTitle", { name: displayName || mobileMessage(locale, "home.untitledTask") }),
    activeCollaborationLead ? [body, mobileMessage(locale, "home.deleteActiveLead")].join("\n\n") : body, [
      { text: mobileMessage(locale, "common.cancel"), style: "cancel", onPress: dismiss },
      { text: mobileMessage(locale, "common.deleteTask"), style: "destructive", onPress: confirm }
    ], { cancelable: true, onDismiss: dismiss });
}
