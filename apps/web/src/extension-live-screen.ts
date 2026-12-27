import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Client } from "@connectrpc/connect";
import type {
  ExtensionLiveScreen, ExtensionLiveScreenInputSchema, ExtensionLiveScreenLease, ExtensionService, WatchExtensionLiveScreenResponse
} from "@joko/contracts";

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
  input(events: ScreenInput[], geometryRevision: number): Promise<void>;
  close(): Promise<void>;
}
export interface TaskScreenAccess {
  readonly owner: AbortSignal;
  list(signal: AbortSignal): Promise<readonly ExtensionLiveScreen[]>;
  open(screen: ExtensionLiveScreen, settings: ScreenSettings, signal: AbortSignal): Promise<TaskScreenLease>;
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
      let geometry: number | undefined, sequence = 0n, writing = false;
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
          if (!lease.control || geometryRevision !== geometry || writing) throw new Error("Screen input is unavailable.");
          const next = sequence + 1n;
          writing = true;
          const result = await client.sendExtensionLiveScreenInput({ leaseId, sequence: next, events, geometryRevision },
            { signal: active, timeoutMs: 6_000 });
          check(active);
          if (result.sequence !== next) throw new Error("The input receipt changed.");
          sequence = next;
          writing = false;
        }
      };
    }
  };
}
