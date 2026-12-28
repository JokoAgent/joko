import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { TaskActivityService, type TaskActivityState, type TaskArchiveProtection, type ControlTaskArchiveRequest,
  type ControlTaskArchiveResponse, type GetTaskArchivePreviewResponse } from "@joko/contracts";

export type ArchiveProtection = Pick<TaskArchiveProtection, "ready" | "draftSessionIds">;
export interface ArchiveDraftSource {
  read(): Promise<readonly string[]>;
  subscribe(changed: () => void): () => void;
}
export interface TaskArchivePort {
  preview(generation: bigint, days: number, signal: AbortSignal): Promise<GetTaskArchivePreviewResponse>;
  control(generation: bigint, revision: bigint, requestId: string,
    action: ControlTaskArchiveRequest["action"]): Promise<ControlTaskArchiveResponse>;
}

export function taskArchivePort(transport: Transport, ownerSignal: AbortSignal, current: () => void): TaskArchivePort {
  const client = createClient(TaskActivityService, transport);
  return {
    async preview(generation, days, signal) {
      current();
      const result = await client.getTaskArchivePreview({ generation, days }, { signal: AbortSignal.any([ownerSignal, signal]) });
      current(); return result;
    },
    async control(generation, expectedRevision, requestId, action) {
      current();
      const result = await client.controlTaskArchive({ generation, requestId, expectedRevision, action }, { signal: ownerSignal });
      current(); return result;
    }
  };
}

/** Bound to one authenticated owner connection occurrence. Guests have no port. */
export interface TaskActivityPort {
  watch(viewedSessionIds: readonly string[], signal: AbortSignal, protection?: ArchiveProtection): AsyncIterable<TaskActivityState>;
  readonly archiveDrafts?: ArchiveDraftSource;
  readonly archive?: TaskArchivePort;
  readonly databaseWarning?: import("./database-warning.js").DatabaseWarningPort;
  revoke(deviceId: string): Promise<void>;
}

export async function* streamTaskActivity(transport: Transport, viewedSessionIds: readonly string[], signal: AbortSignal, archiveProtection?: ArchiveProtection) {
  for await (const response of createClient(TaskActivityService, transport).watchTaskActivity({
    viewedSessionIds: [...viewedSessionIds], archiveProtection
  }, { signal })) {
    signal.throwIfAborted();
    if (response.state === undefined) throw new Error("The task activity projection is unavailable.");
    yield response.state;
  }
}

/** Reopen only a read-only activity subscription; it has no durable event cursor
 * or mutation to replay. A lost stream clears its last activity projection. */
export async function followTaskActivity(port: TaskActivityPort, viewedSessionIds: readonly string[], generation: bigint,
  signal: AbortSignal, changed: (state: TaskActivityState | undefined) => void): Promise<void> {
  const drafts = port.archiveDrafts;
  if (!drafts) return follow(port, viewedSessionIds, generation, signal, changed);
  let stream: AbortController | undefined, previous: string | undefined, ticket = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const publish = (protection: ArchiveProtection) => {
    const key = JSON.stringify(protection);
    if (key === previous || signal.aborted) return;
    previous = key;
    stream?.abort();
    stream = new AbortController();
    void follow(port, viewedSessionIds, generation, stream.signal, changed, protection);
  };
  const refresh = async () => {
    // Leave the service paused while a cold read or an edit changes the protected set.
    publish({ ready: false, draftSessionIds: [] });
    const current = ++ticket;
    clearTimeout(retry);
    let protection: ArchiveProtection;
    try {
      const ids = [...new Set(await drafts.read())].sort();
      if (ids.length > 4096 || ids.some(id => !id || id.length > 512 || /[\0\r\n]/u.test(id))) {
        throw new Error("Cannot establish archive protection for these drafts.");
      }
      protection = { ready: true, draftSessionIds: ids };
    } catch { protection = { ready: false, draftSessionIds: [] }; }
    if (signal.aborted || ticket !== current) return;
    if (!protection.ready) retry = setTimeout(() => { void refresh(); }, 5000);
    publish(protection);
  };
  if (signal.aborted) return;
  const stop = drafts.subscribe(() => { void refresh(); });
  try {
    void refresh();
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally { stop(); clearTimeout(retry); stream?.abort(); }
}

async function follow(port: TaskActivityPort, viewedSessionIds: readonly string[], generation: bigint,
  signal: AbortSignal, changed: (state: TaskActivityState | undefined) => void, protection?: ArchiveProtection): Promise<void> {
  let revision = -1n, delay = 350;
  while (!signal.aborted) {
    try {
      for await (const state of port.watch(viewedSessionIds, signal, protection)) {
        if (signal.aborted) return;
        if (state.generation !== generation) throw new Error("The task activity service generation changed.");
        if (state.revision < revision) continue;
        revision = state.revision; delay = 350;
        changed(state);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ConnectError && [Code.Unauthenticated, Code.PermissionDenied, Code.Unimplemented,
        Code.InvalidArgument, Code.NotFound].includes(error.code)) { changed(undefined); return; }
    }
    if (signal.aborted) return;
    changed(undefined);
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, delay);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
    delay = Math.min(delay * 2, 5_000);
  }
}
