import { protoPartnerAvatar, type PartnerAvatarChoice } from "./partner-avatar-input.js";
import { partnerAvatarAvailable } from "./partner-portrait.js";
import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  PartnerImportCategory, PartnerImportCheckStatus, PartnerImportSourceKind, PartnerImportStatus,
  type PartnerImportEntry, type PartnerImportSource, type PartnerImportPreviewPage, type PartnerImportSelection,
  type PartnerImportResult, type ListPartnerImportSourcesResponse, type PreviewPartnerImportResponse,
  type ReadPartnerImportPreviewResponse, type StartPartnerImportResponse, type GetPartnerImportStatusResponse, type RetryPartnerImportResponse,
  type StartPartnerImportRequestSchema,
  type RegisterGrokBotExportRequestSchema, type RegisterGrokBotExportResponse,
  type PartnerPackageEntry, type ListPartnerPackagesResponse, type InvitePartnerPackageResponse,
} from "./gen/joko/v1/partner_import_pb.js";

export interface PartnerImportPreview extends Omit<PartnerImportPreviewPage, "entries" | "nextOffset"> { readonly entries: readonly PartnerImportEntry[]; }
export const GROK_BOT_EXPORT_CHUNK_BYTES = 512 * 1024;
export function grokBotExportByteLimit(zip: boolean): number { return (zip ? 32 : 16) * 1024 * 1024; }

export interface PartnerImportApi {
  readonly ownerKey: string;
  readonly grokBotExportPrompt?: string;
  newRequestId(): string;
  sources(signal: AbortSignal, grokBotExportLocale?: string): Promise<readonly PartnerImportSource[]>;
  registerGrokBotExport?(bytes: Uint8Array, zip: boolean, signal: AbortSignal): Promise<readonly PartnerImportSource[]>;
  preview(sourceId: string, signal: AbortSignal): Promise<PartnerImportPreview>;
  start(selection: MessageInitShape<typeof StartPartnerImportRequestSchema>["selection"], signal: AbortSignal): Promise<PartnerImportResult>;
  status(requestId: string, signal: AbortSignal): Promise<PartnerImportResult | undefined>;
  retry(requestId: string, resumeSetup: boolean, signal: AbortSignal): Promise<PartnerImportResult>;
  packages?(locale: string, signal: AbortSignal): Promise<readonly PartnerPackageEntry[]>;
  invitePackage?(entry: Pick<PartnerPackageEntry, "packageId" | "packageVersion" | "packageHash">, locale: string, signal: AbortSignal): Promise<PartnerImportResult>;
}
interface ImportRpc {
  listPartnerPackages?(request: { locale: string }, options: { signal: AbortSignal }): Promise<ListPartnerPackagesResponse>;
  invitePartnerPackage?(request: { packageId: string; packageVersion: string; packageHash: string; locale: string; controllerId: string }, options: { signal: AbortSignal }): Promise<InvitePartnerPackageResponse>;
  listPartnerImportSources(request: { controllerId: string; includeGrokBot: boolean; grokBotExportLocale?: string }, options: { signal: AbortSignal }): Promise<ListPartnerImportSourcesResponse>;
  registerGrokBotExport(request: MessageInitShape<typeof RegisterGrokBotExportRequestSchema>, options: { signal: AbortSignal }): Promise<RegisterGrokBotExportResponse>;
  previewPartnerImport(request: { sourceId: string; controllerId: string }, options: { signal: AbortSignal }): Promise<PreviewPartnerImportResponse>;
  readPartnerImportPreview(request: { previewId: string; offset: number; controllerId: string }, options: { signal: AbortSignal }): Promise<ReadPartnerImportPreviewResponse>;
  startPartnerImport(request: MessageInitShape<typeof StartPartnerImportRequestSchema>, options: { signal: AbortSignal }): Promise<StartPartnerImportResponse>;
  getPartnerImportStatus(request: { requestId: string }, options: { signal: AbortSignal }): Promise<GetPartnerImportStatusResponse>;
  retryPartnerImport(request: { requestId: string; resumeSetup: boolean }, options: { signal: AbortSignal }): Promise<RetryPartnerImportResponse>;
}
/** Every platform shares the same generated RPC boundary and immutable full-preview selection. */
export function createPartnerImportApi(options: { rpc: ImportRpc; ownerKey: string; controllerId: string; assertCurrent(): void; newRequestId(): string }): PartnerImportApi {
  const { rpc, controllerId } = options;
  let grokBotExportPrompt: string | undefined;
  const invoke = async <T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted(); options.assertCurrent(); const result = await action(); signal.throwIfAborted(); options.assertCurrent(); return result;
  };
  const result = (value: PartnerImportResult | undefined, requestId?: string) => {
    if (!value || !value.requestId || requestId && value.requestId !== requestId || !value.partnerId || value.status === PartnerImportStatus.UNSPECIFIED
      || new Set(value.savedEntryIds).size !== value.savedEntryIds.length || value.checks.some(check => !check.entryId || check.status === PartnerImportCheckStatus.UNSPECIFIED
        || check.progress && check.progress.saved > check.progress.total)) throw new Error("Import receipt owner is invalid."); return value;
  };
  return {
    ownerKey: options.ownerKey, newRequestId: options.newRequestId,
    get grokBotExportPrompt() { return grokBotExportPrompt; },
    packages: (locale, signal) => invoke(signal, async () => {
      if (!rpc.listPartnerPackages) throw new Error("Partner discovery is unavailable.");
      const entries = (await rpc.listPartnerPackages({ locale }, { signal })).entries;
      if (new Set(entries.map(entry => entry.packageId)).size !== entries.length || entries.some(entry => !entry.packageId || !entry.packageVersion || !/^[a-f0-9]{64}$/.test(entry.packageHash))) throw new Error("Partner discovery catalog is invalid.");
      return entries;
    }),
    invitePackage: (entry, locale, signal) => invoke(signal, async () => {
      if (!rpc.invitePartnerPackage) throw new Error("Partner discovery is unavailable.");
      return result((await rpc.invitePartnerPackage({ packageId: entry.packageId, packageVersion: entry.packageVersion, packageHash: entry.packageHash, locale, controllerId }, { signal })).result);
    }),
    sources: (signal, grokBotExportLocale) => invoke(signal, async () => {
      const response = await rpc.listPartnerImportSources({ controllerId, includeGrokBot: true, grokBotExportLocale }, { signal });
      const { sources } = response;
      if (sources.some(source => !source.id || source.kind === 0) || new Set(sources.map(source => source.id)).size !== sources.length) throw new Error("Import source catalog is invalid.");
      signal.throwIfAborted(); options.assertCurrent();
      grokBotExportPrompt = response.grokBotExportPrompt;
      return sources;
    }),
    registerGrokBotExport: (bytes, zip, signal) => invoke(signal, async () => {
      const totalBytes = bytes.byteLength;
      if (!totalBytes) throw new Error("SOURCE_EXPORT_INVALID");
      if (totalBytes > grokBotExportByteLimit(zip)) throw new Error("SOURCE_FILE_TOO_LARGE");
      const uploadId = options.newRequestId();
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(uploadId)) throw new Error("INVALID_SELECTION");
      for (let offset = 0; offset < totalBytes; offset += GROK_BOT_EXPORT_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + GROK_BOT_EXPORT_CHUNK_BYTES);
        const reply = await invoke(signal, () => rpc.registerGrokBotExport({ controllerId, uploadId, totalBytes, offset, chunk, zip }, { signal }));
        const nextOffset = offset + chunk.byteLength;
        if (reply.uploadId !== uploadId || reply.nextOffset !== nextOffset) throw new Error("SOURCE_CHANGED");
        if (nextOffset === totalBytes) {
          if (!reply.sources.length || reply.sources.length > 64 || new Set(reply.sources.map(source => source.id)).size !== reply.sources.length ||
            reply.sources.some(source => !source.id || !source.name.trim() || source.kind !== PartnerImportSourceKind.GROK_BOT)) throw new Error("SOURCE_EXPORT_INVALID");
          return reply.sources;
        }
        if (reply.sources.length) throw new Error("SOURCE_EXPORT_INVALID");
      }
      throw new Error("SOURCE_EXPORT_INVALID");
    }),
    preview: (sourceId, signal) => invoke(signal, async () => {
      const first = (await rpc.previewPartnerImport({ sourceId, controllerId }, { signal })).preview;
      if (!first || first.source?.id !== sourceId || !first.id) throw new Error("Import preview owner is invalid.");
      const avatar = first.avatar?.value;
      if (!avatar?.value || avatar.case === "presetId" && !partnerAvatarAvailable(avatar.value)) throw new Error("Invalid import portrait.");
      const entries: PartnerImportEntry[] = []; const ids = new Set<string>(); let page = first; let offset = 0;
      for (;;) {
        options.assertCurrent(); signal.throwIfAborted();
        if (page.avatar?.value.case !== avatar.case || page.avatar.value.value !== avatar.value || page.name !== first.name
          || page.id !== first.id || page.source?.id !== sourceId || page.source.kind !== first.source.kind || page.total !== first.total || page.entries.length > 20
          || page.entries.some((entry, index) => !entry.id || ids.has(entry.id) || entry.index !== offset + index || entry.category === PartnerImportCategory.UNSPECIFIED)) throw new Error("Import preview changed during reading.");
        for (const entry of page.entries) { if (ids.has(entry.id)) throw new Error("Import preview repeats an entry."); ids.add(entry.id); entries.push(entry); }
        offset += page.entries.length;
        if (page.nextOffset === undefined) break;
        if (!page.entries.length || page.nextOffset !== offset || offset >= first.total) throw new Error("Import preview pagination is invalid.");
        page = (await rpc.readPartnerImportPreview({ previewId: first.id, offset, controllerId }, { signal })).preview!;
        if (!page) throw new Error("Import preview is unavailable.");
      }
      if (entries.length !== first.total) throw new Error("Import preview is incomplete.");
      const { nextOffset: _next, ...metadata } = first; return { ...metadata, entries };
    }),
    start: (selection, signal) => invoke(signal, async () => result((await rpc.startPartnerImport({ selection, controllerId }, { signal })).result, selection?.requestId)),
    status: (requestId, signal) => invoke(signal, async () => { const value = (await rpc.getPartnerImportStatus({ requestId }, { signal })).result; return value ? result(value, requestId) : undefined; }),
    retry: (requestId, resumeSetup, signal) => invoke(signal, async () => result((await rpc.retryPartnerImport({ requestId, resumeSetup }, { signal })).result, requestId)),
  };
}

export function defaultImportSelection(entries: readonly PartnerImportEntry[]): ReadonlySet<string> {
  return new Set(entries.filter(entry => entry.selected && !entry.exclusiveWith.length).map(entry => entry.id));
}
export function toggleImportEntry(entries: readonly PartnerImportEntry[], current: ReadonlySet<string>, entryId: string, enabled: boolean): ReadonlySet<string> {
  const item = entries.find(entry => entry.id === entryId); if (!item) throw new Error("Import entry is unavailable.");
  const selected = new Set(current);
  if (!enabled) { selected.delete(entryId); return selected; }
  for (const other of entries) if (item.exclusiveWith.includes(other.id) || other.exclusiveWith.includes(item.id)) selected.delete(other.id);
  selected.add(entryId); return selected;
}

export function areImportEntriesSelected(entries: readonly PartnerImportEntry[], selected: ReadonlySet<string>): boolean {
  const selectedHere = new Set(entries.filter(entry => selected.has(entry.id)).map(entry => entry.id));
  const covered = new Set(selectedHere);
  for (const entry of entries) {
    if (!selectedHere.has(entry.id)) continue;
    for (const other of entry.exclusiveWith) covered.add(other);
  }
  return entries.every(entry => covered.has(entry.id) || entry.exclusiveWith.some(id => selectedHere.has(id)));
}

export function toggleImportEntries(entries: readonly PartnerImportEntry[], current: ReadonlySet<string>, ids: readonly string[], enabled: boolean): ReadonlySet<string> {
  if (ids.length === 1) return toggleImportEntry(entries, current, ids[0]!, enabled);
  if (ids.length === 0) return current;
  const requested = new Set(ids);
  const known = new Set(entries.map(entry => entry.id));
  if ([...requested].some(id => !known.has(id))) throw new Error("Import entry is unavailable.");
  const selected = new Set(current);
  if (!enabled) {
    for (const id of requested) selected.delete(id);
    return selected;
  }
  // Bulk selection leaves any conflicting credentials to the user's explicit choice.
  const blocked = new Set<string>();
  for (const entry of entries) {
    const activeOrRequested = current.has(entry.id) || requested.has(entry.id);
    for (const other of entry.exclusiveWith) {
      if (activeOrRequested) blocked.add(other);
      if (current.has(other) || requested.has(other)) blocked.add(entry.id);
    }
  }
  for (const id of requested) if (!blocked.has(id)) selected.add(id);
  return selected;
}

export function importSelectionRanges(entries: readonly PartnerImportEntry[], selected: ReadonlySet<string>): Array<{ first: number; last: number }> {
  const indexes = entries.filter(entry => selected.has(entry.id)).map(entry => entry.index).sort((a, b) => a - b);
  if (indexes.length !== selected.size) throw new Error("Import selection changed.");
  const ranges: Array<{ first: number; last: number }> = [];
  for (const index of indexes) { const previous = ranges.at(-1); if (previous && previous.last + 1 === index) previous.last = index; else ranges.push({ first: index, last: index }); } return ranges;
}
export function importSelectionInput(preview: PartnerImportPreview, selected: ReadonlySet<string>, fields: { requestId: string; name: string; takeover: boolean; takeoverBots?: boolean; deferSetup: boolean; avatar?: PartnerAvatarChoice }): Omit<PartnerImportSelection, "$typeName"> {
  if (typeof fields.avatar === "string" && !partnerAvatarAvailable(fields.avatar)) {
    throw new Error("INVALID_SELECTION");
  }
  if (!fields.name.trim() || fields.name.length > 200) throw new Error("IMPORT_NAME_REQUIRED");
  const grok = preview.source?.kind === PartnerImportSourceKind.GROK_BOT;
  return { ...fields, avatar: fields.avatar === undefined ? preview.avatar : protoPartnerAvatar(fields.avatar), takeover: !grok && fields.takeover, takeoverBots: !grok && fields.takeoverBots === true, previewId: preview.id, entryIds: [],
    entryRanges: importSelectionRanges(preview.entries, selected).map(range => ({ $typeName: "joko.v1.PartnerImportEntryRange", ...range })) };
}
