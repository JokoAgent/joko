import type { PartnerNetworkOutboxStorage } from "./partner-network-outbox.js";
import { serializeLocalReceipt } from "./local-receipt-lock.js";

interface EntryPlatform {
  digest(value: string): string | Promise<string>;
  newId(): string;
  lock?(key: string, update: () => Promise<void>): Promise<void>;
}

interface EntryReceipt { readonly format: 1; readonly operationId: string; readonly confirmed: boolean; }

/** Only the input digest and operation identity survive; invitation secrets stay out of local storage. */
export class PartnerNetworkEntryJournal {
  constructor(readonly storage: PartnerNetworkOutboxStorage, readonly owner: string, private readonly platform: EntryPlatform) {}
  async #keys(body: string): Promise<{ current: string; legacy: string }> {
    const digest = await this.platform.digest(JSON.stringify([this.owner, body]));
    return { current: `joko.conversation-entry.v1:${encodeURIComponent(this.owner)}:${digest}`, legacy: `joko.conversation-entry.v1:${digest}` };
  }
  async #read(key: string): Promise<EntryReceipt | undefined> {
    const saved = await this.storage.getItem(key);
    if (saved === null) return undefined;
    const row = JSON.parse(saved) as Partial<EntryReceipt> | null;
    if (row?.format !== 1 || typeof row.operationId !== "string" || !/^[A-Za-z0-9-]{1,100}$/u.test(row.operationId)
      || typeof row.confirmed !== "boolean") throw new Error("The original group entry receipt is invalid.");
    return { format: 1, operationId: row.operationId, confirmed: row.confirmed };
  }
  async #save(key: string, row: EntryReceipt): Promise<void> {
    const value = JSON.stringify(row);
    await this.storage.setItem(key, value);
    if (await this.storage.getItem(key) !== value) throw new Error("The group entry identity was not saved.");
  }
  async read(body: string): Promise<string | undefined> {
    const { current, legacy } = await this.#keys(body);
    const row = await this.#read(current) ?? await this.#read(legacy);
    return row?.confirmed ? undefined : row?.operationId;
  }
  async prepare(body: string): Promise<string> {
    const { current: key, legacy } = await this.#keys(body);
    let operationId = "";
    await (this.platform.lock ?? serializeLocalReceipt)(key, async () => {
      const row = await this.#read(key);
      const pending = row ?? await this.#read(legacy);
      if (pending && !pending.confirmed) {
        if (!row) await this.#save(key, pending);
        operationId = pending.operationId;
        return;
      }
      operationId = this.platform.newId();
      await this.#save(key, { format: 1, operationId, confirmed: false });
    });
    return operationId;
  }
  async confirm(body: string, id: string): Promise<void> {
    const { current: key, legacy } = await this.#keys(body);
    await (this.platform.lock ?? serializeLocalReceipt)(key, async () => {
      const row = await this.#read(key) ?? await this.#read(legacy);
      if (!row) throw new Error("The original group entry identity changed.");
      if (row.operationId !== id || row.confirmed) return;
      await this.#save(key, { ...row, confirmed: true });
    });
  }
}
