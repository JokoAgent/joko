/** Only for bundled recipe and guide data. User catalogs keep their own revisions. */
export function freezeBrowserCatalogData<T>(value: T, visited = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null || visited.has(value)) return value;
  visited.add(value);
  for (const child of Object.values(value)) freezeBrowserCatalogData(child, visited);
  return Object.freeze(value);
}
