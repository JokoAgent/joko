import { readFileSync } from "node:fs";
import { join } from "node:path";

const filename = "silent-stop-auto-resume-settings.json";
export { filename as silentStopAutoResumeFilename };

/** Re-read the service profile on each silent stop so a local change applies immediately. */
export function readSilentStopAutoResumeEnabled(dataDirectory: string): boolean {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dataDirectory, filename), "utf8"));
    return typeof raw === "object" && raw !== null && "enabled" in raw && typeof raw.enabled === "boolean" ? raw.enabled : true;
  } catch {
    return true;
  }
}
