import type { MobilePlainStorageDriver } from "./connection-storage";

export type MobileGlanceSection = "active" | "channels" | "snoozed" | "archived" | "outputs";
type Driver = Pick<MobilePlainStorageDriver, "getItem" | "setItem">;
type Preference = { readonly expanded: boolean; readonly failure?: "read" | "write" };

class Section {
  readonly #listeners = new Set<() => void>();
  #state: Preference = { expanded: false };
  #reading?: Promise<void>;
  #loaded = false;
  #writes = Promise.resolve();

  constructor(private readonly key: string, private readonly storage?: Driver) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  snapshot = () => this.#state;

  hydrate() {
    if (this.#loaded || !this.storage) return;
    this.#reading ??= this.storage.getItem(this.key).then(raw => {
      if (this.#loaded) return;
      this.#loaded = true;
      this.#publish({ expanded: raw === "expanded" });
    }).catch(() => {
      if (!this.#loaded) this.#publish({ expanded: false, failure: "read" });
    }).finally(() => { this.#reading = undefined; });
    return this.#reading;
  }

  set(expanded: boolean) {
    // A user choice wins over any earlier read, even across a sheet remount.
    this.#loaded = true;
    const value = { expanded };
    this.#publish(value);
    const storage = this.storage;
    if (!storage) return;
    this.#writes = this.#writes.then(() => storage.setItem(this.key, expanded ? "expanded" : "collapsed")).catch(() => {
      if (this.#state === value) this.#publish({ ...value, failure: "write" });
    });
    return this.#writes;
  }

  #publish(value: Preference) {
    this.#state = value;
    for (const listener of this.#listeners) listener();
  }
}

/** Shared across partners of one saved pairing. No task, partner or channel content is stored. */
export class MobilePartnerGlancePreferences {
  readonly #sections = new Map<string, Section>();
  constructor(private readonly storage?: Driver) {}

  section(owner: string, id: MobileGlanceSection) {
    const key = "joko.mobile.partner-glance.v1:" + encodeURIComponent(owner) + ":" + id;
    let section = this.#sections.get(key);
    if (!section) {
      section = new Section(key, this.storage);
      this.#sections.set(key, section);
    }
    return section;
  }
}
