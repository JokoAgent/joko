import { createHash, randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import type { ConnectionRecord } from "@joko/store";
import type { ConnectionManager } from "./connection-manager.js";
import { SessionHelperError } from "./session-helper-error.js";

const unavailable = () => new SessionHelperError("HOST_NOT_READY", "Open the original application window for this task.");
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "The client or its settings changed. Read the section again.");
export const rendererUnknown = () => new SessionHelperError("DELIVERY_UNKNOWN",
  "The application did not confirm the change. Check the original client. Do not retry automatically.");
const invalid = () => new ConnectError("The application request is unavailable.", Code.FailedPrecondition);
interface Owner { connection: ConnectionRecord; assertCurrent: () => void }
interface Write {
  interactionId: string;
  expected: contract.RendererSnapshot;
  requested: contract.RendererValue;
  reset: boolean;
}
interface Request {
  section: contract.RendererSection;
  sessionId: string;
  deadline: number;
  claimed: boolean;
  notified?: boolean;
  write?: Write;
  check(): void;
  accept(state: contract.RendererSnapshot): void;
  stop(error?: unknown): void;
}
interface Live {
  identity: string;
  connection: ConnectionRecord;
  documentId: string;
  requests: Map<string, Request>;
  notify(): void;
}

function confirmedRevisions(write: { expected: contract.RendererSnapshot; requested: contract.RendererValue }, state: contract.RendererSnapshot) {
  const { expected, requested } = write, before = expected.value;
  const localChanged = state.revision !== expected.revision && state.revision !== "initial";
  if (expected.wallpaperRevision === undefined) return state.wallpaperRevision === undefined && localChanged;
  if (!("wallpaperId" in before) || !("wallpaperId" in requested)) return false;
  const deviceChange = contract.rendererWallpaperFields.some(key => requested[key] !== before[key]);
  const localChange = !deviceChange || contract.desktopAppearanceFields.some(key => requested[key] !== before[key]);
  return state.wallpaperRevision === expected.wallpaperRevision + Number(deviceChange)
    && (localChange ? localChanged : state.revision === expected.revision);
}

function view(live: Live, section: contract.RendererSection, state: contract.RendererSnapshot) {
  const revision = createHash("sha256").update(JSON.stringify([live.identity, section, state])).digest("hex");
  return { ...state, revision, overrides: Object.fromEntries(Object.entries(state.value)
    .filter(([key, value]) => value !== state.defaults[key as keyof contract.RendererValue])) };
}

/** A window only serves the original task connection. It uploads nothing on
 * registration. A different document cannot take over an outstanding review. */
export class RendererSettingsCoordinator {
  readonly #windows = new Map<string, Live>();
  constructor(private readonly connections: ConnectionManager) {}

  available(connectionId?: string) {
    return !!connectionId && this.#windows.has(connectionId);
  }

  /** Both watches deliver only request IDs. Keep notifications on the bounded
   * live request map so a stalled reader cannot accumulate expired requests. */
  watchDocument(connection: ConnectionRecord, documentId: string, signal: AbortSignal, notify: () => void) {
    signal.throwIfAborted();
    if (!contract.isDesktopAppearanceStoreId(documentId) || this.#windows.has(connection.id)) return undefined;
    const live: Live = { connection, documentId, identity: randomUUID(), requests: new Map(), notify };
    this.#windows.set(connection.id, live);
    const close = () => {
      if (this.#windows.get(connection.id) !== live) return;
      this.#windows.delete(connection.id);
      for (const request of live.requests.values()) request.stop();
      notify();
    };
    const release = this.connections.onRevoked(connection.id, close);
    signal.addEventListener("abort", close, { once: true });
    const current = () => !signal.aborted && this.#windows.get(connection.id) === live;
    return {
      get closed() { return !current(); },
      next() {
        if (!current()) return;
        for (const [id, request] of live.requests) {
          if (request.notified) continue;
          request.notified = true;
          return id;
        }
      },
      stop() { close(); release(); signal.removeEventListener("abort", close); }
    };
  }

  async read(owner: Owner, sessionId: string, section: contract.RendererSection, signal?: AbortSignal) {
    const live = this.#windows.get(owner.connection.id);
    if (!live || owner.connection.authKeyDigest !== live.connection.authKeyDigest) throw unavailable();
    const check = () => {
      owner.assertCurrent();
      this.connections.fence(owner.connection);
      if (signal?.aborted || live !== this.#windows.get(owner.connection.id)) throw changed();
    };
    const request = (write?: Write) => new Promise<contract.RendererSnapshot>((resolve, reject) => {
      check();
      if (live.requests.size >= 8) throw new SessionHelperError("REQUEST_PENDING", "Finish the pending application requests first.");
      const requestId = randomUUID();
      const clear = () => {
        live.requests.delete(requestId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const entry: Request = {
        section, sessionId, deadline: Date.now() + 5_000, claimed: false, ...(write && { write }),
        check() {
          check();
          if (Date.now() >= entry.deadline) throw changed();
        },
        accept(state) { clear(); resolve(state); },
        stop(error) { clear(); reject(error ?? (write && entry.claimed ? rendererUnknown() : unavailable())); }
      };
      const cancel = () => entry.stop();
      const timer = setTimeout(cancel, 5_000);
      live.requests.set(requestId, entry);
      signal?.addEventListener("abort", cancel, { once: true });
      live.notify();
    });
    const expected = await request();
    check();
    return {
      assertCurrent: check,
      snapshot: view(live, section, expected),
      async write(interactionId: string, requested: contract.RendererValue, reset: boolean) {
        const actual = await request({ interactionId, expected, requested, reset });
        try { check(); } catch { throw rendererUnknown(); }
        return view(live, section, actual);
      }
    };
  }

  service(): ServiceImpl<typeof contract.RendererSettingsService> {
    const windows = this.#windows, connections = this.connections, coordinator = this;
    const find = (authorization: string | null, input: { documentId: string; requestId: string }, claimed: boolean) => {
      const connection = connections.authenticate(authorization ?? undefined);
      const live = windows.get(connection.id);
      if (!live || live.connection.authKeyDigest !== connection.authKeyDigest || live.documentId !== input.documentId) throw invalid();
      const entry = live.requests.get(input.requestId);
      if (!entry || entry.claimed !== claimed) throw invalid();
      try { entry.check(); } catch { entry.stop(); throw invalid(); }
      return entry;
    };
    return {
      watchRendererSettings: async function* ({ documentId }, context) {
        const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
        let wake: (() => void) | undefined;
        const document = coordinator.watchDocument(connection, documentId, context.signal, () => wake?.());
        if (!document) throw invalid();
        try {
          yield create(contract.WatchRendererSettingsResponseSchema);
          while (!document.closed) {
            const id = document.next();
            if (id === undefined) {
              await new Promise<void>(resolve => { wake = resolve; });
              wake = undefined;
            } else {
              connections.fence(connection);
              yield create(contract.WatchRendererSettingsResponseSchema, { requestId: id });
            }
          }
        } finally { document.stop(); }
      },
      claimRendererSettings(input, context) {
        context.signal.throwIfAborted();
        const entry = find(context.requestHeader.get("authorization"), input, false);
        const { section, sessionId, write } = entry;
        const remainingMs = entry.deadline - Date.now();
        if (remainingMs <= 0 || remainingMs > 5_000) { entry.stop(); throw invalid(); }
        entry.claimed = true;
        return create(contract.ClaimRendererSettingsResponseSchema, {
          remainingMs, sessionId, section: contract.rendererSectionWire(section),
          ...(write && { write: { interactionId: write.interactionId, reset: write.reset,
            expected: contract.rendererStateWire(section, write.expected), requested: contract.rendererValueWire(section, write.requested) } })
        });
      },
      replyRendererSettings(input, context) {
        context.signal.throwIfAborted();
        const entry = find(context.requestHeader.get("authorization"), input, true);
        if (input.result.case === "conflict" && input.result.value) {
          entry.stop(changed());
          return create(contract.ReplyRendererSettingsResponseSchema, { accepted: false });
        }
        try {
          if (input.result.case !== "state") throw invalid();
          const state = contract.rendererStateFromWire(entry.section, input.result.value);
          const { write } = entry;
          if ([state.value, state.defaults].some(values => Object.values(values)
            .some(value => typeof value === "string" && containsRecognizedCredential(value)))
            || write && (!confirmedRevisions(write, state)
              || JSON.stringify(state.value) !== JSON.stringify(write.requested)
              || JSON.stringify(state.defaults) !== JSON.stringify(write.expected.defaults))) throw invalid();
          entry.accept(state);
          return create(contract.ReplyRendererSettingsResponseSchema, { accepted: true });
        } catch { entry.stop(); throw invalid(); }
      }
    };
  }
}
