import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { IpcMain, IpcMainInvokeEvent, WebContents, WebFrameMain } from "electron";
import { VoiceInputCoordinator, toProtoVoiceCapability, toProtoVoiceSession } from "@joko/voice-input/coordinator";
import { LocalAsrModels, type LocalAsrPaths } from "./local-asr-models.js";
import { LocalAsrProvider, LocalSpeechWorker, type LocalDecoder } from "./local-asr-provider.js";

interface DocumentOwner {
  readonly frame: WebFrameMain;
  readonly id: string;
  readonly lifetime: AbortSignal;
  readonly retire: () => void;
  profile?: string;
}

function platformSupported(): boolean {
  if (!["darwin-x64", "darwin-arm64", "win32-x64", "linux-x64", "linux-arm64"].includes(process.platform + "-" + process.arch)) return false;
  try {
    const require = createRequire(import.meta.url);
    const name = "sherpa-onnx-" + (process.platform === "win32" ? "win" : process.platform) + "-" + process.arch;
    createRequire(require.resolve("sherpa-onnx-node")).resolve(name + "/sherpa-onnx.node");
    return true;
  } catch { return false; }
}

export function registerLocalAsr(ipc: Pick<IpcMain, "handle">, options: {
  directory: string;
  assertSource(event: IpcMainInvokeEvent): void;
  hasProfile(profile: string): Promise<boolean>;
  watchProfileChanges(listener: (profile: string) => void): () => void;
  models?: Pick<LocalAsrModels, "status" | "paths" | "download" | "cancel">;
  decoder?: (paths: LocalAsrPaths, locale?: string) => LocalDecoder;
}): () => Promise<void> {
  const models = options.models ?? new LocalAsrModels(join(options.directory, "sensevoice-small"), platformSupported());
  const documents = new Map<WebContents, DocumentOwner>();
  const pending = new Set<{ profile: string; current: boolean }>();
  const unwatch = options.watchProfileChanges(profile => {
    for (const request of pending) if (request.profile === profile) request.current = false;
    for (const doc of documents.values()) if (doc.profile === profile) doc.retire();
  });
  const decoder = options.decoder ?? ((paths, locale) => new LocalSpeechWorker(paths, locale));
  const unavailable = () => new Error("Offline speech recognition unavailable.");
  let closed = false;
  const coordinator = new VoiceInputCoordinator({
    maximumConcurrentSessions: 2,
    provider: {
      describe: () => ({ support: "supported", mimeTypes: ["audio/pcm"], supportsLocale: true }),
      async create() {
        const paths = await models.paths();
        if (!paths) throw unavailable();
        const open = () => new LocalAsrProvider(locale => decoder(paths, locale));
        return Object.assign(open(), { reopenForRetry: open });
      }
    },
    onOwnerRetired(owner, retire) {
      const current = [...documents.values()].find(doc => doc.id === owner);
      if (!current || current.lifetime.aborted) { retire(); return () => {}; }
      current.lifetime.addEventListener("abort", retire, { once: true });
      return () => current.lifetime.removeEventListener("abort", retire);
    }
  });
  const capture = (contents: WebContents, frame: WebFrameMain): DocumentOwner => {
    const previous = documents.get(contents);
    if (previous?.frame === frame) return previous;
    previous?.retire();
    const controller = new AbortController();
    const retire = () => {
      contents.removeListener("destroyed", retire);
      contents.removeListener("render-process-gone", retire);
      contents.removeListener("did-start-navigation", navigate);
      if (documents.get(contents)?.lifetime === controller.signal) documents.delete(contents);
      controller.abort();
    };
    const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) retire();
    };
    contents.once("destroyed", retire);
    contents.once("render-process-gone", retire);
    contents.on("did-start-navigation", navigate);
    const entry = { id: randomUUID(), frame, lifetime: controller.signal, retire };
    documents.set(contents, entry);
    return entry;
  };
  ipc.handle("joko:local-asr", async (event, action: unknown, ...args: unknown[]) => {
    options.assertSource(event);
    const frame = event.senderFrame;
    if (closed || !frame || frame !== event.sender.mainFrame) throw unavailable();
    let doc = capture(event.sender, frame);
    const check = () => {
      if (closed || doc.lifetime.aborted || documents.get(event.sender) !== doc || frame !== event.sender.mainFrame) throw unavailable();
      options.assertSource(event);
    };
    if (!args.length) {
      if (action === "cancelDownload") return models.cancel(doc.lifetime);
      if (action === "download") {
        if (!event.sender.isFocused()) throw unavailable();
        await models.download(doc.lifetime);
      } else if (action !== "status") throw unavailable();
      const status = await models.status();
      check();
      return status;
    }
    const [profile, id, third, fourth, duration, voiced] = args;
    if (typeof profile !== "string" || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(profile)) throw unavailable();
    if (action === "capabilities" || action === "start") {
      // Subscribe before reading credentials. A replacement can retain the
      // same profile ID while either the vault or the model files are open.
      const request = { profile, current: true };
      pending.add(request);
      let ready: boolean;
      try {
        if (!await options.hasProfile(profile) || !request.current) throw unavailable();
        ready = !!await models.paths();
        check();
        if (!request.current) throw unavailable();
      } finally { pending.delete(request); }
      if (action === "capabilities" && args.length === 1) {
        const capability = coordinator.capabilities();
        return toProtoVoiceCapability(ready ? capability : { ...capability, support: "temporarily_unavailable" });
      }
      if (!ready || action !== "start" || args.length !== 4 || typeof id !== "string"
        || (third !== undefined && typeof third !== "string") || (fourth !== undefined && typeof fourth !== "string")) throw unavailable();
      if (doc.profile && doc.profile !== profile) { doc.retire(); doc = capture(event.sender, frame); }
      doc.profile = profile;
      // The document lifetime already owns the persistent retirement listener.
      // It must survive removal of any short-lived open request listener.
      const session = await coordinator.start({ ownerConnectionId: doc.id, requestId: id, mimeType: "audio/pcm",
        locale: third, retryOfVoiceInputId: fourth });
      check();
      return toProtoVoiceSession(session);
    }
    if (profile !== doc.profile || typeof id !== "string") throw unavailable();
    const scope = { ownerConnectionId: doc.id, voiceInputId: id };
    if (action === "read" && args.length === 2) return toProtoVoiceSession(coordinator.get(scope));
    if (action === "cancel" && args.length === 2) {
      const session = await coordinator.cancel(scope);
      check();
      return toProtoVoiceSession(session);
    }
    if (action === "stop" && args.length === 3 && typeof third === "bigint") {
      const session = await coordinator.stop({ ...scope, expectedNextChunkSequence: third });
      check();
      return toProtoVoiceSession(session);
    }
    if (action !== "append" || args.length !== 6 || typeof third !== "bigint" || typeof voiced !== "boolean"
      || !(fourth instanceof Uint8Array) || !fourth.length || fourth.length % 2 !== 0 || fourth.length > 320_000
      || typeof duration !== "number" || Math.abs(fourth.length / 32 - duration) > 1) throw unavailable();
    return toProtoVoiceSession(coordinator.append({ ...scope, chunkSequence: third, audio: fourth, durationMs: duration, voiced }));
  });
  return async () => {
    closed = true;
    unwatch();
    for (const doc of documents.values()) doc.retire();
    await coordinator.close();
  };
}
