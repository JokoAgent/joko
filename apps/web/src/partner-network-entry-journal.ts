import { PartnerNetworkEntryJournal as EntryJournal, type PartnerNetworkOutboxStorage } from "@joko/contracts";
import { withLocalReceiptLock } from "./local-state.js";
import { randomUuid, sha256Hex } from "./web-crypto.js";

export class PartnerNetworkEntryJournal extends EntryJournal {
  constructor(storage: PartnerNetworkOutboxStorage, owner: string) {
    super(storage, owner, {
      digest: value => sha256Hex(new TextEncoder().encode(value).buffer),
      newId: randomUuid,
      lock: (key, update) => withLocalReceiptLock(window, key, update)
    });
  }
}
