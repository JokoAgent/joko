import { z } from "zod";
import type { OperationalStore } from "@joko/store";

const name = z.string().min(1).max(254);
const identity = z.strictObject({ confirmed: name.optional(), relogin: name.optional() });
type Identity = z.infer<typeof identity>;

/** Identity observations do not change the user's pool configuration revision. */
export class EngineAccountIdentities {
  constructor(private readonly store: OperationalStore, private readonly backendId: string) {}

  read(id: string): Identity {
    return identity.parse(this.store.findSetting("backend", this.backendId, this.key(id))?.value ?? {});
  }

  expectRelogin(id: string, expected: string): void {
    this.store.setSetting("backend", this.backendId, this.key(id), identity.parse({ confirmed: expected, relogin: expected }));
  }

  confirm(id: string, observed: string, keepGuard = false): void {
    const current = this.read(id);
    if (current.relogin && current.relogin.toLowerCase() !== observed.toLowerCase()) return;
    if (current.confirmed === observed && (!current.relogin || keepGuard)) return;
    this.store.setSetting("backend", this.backendId, this.key(id), identity.parse({ confirmed: observed,
      ...(keepGuard && current.relogin ? { relogin: current.relogin } : {}) }));
  }

  remove(id: string): void { this.store.deleteSetting("backend", this.backendId, this.key(id)); }
  private key(id: string): string { return `plugin-acp.public-identity.v1.${id}`; }
}
