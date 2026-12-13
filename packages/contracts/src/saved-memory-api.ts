import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  BrowseSavedMemoryRequestSchema, BrowseSavedMemoryResponse, ChangeSavedMemoryRequestSchema, ChangeSavedMemoryResponse,
  ListSavedMemoryScopesResponse, SavedMemoryScope, SavedMemoryEntry
} from "./gen/joko/v1/settings_pb.js";

interface SavedMemoryRpc {
  listSavedMemoryScopes(request: {}, options: { signal: AbortSignal }): Promise<ListSavedMemoryScopesResponse>;
  browseSavedMemory(request: MessageInitShape<typeof BrowseSavedMemoryRequestSchema>, options: { signal: AbortSignal }): Promise<BrowseSavedMemoryResponse>;
  changeSavedMemory(request: MessageInitShape<typeof ChangeSavedMemoryRequestSchema>, options: { signal: AbortSignal }): Promise<ChangeSavedMemoryResponse>;
}

export function createSavedMemoryApi(client: SavedMemoryRpc, assertCurrent: (signal: AbortSignal) => void) {
  function checkScope(actual: SavedMemoryScope | undefined, requested: SavedMemoryScope) {
    if (!actual || actual.targetId !== requested.targetId || actual.targetRevision !== requested.targetRevision)
      throw new Error("The project changed. Reload its saved memories.");
  }
  return {
    async scopes(signal: AbortSignal) {
      assertCurrent(signal);
      const { scopes } = await client.listSavedMemoryScopes({}, { signal });
      assertCurrent(signal);
      return scopes;
    },
    async browse(scope: SavedMemoryScope, selection: { case: "query" | "entryId"; value: string }, signal: AbortSignal) {
      assertCurrent(signal);
      const result = await client.browseSavedMemory({ scope, selection }, { signal });
      assertCurrent(signal);
      checkScope(result.scope, scope);
      if (selection.case === "entryId" && (result.entries.length !== 1 || result.entries[0]!.entryId !== selection.value || result.entries[0]!.body === undefined))
        throw new Error("The selected saved memory is unavailable.");
      return result.entries;
    },
    async change(scope: SavedMemoryScope, original: SavedMemoryEntry, edit: { title: string; body: string } | undefined, signal: AbortSignal) {
      assertCurrent(signal);
      const result = await client.changeSavedMemory({ scope, entryId: original.entryId, expectedRevision: original.revision,
        change: edit ? { case: "edit", value: edit } : { case: "deleteEntry", value: true } }, { signal });
      assertCurrent(signal);
      checkScope(result.scope, scope);
      if (result.entryId !== original.entryId || (edit && (result.updated?.entryId !== original.entryId || result.updated.kind !== original.kind || result.updated.body === undefined))
        || !edit && result.updated !== undefined)
        throw new Error("The memory change could not be confirmed.");
      return result.updated;
    }
  };
}
export type SavedMemoryApi = ReturnType<typeof createSavedMemoryApi>;
