import { create, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ProviderDisplayOrderSchema, type ProviderDisplayOrderEntry } from "@joko/contracts";
import { RevisionConflictError, type OperationalStore } from "@joko/store";
import { z } from "zod";
import { checkSetupSettingsSize } from "./setup-settings-limits.js";

type Entry = Pick<ProviderDisplayOrderEntry, "backendId" | "providerId">;
const settingKey = "settings.provider_display_order";
const routeId = z.string().min(1).max(256).refine(value => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value));
const route = z.object({ backendId: routeId, providerId: routeId });
const entries = z.array(route).max(4096);
const stored = z.object({ format: z.literal(1), entries });
const key = (entry: Entry) => JSON.stringify([entry.backendId, entry.providerId]);

export function readProviderDisplayOrder(store: OperationalStore) {
  const row = store.findSetting<unknown>("service", "orchestrator", settingKey);
  if (!row) return { entries: [] as Entry[], revision: 0n };
  const value = stored.safeParse(row.value);
  if (!value.success || new Set(value.data.entries.map(key)).size !== value.data.entries.length) {
    throw new ConnectError("The saved Provider display order is invalid.", Code.DataLoss);
  }
  return { entries: value.data.entries, revision: row.revision };
}

function requestedEntries(input: readonly Entry[]) {
  const parsed = entries.safeParse(input);
  if (!parsed.success || !parsed.data.length || new Set(parsed.data.map(key)).size !== parsed.data.length) {
    throw new ConnectError("Choose a bounded list of distinct Backend and Provider identities.", Code.InvalidArgument);
  }
  return parsed.data;
}

export function setProviderDisplayOrder(store: OperationalStore, input: readonly Entry[], expectedRevision: bigint,
  appendOnly: boolean, assertCatalogMember: (backendId: string, providerId: string) => void) {
  const current = readProviderDisplayOrder(store);
  if (current.revision !== expectedRevision) throw new RevisionConflictError("Provider display order", settingKey, expectedRevision, current.revision);
  const requested = requestedEntries(input);
  for (const entry of requested) assertCatalogMember(entry.backendId, entry.providerId);
  const saved = new Set(current.entries.map(key));
  const expanded = [...current.entries, ...requested.filter(entry => !saved.has(key(entry)))];
  if (expanded.length > 4096) throw new ConnectError("Too many Providers are saved in the display order.", Code.ResourceExhausted);
  const visible = new Set(requested.map(key));
  let position = 0;
  const next = appendOnly ? expanded : expanded.map(entry => visible.has(key(entry)) ? requested[position++]! : entry);
  if (next.length !== current.entries.length || next.some((entry, index) => key(entry) !== key(current.entries[index]!))) {
    store.setSetting("service", "orchestrator", settingKey, { format: 1, entries: next });
  }
}

export function portableProviderDisplayOrder(store: OperationalStore) {
  const order = create(ProviderDisplayOrderSchema, { entries: readProviderDisplayOrder(store).entries });
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(ProviderDisplayOrderSchema, order)));
  return order;
}

export function applyProviderDisplayOrder(store: OperationalStore, input: readonly Entry[]) {
  const value = requestedEntries(input);
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(ProviderDisplayOrderSchema, create(ProviderDisplayOrderSchema, { entries: value }))));
  if (readProviderDisplayOrder(store).entries.length) return { appliedFields: 0, retainedFields: 1 };
  // Historical slots are display data. Only the destination's live catalog can supply a routable Provider.
  store.setSetting("service", "orchestrator", settingKey, { format: 1, entries: value });
  return { appliedFields: 1, retainedFields: 0 };
}
