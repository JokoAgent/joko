import type { OperationalStore } from "@joko/store";
import { silentStopAutoResumeFilename } from "./silent-stop-auto-resume-settings.js";
import { SetupProfileFile } from "./setup-profile-file.js";

function override(raw: Record<string, unknown>) {
  return Object.hasOwn(raw, "enabled") ? (typeof raw["enabled"] === "boolean" ? raw["enabled"] : true) : undefined;
}

export class SetupSilentStopAutoResume {
  readonly #file: SetupProfileFile;
  constructor(dataDirectory: string, store: OperationalStore) {
    this.#file = new SetupProfileFile(dataDirectory, silentStopAutoResumeFilename, store);
  }
  overrides(): { enabled?: boolean } {
    const enabled = override(this.#file.read());
    return enabled === undefined ? {} : { enabled };
  }
  apply(operationId: string, enabled: boolean) {
    return this.#file.apply(operationId, fields => override(fields) === undefined ? { enabled } : undefined);
  }
  recover() { this.#file.recover(); }
}
