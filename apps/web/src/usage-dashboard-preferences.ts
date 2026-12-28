export function homeUsageDashboardEnabled(
  byOwner: Readonly<Record<string, boolean>>, ownerId: string | undefined
): boolean {
  return ownerId && Object.hasOwn(byOwner, ownerId) ? byOwner[ownerId]! : true;
}

const STORAGE_PREFIX = "joko:usage-dashboard:collapsed:";

export function usageDashboardCollapsed(ownerId: string | undefined): boolean {
  const key = preferenceKey(ownerId);
  if (!key || typeof window === "undefined") return false;
  try { return window.localStorage.getItem(key) === "true"; }
  catch { return false; }
}

export function setUsageDashboardCollapsed(ownerId: string | undefined, collapsed: boolean): void {
  const key = preferenceKey(ownerId);
  if (!key || typeof window === "undefined") return;
  try { window.localStorage.setItem(key, String(collapsed)); }
  catch { /* The panel remains usable when the browser blocks storage. */ }
}
function preferenceKey(ownerId: string | undefined): string | undefined {
  const value = ownerId?.trim();
  return value === undefined || value === "" || value.length > 256
    ? undefined
    : `${STORAGE_PREFIX}${encodeURIComponent(value)}`;
}
