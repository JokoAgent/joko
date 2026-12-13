import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import type { MakerMemoryController } from "./maker-memory.js";
import { partnerMemoryDescription } from "./partner-memory.js";
import { ordinaryMemoryTarget, type RepositoryMemoryScope } from "./memory-projects.js";

const curated = ["user", "feedback", "project", "reference"] as const;
interface Entry {
  id: string; kind: string; slug: string; title: string; description: string; body: string; revision: bigint; updatedAt: number;
}

function wire(entry: Entry, includeBody: boolean) {
  return create(contract.SavedMemoryEntrySchema, { entryId: entry.id, kind: entry.kind, title: entry.title,
    description: entry.description, revision: entry.revision, updatedAt: timestampFromMs(entry.updatedAt), ...(includeBody && { body: entry.body }) });
}

/** Owner settings read the same curated entries as the managed memory tools. */
export class SavedMemory {
  constructor(private readonly store: OperationalStore, private readonly memory: MakerMemoryController) {}

  async scopes(assertOwner?: () => void, signal?: AbortSignal): Promise<contract.SavedMemoryScope[]> {
    const projects = await this.memory.projectDirectory(true, undefined, signal);
    signal?.throwIfAborted(); assertOwner?.();
    return [create(contract.SavedMemoryScopeSchema, { count: this.memory.personal.list().length }), ...projects
      .map(({ target, count }) => create(contract.SavedMemoryScopeSchema, { targetId: target.descriptor.id, displayName: target.descriptor.displayName,
        targetRevision: target.revision, projectPath: target.descriptor.workspaceRoot, count }))];
  }

  #scope(scope?: contract.SavedMemoryScope) {
    if (!scope) throw new ConnectError("Choose a memory scope.", Code.InvalidArgument);
    if (scope.targetId === undefined && scope.targetRevision === 0n) return undefined;
    const target = scope.targetId && this.store.findTarget(scope.targetId);
    if (!target || !ordinaryMemoryTarget(target)) throw new ConnectError("Project memory is unavailable.", Code.NotFound);
    if (scope.targetRevision !== target.revision) throw new ConnectError("The project changed. Reload its memory.", Code.Aborted);
    return target.descriptor.id;
  }

  #entries(targetId?: string, repository?: RepositoryMemoryScope): Entry[] {
    if (targetId !== undefined) return curated.flatMap(kind => this.memory.list(targetId, kind, repository));
    const revision = this.memory.personal.revision;
    return this.memory.personal.list().map(entry => ({ ...entry, revision }));
  }

  async browse(request: contract.BrowseSavedMemoryRequest, assertOwner?: () => void, signal?: AbortSignal) {
    const targetId = this.#scope(request.scope), selection = request.selection;
    const repository = targetId === undefined ? undefined
      : await this.memory.repositoryScope(targetId, selection.case === "entryId" ? "memory_read" : "memory_list", true, signal);
    signal?.throwIfAborted(); assertOwner?.();
    const entries = this.#entries(this.#scope(request.scope), repository);
    if (selection.case === "entryId") {
      const entry = entries.find(item => item.id === selection.value);
      if (!entry) throw new ConnectError("Memory entry no longer exists in this scope.", Code.NotFound);
      return { scope: request.scope, entries: [wire(entry, true)] };
    }
    if (selection.case !== "query" || selection.value.length > 200) throw new ConnectError("Invalid memory query.", Code.InvalidArgument);
    const query = selection.value.trim().toLowerCase();
    return { scope: request.scope, entries: entries.filter(entry => !query ||
      [entry.title, entry.description, entry.body].some(field => field.toLowerCase().includes(query))).map(entry => wire(entry, false)) };
  }

  async change(request: contract.ChangeSavedMemoryRequest, assertOwner?: () => void, signal?: AbortSignal) {
    const original = this.#scope(request.scope);
    const repository = original === undefined ? undefined : await this.memory.repositoryScope(original,
      request.change.case === "deleteEntry" ? "memory_delete" : "memory_write", true, signal);
    signal?.throwIfAborted(); assertOwner?.(); repository?.assertCurrent();
    const result = this.store.transaction(store => {
      const targetId = this.#scope(request.scope);
      const entry = this.#entries(targetId, repository).find(item => item.id === request.entryId);
      if (!entry) throw new ConnectError("Memory entry no longer exists in this scope.", Code.NotFound);
      if (request.expectedRevision !== entry.revision) throw new ConnectError("Memory entry changed. Reload before saving.", Code.Aborted);
      const result = { scope: request.scope, entryId: entry.id };
      if (request.change.case === "deleteEntry" && request.change.value) {
        if (targetId === undefined) this.memory.personal.delete(entry.id);
        else this.memory.delete(targetId, entry.id, repository);
        return result;
      }
      if (request.change.case !== "edit") throw new ConnectError("Choose a memory edit.", Code.InvalidArgument);
      const { title, body } = request.change.value;
      if (title === entry.title && body === entry.body) return { ...result, updated: wire(entry, true) };
      const kind = curated.find(value => value === entry.kind);
      if (!kind) throw new ConnectError("Only curated entries can be edited.", Code.InvalidArgument);
      const description = entry.body === body ? entry.description : partnerMemoryDescription(body) || title;
      const fields = { title, body, description, kind, mode: "update" as const };
      const saved = targetId === undefined
        ? { ...this.memory.personal.write({ ...fields, name: entry.slug }), revision: this.memory.personal.revision }
        : store.putMakerMemoryEntry({ ...fields, targetId: this.memory.read(targetId, entry.id, repository).targetId,
          slug: entry.slug, repositoryKey: store.makerMemoryRepositoryKey(entry.id) });
      return { ...result, updated: wire(saved, true) };
    });
    this.memory.requestEntriesRefresh();
    return result;
  }
}
