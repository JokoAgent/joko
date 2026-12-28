import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { MobilePlainStorageDriver } from "./connection-storage";
import { lazyWallpaperFiles, MobileWallpaperStore, type WallpaperChoice } from "./mobile-wallpaper";
import type { MobilePartnerPrivateState } from "./mobile-partner-private";

export interface PartnerWallpaperOwner {
  readonly profileId: string;
  readonly serverId: string;
  readonly deviceId: string;
}
const prefix = "joko.mobile.partner-wallpaper.v1.";
const maxEntries = 256;
const digest = (id: string) => bytesToHex(sha256(utf8ToBytes(id)));
function scopeFor(owner: PartnerWallpaperOwner, partnerId: string) {
  return digest(owner.profileId) + "." + digest(JSON.stringify([owner.serverId, owner.deviceId, partnerId]));
}

export function privateThreadWallpaperPartner(view: MobilePartnerPrivateState): string | undefined {
  const id = view.selectedPartnerId;
  return view.open && view.status === "ready" && view.detailStatus === "ready" && id && view.selectedThreadId
    && view.detail?.thread.threadId === view.selectedThreadId && view.partners.some(partner => partner.partnerId === id)
    && view.threads.some(thread => thread.threadId === view.selectedThreadId && thread.otherPartnerId === view.detail?.thread.otherPartnerId)
    && view.detail.thread.otherPartnerId !== id
    && (view.detail.thread.firstPartnerId === id || view.detail.thread.secondPartnerId === id) ? id : undefined;
}

export function effectiveWallpaper(app: WallpaperChoice, partner?: WallpaperChoice): WallpaperChoice {
  return !partner || partner.followApp ? app : partner;
}

type Files = ReturnType<typeof import("./mobile-wallpaper-files").partnerWallpaperFiles>;

/** Only the local, authenticated iOS owner can project a partner background. The generation of
 * a connection fences the UI, but reconnecting the same device must restore its own choice. */
export class MobilePartnerWallpapers {
  readonly #stores = new Map<string, MobileWallpaperStore>();
  #writes = Promise.resolve();
  constructor(private readonly storage: MobilePlainStorageDriver, readonly supported: boolean,
    private readonly files: (scope: string) => Promise<Files> = async scope =>
      (await import("./mobile-wallpaper-files")).partnerWallpaperFiles(scope)) {}

  #exclusive(write: () => Promise<void>) {
    const next = this.#writes.then(write);
    this.#writes = next.catch(() => undefined);
    return next;
  }

  get(owner: PartnerWallpaperOwner, partnerId: string): MobileWallpaperStore | undefined {
    if (!this.supported || !partnerId || !owner.profileId || !owner.serverId || !owner.deviceId) return;
    const scope = scopeFor(owner, partnerId);
    const cached = this.#stores.get(scope);
    if (cached) return cached;
    const key = prefix + scope;
    const store = new MobileWallpaperStore({
      getItem: () => this.storage.getItem(key),
      setItem: (_, value) => this.#exclusive(async () => {
        if (!await this.storage.getItem(key)) {
          const keys = await this.storage.getAllKeys?.();
          if (!keys || keys.filter(entry => entry.startsWith(prefix)).length >= maxEntries) {
            throw new Error("Partner wallpaper limit reached");
          }
        }
        await this.storage.setItem(key, value);
      }),
      removeItem: () => this.#exclusive(() => this.storage.removeItem(key)),
    }, true, lazyWallpaperFiles(() => this.files(scope)), true);
    this.#stores.set(scope, store);
    return store;
  }

  async #clear(scope: string) {
    // Drain in-flight imports before discarding their files and committing the removal.
    // Keep the key for retry if the file system is temporarily unavailable.
    const store = this.#stores.get(scope);
    await store?.retire();
    await this.#exclusive(async () => {
      if (await this.storage.getItem(prefix + scope)) {
        await (await this.files(scope)).clear();
        await this.storage.removeItem(prefix + scope);
      }
      this.#stores.delete(scope);
    });
  }

  async clearPartner(owner: PartnerWallpaperOwner, partnerId: string) {
    if (this.supported && partnerId) await this.#clear(scopeFor(owner, partnerId));
  }

  async clearProfile(profileId: string) {
    if (!this.supported) return;
    const start = digest(profileId) + ".";
    const scopes = new Set([...this.#stores.keys()].filter(scope => scope.startsWith(start)));
    for (const key of await this.storage.getAllKeys?.() ?? []) {
      if (key.startsWith(prefix + start) && /^[a-f0-9]{64}$/.test(key.slice((prefix + start).length))) {
        scopes.add(key.slice(prefix.length));
      }
    }
    await Promise.all([...scopes].map(scope => this.#clear(scope)));
  }
}
