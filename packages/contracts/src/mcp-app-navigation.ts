import { parseConversationLink } from "./task-link-source.js";
import { parseTaskSettingsLink } from "./task-settings-link.js";

/** Only inert, public navigation. Never accept a client profile, an OS action or a privileged app URL. */
export function parseMcpAppNavigation(value: unknown) {
  const settings = parseTaskSettingsLink(value);
  if (settings) return { kind: "settings", settings } as const;
  const target = parseConversationLink(value);
  return target?.kind === "session" && target.profileId !== undefined ? undefined : target;
}
