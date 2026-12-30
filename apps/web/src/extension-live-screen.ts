import type { MessageInitShape } from "@bufbuild/protobuf";
import { rejectedScreenInputGeometry } from "@joko/connection-transport";
import type { Client } from "@connectrpc/connect";
import { EXTENSION_LIVE_SCREEN_PERMISSION } from "@joko/contracts";
import type {
  ExtensionLiveScreen, ExtensionLiveScreenInputSchema, ExtensionLiveScreenLease, ExtensionService, WatchExtensionLiveScreenResponse
} from "@joko/contracts";
import type { ExtensionCatalogEntryView } from "./model.js";

type ScreenClient = Pick<Client<typeof ExtensionService>,
  "listExtensionLiveScreens" | "openExtensionLiveScreen" | "watchExtensionLiveScreen" | "sendExtensionLiveScreenInput" | "closeExtensionLiveScreen">;
export type ScreenInput = MessageInitShape<typeof ExtensionLiveScreenInputSchema>;
export interface ScreenSettings {
  readonly control: boolean;
  readonly fps: 30 | 60;
  readonly quality: "auto" | "hd" | "saver";
}
export interface TaskScreenLease {
  readonly receipt: ExtensionLiveScreenLease;
  watch(draw: (frame: WatchExtensionLiveScreenResponse) => Promise<void>): Promise<void>;
  /** A rejected batch returns the earliest geometry that may receive new input. */
  input(events: ScreenInput[], geometryRevision: number): Promise<void | number>;
  close(): Promise<void>;
}
export interface TaskScreenAccess {
  readonly owner: AbortSignal;
  list(signal: AbortSignal): Promise<readonly ExtensionLiveScreen[]>;
  open(screen: ExtensionLiveScreen, settings: ScreenSettings, signal: AbortSignal): Promise<TaskScreenLease>;
}

export function canListPluginScreens(item: ExtensionCatalogEntryView): boolean {
  return item.installed && item.enabled && item.owner.kind === "resource"
    && (item.setup.state === "ready" || item.setup.state === "notRequired")
    && item.permissions.some(p => p.id === EXTENSION_LIVE_SCREEN_PERMISSION && p.granted);
}

export interface TaskScreenCatalog {
  readonly sessionId: string;
  readonly generation: bigint;
  readonly source: TaskScreenAccess;
  readonly screens: readonly ExtensionLiveScreen[];
}

// Task headers and the inspector load independently. Keep only the mounted
// headers' current lists in this renderer, never a lease or a persisted command.
type ScreenPageListener = (catalog: TaskScreenCatalog, explicit?: ExtensionLiveScreen) => void;
const visibleCatalogs = new Set<TaskScreenCatalog>();
const pageListeners = new Set<ScreenPageListener>();

export function publishTaskScreens(catalog: TaskScreenCatalog): () => void {
  visibleCatalogs.add(catalog);
  for (const listener of pageListeners) listener(catalog);
  return () => { visibleCatalogs.delete(catalog); };
}

export function requestTaskScreenPage(catalog: TaskScreenCatalog, screen: ExtensionLiveScreen): void {
  if (!visibleCatalogs.has(catalog) || !catalog.screens.includes(screen)) return;
  for (const listener of pageListeners) listener(catalog, screen);
}

export function observeTaskScreenPages(listener: ScreenPageListener): () => void {
  pageListeners.add(listener);
  for (const catalog of visibleCatalogs) listener(catalog);
  return () => { pageListeners.delete(listener); };
}

export function screenIdentity(screen: ExtensionLiveScreen): string {
  return JSON.stringify([screen.extensionId, screen.extensionRevision?.value.toString(), screen.screenId]);
}

/** Every operation keeps the same task and connection, including late teardown. */
export function createTaskScreenAccess(client: ScreenClient, sessionId: string, generation: bigint, owner: AbortSignal,
  assertCurrent: () => void): TaskScreenAccess | undefined {
  if (!sessionId || !generation || owner.aborted) return;
  const check = (signal: AbortSignal) => { signal.throwIfAborted(); owner.throwIfAborted(); assertCurrent(); };
  return {
    owner,
    async list(signal) {
      check(signal);
      const { screens } = await client.listExtensionLiveScreens({ sessionId }, { signal: AbortSignal.any([owner, signal]), timeoutMs: 6_000 });
      check(signal);
      return screens.filter(screen => screen.extensionRevision !== undefined);
    },
    async open(screen, { control, fps, quality }, signal) {
      const lifetime = new AbortController();
      const active = AbortSignal.any([owner, signal, lifetime.signal]);
      check(active);
      if (!screen.extensionRevision) throw new Error("Missing plugin revision.");
      const { lease } = await client.openExtensionLiveScreen({ sessionId, expectedSessionGeneration: generation,
        extensionId: screen.extensionId, expectedRevision: screen.extensionRevision, screenId: screen.screenId,
        control, video: { fps, quality } }, { signal: active, timeoutMs: 16_000 });
      if (!lease?.leaseId || lease.sessionId !== sessionId || !lease.screen || screenIdentity(lease.screen) !== screenIdentity(screen)) {
        throw new Error("The live screen belongs to another task or plugin.");
      }
      const { leaseId } = lease;
      const close = async () => {
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        if (!owner.aborted) await client.closeExtensionLiveScreen({ leaseId }, { signal: owner, timeoutMs: 4_000 }).catch(() => undefined);
      };
      try {
        check(active);
        if (lease.control !== control || lease.width < 16 || lease.height < 16
          || lease.video && (lease.video.fps !== fps || lease.video.quality !== quality)) throw new Error("Screen settings changed.");
      } catch (error) { await close(); throw error; }
      let geometry: number | undefined, minimumGeometry = 0, sequence = 0n, writing = false;
      return {
        receipt: lease, close,
        async watch(draw) {
          check(active);
          for await (const frame of client.watchExtensionLiveScreen({ leaseId }, { signal: active })) {
            check(active);
            if (!frame.frame.length || frame.frame.length > 2 * 1024 * 1024 || !frame.width || !frame.height
              || frame.width * frame.height > 16_777_216 || (frame.mediaType !== "image/jpeg" && frame.mediaType !== "image/png")
              || (lease.video ? !frame.geometryRevision || frame.geometryRevision < (geometry ?? 0) : frame.geometryRevision !== 0)) {
              throw new Error("Invalid live-screen frame.");
            }
            if (frame.geometryRevision < minimumGeometry) continue;
            if (geometry !== frame.geometryRevision) geometry = undefined;
            await draw(frame);
            check(active);
            geometry = frame.geometryRevision;
          }
          check(active);
          throw new Error("The live screen ended.");
        },
        async input(events, geometryRevision) {
          check(active);
          if (!lease.control || geometryRevision !== geometry || geometryRevision < minimumGeometry || writing) throw new Error("Screen input is unavailable.");
          const next = sequence + 1n;
          writing = true;
          try {
            const result = await client.sendExtensionLiveScreenInput({ leaseId, sequence: next, events, geometryRevision },
              { signal: active, timeoutMs: 6_000 });
            check(active);
            if (result.sequence !== next) throw new Error("The input receipt changed.");
          } catch (error) {
            check(active);
            const minimum = rejectedScreenInputGeometry(error, leaseId, next, geometryRevision);
            if (!minimum) throw error;
            minimumGeometry = minimum;
            writing = false;
            return minimum;
          }
          sequence = next;
          writing = false;
        }
      };
    }
  };
}
