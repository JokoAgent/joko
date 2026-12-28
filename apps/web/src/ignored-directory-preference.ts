export const IGNORED_DIRECTORIES_KEY = "joko:workspace-files:show-ignored-directories:v1";

/** Before the first explicit edit the previous local preference still applies. */
export function showIgnoredDirectories(stored: boolean | null | undefined): boolean {
  if (stored != null) return stored;
  try { return typeof window !== "undefined" && window.localStorage.getItem(IGNORED_DIRECTORIES_KEY) === "true"; }
  catch { return false; }
}

export function mirrorIgnoredDirectories(value: boolean): void {
  try { window.localStorage.setItem(IGNORED_DIRECTORIES_KEY, String(value)); }
  catch { /* Older windows only. IndexedDB is authoritative for new edits. */ }
}
