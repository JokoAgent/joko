import { randomUUID } from "node:crypto";
import { isDesktopAppearanceStoreId, readDesktopAppearanceValues, readRendererPreferenceValues, rendererPreferenceCount, type DesktopAppearanceReply,
  type DesktopAppearanceRequest, type DesktopAppearanceValues, type RendererPreferenceValues } from "@joko/contracts";
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { DESKTOP_CHANNELS } from "./channels.js";

interface Endpoint { isDestroyed(): boolean; send(channel: string, value: unknown): void }
interface Document { contents: Endpoint; occurrence: string }
type Host = Document & { clientStoreId: string };
type Action = { kind: "read" } | { kind: "readPreferences" }
  | { kind: "apply"; operationKey: string; bodyHash: string; values: DesktopAppearanceValues }
  | { kind: "applyPreferences"; operationKey: string; bodyHash: string; values: RendererPreferenceValues };
interface Pending { host: Host; request: DesktopAppearanceRequest; check(): void; finish(reply?: DesktopAppearanceReply): void }

export class DesktopSetupAppearanceHost {
  readonly #pending = new Map<string, Pending>();
  #registered?: Host;
  constructor(private readonly current: () => Document | undefined) {}

  ready(contents: Endpoint, occurrence: string, clientStoreId: unknown) {
    const document = this.current();
    if (!document || document.contents !== contents || document.occurrence !== occurrence || contents.isDestroyed()) throw new Error("The setup document has retired.");
    if (clientStoreId !== null && !isDesktopAppearanceStoreId(clientStoreId)) throw new TypeError("Invalid appearance database identity.");
    if (this.#registered?.contents === contents && this.#registered.occurrence === occurrence && this.#registered.clientStoreId === clientStoreId) return;
    this.retire();
    if (clientStoreId !== null) this.#registered = { ...document, clientStoreId };
  }
  retire(occurrence?: string) {
    if (occurrence !== undefined && this.#registered?.occurrence !== occurrence) return;
    this.#registered = undefined;
    for (const pending of this.#pending.values()) pending.finish();
  }
  #live(): Host | undefined {
    const host = this.#registered, document = this.current();
    return host && document?.contents === host.contents && document.occurrence === host.occurrence && !host.contents.isDestroyed() ? host : undefined;
  }
  authorize(contents: Endpoint, occurrence: string, id: unknown) {
    const pending = typeof id === "string" ? this.#pending.get(id) : undefined;
    if (!pending || this.#live() !== pending.host || contents !== pending.host.contents || occurrence !== pending.host.occurrence) return false;
    try { pending.check(); return Date.now() < pending.request.expiresAt; }
    catch { pending.finish(); return false; }
  }
  reply(contents: Endpoint, occurrence: string, id: unknown, raw: unknown) {
    if (typeof id !== "string" || !this.authorize(contents, occurrence, id)) throw new Error("The original appearance request has retired.");
    const pending = this.#pending.get(id)!;
    try {
      if (!raw || typeof raw !== "object" || !("kind" in raw)) throw new TypeError();
      if (raw.kind === "unavailable") { pending.finish(); return; }
      if (pending.request.kind === "read" && raw.kind === "read" && "values" in raw && Object.keys(raw).length === 2) {
        pending.finish({ kind: "read", values: readDesktopAppearanceValues(raw.values) }); return;
      }
      if (pending.request.kind === "readPreferences" && raw.kind === "preferences" && "values" in raw && Object.keys(raw).length === 2) {
        pending.finish({ kind: "preferences", values: readRendererPreferenceValues(raw.values) }); return;
      }
      if (pending.request.kind === "applyPreferences" && raw.kind === "reviewRejected" && Object.keys(raw).length === 1) {
        pending.finish({ kind: "reviewRejected" }); return;
      }
      if ((pending.request.kind !== "apply" && pending.request.kind !== "applyPreferences") || raw.kind !== "applied" || Object.keys(raw).length !== 3 || !("appliedFields" in raw) ||
        !("retainedFields" in raw) || typeof raw.appliedFields !== "number" || typeof raw.retainedFields !== "number"
        || ![raw.appliedFields, raw.retainedFields].every(n => Number.isInteger(n) && n >= 0)
        || raw.appliedFields + raw.retainedFields !== (pending.request.kind === "applyPreferences"
          ? rendererPreferenceCount(pending.request.values) : Object.keys(pending.request.values).length)) throw new TypeError();
      pending.finish({ kind: "applied", appliedFields: raw.appliedFields, retainedFields: raw.retainedFields });
    } catch { pending.finish(); throw new TypeError("Invalid appearance receipt from the original application document."); }
  }
  #request(host: Host, action: Action, check: () => void): Promise<DesktopAppearanceReply | undefined> {
    check();
    if (this.#pending.size >= 8 || this.#live() !== host) return Promise.resolve(undefined);
    const requestId = randomUUID(), timeout = action.kind === "read" || action.kind === "readPreferences" ? 4_000 : 6_000;
    const request: DesktopAppearanceRequest = { requestId, clientStoreId: host.clientStoreId, expiresAt: Date.now() + timeout, ...action };
    return new Promise(resolve => {
      const finish = (reply?: DesktopAppearanceReply) => {
        if (!this.#pending.delete(requestId)) return;
        clearTimeout(timer); resolve(reply);
      };
      const timer = setTimeout(finish, timeout);
      this.#pending.set(requestId, { host, request, check, finish });
      try { host.contents.send(DESKTOP_CHANNELS.setupAppearanceRequest, { occurrence: host.occurrence, request }); }
      catch { finish(); }
    });
  }
  async read(check: () => void) {
    const host = this.#live();
    if (!host) return undefined;
    const reply = await this.#request(host, { kind: "read" }, check);
    return this.#live() === host && reply?.kind === "read" ? { clientStoreId: host.clientStoreId, values: reply.values } : undefined;
  }
  async readPreferences(check: () => void) {
    const host = this.#live();
    if (!host) return undefined;
    const reply = await this.#request(host, { kind: "readPreferences" }, check);
    return this.#live() === host && reply?.kind === "preferences" ? { clientStoreId: host.clientStoreId, values: reply.values } : undefined;
  }
  async applyPreferences(clientStoreId: string, action: Extract<Action, { kind: "applyPreferences" }>, check: () => void) {
    const host = this.#live();
    if (!host || host.clientStoreId !== clientStoreId) throw new Error("The reviewing application database is unavailable.");
    const reply = await this.#request(host, action, check);
    check();
    if (reply?.kind === "reviewRejected") return { rendererReviewRejected: true } as const;
    if (reply?.kind !== "applied") throw new Error("The reviewing document has not confirmed the operation.");
    return { appliedFields: reply.appliedFields, retainedFields: reply.retainedFields };
  }
  async apply(clientStoreId: string, action: Extract<Action, { kind: "apply" }>, check: () => void) {
    const host = this.#live();
    if (!host || host.clientStoreId !== clientStoreId) throw new Error("The original appearance database is unavailable.");
    const reply = await this.#request(host, action, check);
    if (reply?.kind !== "applied") throw new Error("The original appearance database has not confirmed the operation.");
    check();
    return { appliedFields: reply.appliedFields, retainedFields: reply.retainedFields };
  }
}

export function registerDesktopSetupAppearanceIpc(ipc: Pick<IpcMain, "handle" | "on">, host: DesktopSetupAppearanceHost,
  document: (event: IpcMainInvokeEvent | IpcMainEvent, occurrence: unknown) => string) {
  ipc.handle(DESKTOP_CHANNELS.setupAppearanceReady, (event, occurrence, storeId) => host.ready(event.sender, document(event, occurrence), storeId));
  ipc.on(DESKTOP_CHANNELS.setupAppearanceAuthorize, (event, occurrence, id) => {
    try { event.returnValue = host.authorize(event.sender, document(event, occurrence), id); } catch { event.returnValue = false; }
  });
  ipc.handle(DESKTOP_CHANNELS.setupAppearanceReply, (event, occurrence, id, reply) => host.reply(event.sender, document(event, occurrence), id, reply));
}
