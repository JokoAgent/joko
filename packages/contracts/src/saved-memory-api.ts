import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { MemorySearchProvidersSchema } from "./gen/joko/v1/settings_pb.js";
import { savedMemoryDraftKey, type MemoryDrafts } from "./memory-drafts.js";
import type {
  MemorySearchProvider, MemorySearchProviders, SetMemorySearchProviderRequestSchema,
  BrowseSavedMemoryRequestSchema, BrowseSavedMemoryResponse, ChangeSavedMemoryRequestSchema, ChangeSavedMemoryResponse,
  ListSavedMemoryScopesResponse, SavedMemoryScope, SavedMemoryEntry, SavedMemoryRead, ListSavedMemoryReadsResponse
} from "./gen/joko/v1/settings_pb.js";

type ProviderList = Pick<MemorySearchProviders, "sessionId" | "runtimeGeneration" | "revision" | "providers">;

interface SavedMemoryRpc {
  getMemorySearchProviders?(request: MemorySearchTask, options: { signal: AbortSignal }): Promise<ProviderList>;
  setMemorySearchProvider?(request: MessageInitShape<typeof SetMemorySearchProviderRequestSchema>, options: { signal: AbortSignal }): Promise<ProviderList>;
  listSavedMemoryReads(request: { sessionId: string; runIds: string[] }, options: { signal: AbortSignal }): Promise<ListSavedMemoryReadsResponse>;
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
    async searchProviders(task: MemorySearchTask, signal: AbortSignal, change?: { revision: bigint; source: MemorySearchProvider }) {
      assertCurrent(signal);
      if (!client.getMemorySearchProviders || !client.setMemorySearchProvider) throw new Error("Memory search providers are unavailable.");
      const state = change ? await client.setMemorySearchProvider({ ...task, expectedRevision: change.revision,
        extensionId: change.source.extensionId, installationId: change.source.installationId, enabled: !change.source.enabled }, { signal })
        : await client.getMemorySearchProviders(task, { signal });
      assertCurrent(signal);
      if (state.sessionId !== task.sessionId || state.runtimeGeneration !== task.runtimeGeneration
        || change && (state.revision <= change.revision || !state.providers.some(item => item.extensionId === change.source.extensionId
          && item.installationId === change.source.installationId && item.enabled !== change.source.enabled)))
        throw new Error("The original task memory selection could not be verified.");
      return create(MemorySearchProvidersSchema, state);
    },
    async reads(sessionId: string, runIds: readonly string[], signal: AbortSignal) {
      const byRun = new Map<string, SavedMemoryRead[]>();
      const unique = [...new Set(runIds)];
      for (let offset = 0; offset < unique.length; offset += 128) {
        assertCurrent(signal);
        const batch = unique.slice(offset, offset + 128);
        const result = await client.listSavedMemoryReads({ sessionId, runIds: batch }, { signal });
        assertCurrent(signal);
        if (result.sessionId !== sessionId) throw new Error("The memory reader changed.");
        for (const read of result.reads) {
          if (!batch.includes(read.runId) || !read.entryId || !read.title || !read.scope
            || (read.scope.targetId === undefined ? read.scope.targetRevision !== 0n : !read.scope.targetId || read.scope.targetRevision <= 0n)) continue;
          const rows = byRun.get(read.runId) ?? [];
          if (!rows.some(row => row.entryId === read.entryId && row.scope?.targetId === read.scope?.targetId)) rows.push(read);
          byRun.set(read.runId, rows);
        }
      }
      return byRun;
    },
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
type Api = ReturnType<typeof createSavedMemoryApi>;
export type SavedMemoryApi = Omit<Api, "reads" | "searchProviders"> & Partial<Pick<Api, "reads" | "searchProviders">>
  & { readonly drafts?: MemoryDrafts };

export type MemorySearchTask = { sessionId: string; runtimeGeneration: bigint };
export type MemorySearchSelection = {
  state?: MemorySearchProviders;
  pending: boolean;
  failed: boolean;
  request(source?: MemorySearchProvider): void;
};

/** Mount for one connection and task generation. A lost write reply requires a fresh read, never another toggle. */
export function watchMemorySearchSelection(api: SavedMemoryApi, task: MemorySearchTask, update: (next: MemorySearchSelection) => void) {
  const abort = new AbortController();
  let state: MemorySearchProviders | undefined, pending = false;
  const request = async (source?: MemorySearchProvider) => {
    if (abort.signal.aborted || pending || source && !state?.providers.includes(source)) return;
    pending = true;
    update({ ...(state ? { state } : {}), pending, failed: false, request });
    try {
      state = await api.searchProviders?.(task, abort.signal, source && state ? { source, revision: state.revision } : undefined);
    } catch { state = undefined; }
    pending = false;
    if (!abort.signal.aborted) update({ ...(state ? { state } : {}), pending, failed: !state, request });
  };
  void request();
  return () => abort.abort();
}

export function memorySearchLabels(zh: boolean) {
  return zh ? {
    title: "记忆搜索插件", description: "所选插件会收到本任务中未限定范围的记忆搜索词，可向模型补充结果。不会发送本地记忆内容。",
    failed: "无法确认插件设置，请重新读取。", reload: "重新读取", empty: "此任务没有可用的记忆搜索插件。", pending: "正在读取插件设置…"
  } : {
    title: "Memory search plugins", description: "Selected plugins receive search terms for unscoped memory searches in this task and can supply results to the model. Local memory contents stay private.",
    failed: "Could not confirm the plugin settings. Reload to check.", reload: "Reload", empty: "No memory search plugins are available for this task.", pending: "Checking plugin settings…"
  };
}

export function sameSavedMemoryRead(a: SavedMemoryRead, b: SavedMemoryRead): boolean {
  return !!a.scope && !!b.scope && a.runId === b.runId && a.entryId === b.entryId
    && a.scope.targetId === b.scope.targetId && a.scope.targetRevision === b.scope.targetRevision;
}

/** Recheck the turn before opening its original entry. An identical title is not an identity. */
export async function openSavedMemoryRead(api: SavedMemoryApi, sessionId: string, read: SavedMemoryRead, signal: AbortSignal) {
  if (read.scope && api.drafts) await api.drafts.beforeOpen(savedMemoryDraftKey(read.scope, read.entryId), signal);
  const rows = await api.reads?.(sessionId, [read.runId], signal);
  const current = rows?.get(read.runId)?.find(row => sameSavedMemoryRead(row, read));
  if (!current?.scope) throw new Error("The memory is no longer available for this turn.");
  const [detail] = await api.browse(current.scope, { case: "entryId", value: current.entryId }, signal);
  if (!detail || detail.entryId !== current.entryId || detail.body === undefined) throw new Error("The selected saved memory is unavailable.");
  return { scope: current.scope, detail };
}

export function memoryReadLabel(count: number, zh: boolean): string {
  if (zh) return `读取了 ${count} 条记忆`;
  return count === 1 ? "Read 1 memory" : `Read ${count} memories`;
}
