import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExtensionInferenceConcurrencySchema } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";

const SCOPE = "extension-inference-concurrency";

export function inferenceLimit(value: bigint | undefined) {
  if (value === undefined) return undefined;
  if (value < 1n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ConnectError("Choose a positive whole number for plugin concurrency.", Code.InvalidArgument);
  }
  return Number(value);
}

export function readInferenceConcurrency(store: OperationalStore, id: string) {
  const saved = store.findSetting<{ limit?: number }>("service", SCOPE, id);
  const limit = saved?.value.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new ConnectError("Plugin concurrency settings are unreadable.", Code.FailedPrecondition);
  }
  return { revision: saved?.revision ?? 0n, limit };
}

export function inferenceConcurrencyState(store: OperationalStore, extension: ExtensionCatalogDescriptor) {
  if (!extension.installed || extension.owner.kind !== "resource" || !extension.runtime?.text?.oneshot) return;
  const { revision, limit } = readInferenceConcurrency(store, extension.id);
  return create(ExtensionInferenceConcurrencySchema, {
    revision: { value: revision }, extensionRevision: { value: extension.revision },
    limit: limit === undefined ? undefined : BigInt(limit)
  });
}

export function setInferenceConcurrency(store: OperationalStore, extension: ExtensionCatalogDescriptor,
  expectedExtension: bigint, expected: bigint, value: bigint | undefined) {
  const limit = inferenceLimit(value);
  const before = inferenceConcurrencyState(store, extension);
  if (!before) throw new ConnectError("The plugin does not offer host inference.", Code.FailedPrecondition);
  if (before.extensionRevision?.value !== expectedExtension || before.revision?.value !== expected) {
    throw new ConnectError("Plugin concurrency preferences changed. Review them again.", Code.Aborted);
  }
  if (before.limit === value) return before;
  // Retain a revision for resets so a late editor cannot silently recreate the old choice.
  store.setSetting("service", SCOPE, extension.id, limit === undefined ? {} : { limit });
  return inferenceConcurrencyState(store, extension)!;
}
