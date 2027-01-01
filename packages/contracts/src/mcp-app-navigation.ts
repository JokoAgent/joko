import { parseNetworkMessageLink } from "./partner-network-link.js";
import { parseTaskLinkTarget } from "./task-link-source.js";
import { parseTaskSettingsLink } from "./task-settings-link.js";

/** Only inert, public navigation. Never accept a client profile, an OS action or a privileged app URL. */
export function parseMcpAppNavigation(value: unknown) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\p{Cc}#\\]|%(?![\da-f]{2})/iu.test(value)) return;
  const settings = parseTaskSettingsLink(value);
  if (settings) return { kind: "settings", settings } as const;
  const link = parseNetworkMessageLink(value);
  if (link) return { kind: "groupMessage", link } as const;
  if (!/^joko:\/\/task\/[^/?]+(?:\?.+)?$/u.test(value)) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  const task = parseTaskLinkTarget(url);
  if (!task || task.profileId !== undefined || [task.sessionId, task.serverId, task.messageId, task.messageEventId]
    .some(field => field && /[\p{Cc}\uFFFD]/u.test(field))) return;
  return task;
}
