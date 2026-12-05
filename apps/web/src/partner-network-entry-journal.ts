import type { PartnerNetworkOutboxStorage } from "@joko/contracts";
import { withLocalReceiptLock } from "./local-state.js";
import { randomUuid, sha256Hex } from "./web-crypto.js";

interface EntryReceipt { readonly format: 1; readonly operationId: string; readonly confirmed: boolean; }

/** Only the input digest and operation identity survive; invitation secrets stay out of browser storage. */
export class PartnerNetworkEntryJournal {
  constructor(readonly storage: PartnerNetworkOutboxStorage, readonly owner: string) {}
  async #keys(body: string): Promise<{ current: string; legacy: string }> {
    const bytes = new TextEncoder().encode(JSON.stringify([this.owner, body]));
    const digest = await sha256Hex(bytes.buffer);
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
    return withLocalReceiptLock(window, key, async () => {
      const row = await this.#read(key);
      const pending = row ?? await this.#read(legacy);
      if (pending && !pending.confirmed) {
        if (!row) await this.#save(key, pending);
        return pending.operationId;
      }
      const operationId = randomUuid();
      await this.#save(key, { format: 1, operationId, confirmed: false });
      return operationId;
    });
  }
  async confirm(body: string, id: string): Promise<void> {
    const { current: key, legacy } = await this.#keys(body);
    await withLocalReceiptLock(window, key, async () => {
      const row = await this.#read(key) ?? await this.#read(legacy);
      if (!row) throw new Error("The original group entry identity changed.");
      if (row.operationId !== id || row.confirmed) return;
      await this.#save(key, { ...row, confirmed: true });
    });
  }
}
