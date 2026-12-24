import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { MemorySearchProvidersSchema, type SetMemorySearchProviderRequest } from "@joko/contracts";
import { TaskShareStore, type MakerMemoryKind, type OperationalStore } from "@joko/store";

const KEY = "maker-memory.search-providers.v1";
const MAX_CHARS = 32_768;
const MAX_ENTRIES = 50;
type Task = { sessionId: string; runtimeGeneration: bigint };
type Kind = Exclude<MakerMemoryKind, "digest">;
type Query = { sessionId: string; query: string; limit: number; type?: Kind };
type Entry = { id: string; title: string; content: string; type?: Kind };
type Hit = Entry & { sourcePlugin: { id: string; name: string }; truncated?: true };
interface Source {
  extensionId: string;
  name: string;
  installationId: string;
  assertCurrent(): void;
  search(query: Query, signal: AbortSignal, assertCurrent: () => void): Promise<unknown>;
}

function entries(value: unknown, redact: (text: string) => string): Entry[] {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return [];
  let size = 0;
  const ids = new Set<string>(), result: Entry[] = [];
  const text = (s: unknown, max: number): s is string => typeof s === "string" && s.length > 0 && s.length <= max && redact(s) === s;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const { id, title, content, type } = item;
    if (!text(id, 128) || ids.has(id) || !text(title, 256) || !text(content, MAX_CHARS) || (size += content.length) > MAX_CHARS
      || type !== undefined && !["user", "project", "reference", "feedback"].includes(type)) return [];
    ids.add(id);
    result.push({ id, title, content, ...(type === undefined ? {} : { type }) });
  }
  return result;
}

/** An installation grant and project policy are necessary, but only a task owner can select a source. */
export class ExtensionMemorySearch {
  constructor(private readonly store: OperationalStore,
    private readonly target: (sessionId: string, generation: bigint) => string | undefined,
    private readonly sources: (targetId: string) => Source[],
    private readonly redact: (text: string) => string) {}

  #target(task: Task) {
    const targetId = this.target(task.sessionId, task.runtimeGeneration);
    if (!targetId || new TaskShareStore(this.store).list().some(share => share.sessionId === task.sessionId)) return;
    return targetId;
  }

  #selection(sessionId: string) {
    const record = this.store.findSetting<string[]>("session", sessionId, KEY);
    return { selected: record?.value ?? [], revision: record?.revision ?? 0n };
  }

  get({ sessionId, runtimeGeneration }: Task) {
    const targetId = this.#target({ sessionId, runtimeGeneration });
    if (!targetId) return create(MemorySearchProvidersSchema, { sessionId, runtimeGeneration });
    const { selected, revision } = this.#selection(sessionId);
    return create(MemorySearchProvidersSchema, { sessionId, runtimeGeneration, revision,
      providers: this.sources(targetId).map(({ extensionId, installationId, name }) => ({
        extensionId, installationId, name, enabled: selected.includes(installationId)
      })) });
  }

  set(request: SetMemorySearchProviderRequest) {
    return this.store.transaction(store => {
      const current = this.get(request);
      const provider = current.providers.find(p => p.extensionId === request.extensionId && p.installationId === request.installationId);
      if (!provider || current.revision !== request.expectedRevision)
        throw new ConnectError("The task or memory provider changed. Reload the current selection.", Code.Aborted);
      if (provider.enabled !== request.enabled) {
        const ids = this.#selection(request.sessionId).selected.filter(id => id !== request.installationId
          && current.providers.some(p => p.installationId === id));
        if (request.enabled) ids.push(request.installationId);
        store.setSetting("session", request.sessionId, KEY, ids);
      }
      return this.get(request);
    });
  }

  async search(input: Query, generation: number, signal: AbortSignal | undefined, assertOwner: () => void) {
    const task = { sessionId: input.sessionId, runtimeGeneration: BigInt(generation) };
    const { selected, revision } = this.#selection(input.sessionId);
    if (!selected.length || this.redact(input.query) !== input.query) return;
    const targetId = this.#target(task);
    if (!targetId) return;
    const sources = this.sources(targetId);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      assertOwner();
      if (this.#target(task) !== targetId || this.#selection(input.sessionId).revision !== revision)
        throw new Error("The original memory search selection changed.");
    };
    const timeout = AbortSignal.timeout(1_500);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const hits: Hit[] = [], used = new Set<Source>();
    let size = 0, truncated = false;
    for (const id of selected) {
      if (deadline.aborted) break;
      const source = sources.find(item => item.installationId === id);
      if (!source) continue;
      assertCurrent();
      try {
        const guard = () => { assertCurrent(); source.assertCurrent(); };
        guard();
        const raw = await source.search(input, deadline, guard);
        guard();
        if (deadline.aborted) break;
        for (const entry of entries(raw, this.redact)) {
          if (input.type && entry.type && input.type !== entry.type) continue;
          if (hits.length >= MAX_ENTRIES || size >= MAX_CHARS) { truncated = true; break; }
          let content = entry.content.slice(0, MAX_CHARS - size);
          if (content.length < entry.content.length && /[\uD800-\uDBFF]$/u.test(content)) content = content.slice(0, -1);
          const cut = content.length < entry.content.length;
          truncated ||= cut;
          if (!content) break;
          hits.push({ ...entry, content, sourcePlugin: { id: source.extensionId, name: source.name }, ...(cut ? { truncated: true } : {}) });
          used.add(source);
          size += content.length;
        }
      } catch { assertCurrent(); }
    }
    assertCurrent();
    for (const source of used) source.assertCurrent();
    return { hits, truncated };
  }
}
