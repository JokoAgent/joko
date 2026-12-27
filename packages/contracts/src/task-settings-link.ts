/** The same public page names as the desktop settings sidebar. Pages that
 * require a native capability must still be checked by the active client. */
export const TASK_SETTINGS_PAGES = [
  "general", "personalization", "providers", "voice", "shortcuts", "taskStatus", "import",
  "contacts", "messaging", "connections", "sharing", "tools", "automation", "about"
] as const;

export interface TaskSettingsLink {
  readonly page: typeof TASK_SETTINGS_PAGES[number];
  /** Original service identity. Never interpret it as a credential or route. */
  readonly deviceId: string;
  readonly query?: string;
}

export function buildTaskSettingsLink(target: TaskSettingsLink): string {
  const { page, deviceId, query } = target;
  if (!TASK_SETTINGS_PAGES.includes(page) || typeof deviceId !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(deviceId)
    || query !== undefined && (typeof query !== "string" || query.length < 1 || query.length > 200 || query.trim() !== query
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(query))) throw new TypeError("Invalid settings link.");
  const params = new URLSearchParams({ device: deviceId });
  if (query !== undefined) {
    params.set("query", query);
    if (params.get("query") !== query) throw new TypeError("Invalid settings query.");
  }
  return "joko://settings-link/" + page + "?" + params.toString();
}

/** Accept only the exact, bounded, inert navigation format. In particular
 * there are no profile changes, actions, credentials or arbitrary hashes. */
export function parseTaskSettingsLink(value: unknown): TaskSettingsLink | undefined {
  if (typeof value !== "string" || value.length > 2_048) return;
  const match = /^joko:\/\/settings-link\/([a-zA-Z]+)\?(.*)$/u.exec(value);
  if (!match) return;
  const page = TASK_SETTINGS_PAGES.find(name => name === match[1]);
  if (!page) return;
  const params = new URLSearchParams(match[2]);
  const deviceId = params.get("device"), query = params.get("query");
  if (!deviceId) return;
  const target = { page, deviceId, ...(query === null ? {} : { query }) };
  try { return value === buildTaskSettingsLink(target) ? target : undefined; }
  catch { return; }
}
