import type { OperationalStore } from "@joko/store";

export function persistedLocale(store: OperationalStore): string {
  const value = store.findSetting<unknown>("service", "orchestrator", "settings.appearance")?.value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const locale = (value as Record<string, unknown>)["locale"];
    if (typeof locale === "string" && locale.trim() !== "") return locale;
  }
  return "en";
}
