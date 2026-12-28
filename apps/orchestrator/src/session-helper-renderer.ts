import { randomUUID } from "node:crypto";
import { z } from "zod";
import { rendererSettingsReview, rendererValue, type RendererSection } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { SessionHost } from "./session-host.js";
import { rendererUnknown, type RendererSettingsCoordinator } from "./renderer-settings.js";
import { SessionHelperError } from "./session-helper-error.js";

const links = z.enum(["external", "sidebar"]);
const family = z.string().max(256);
const codeSize = z.int().min(10).max(24);
export const rendererPatches = {
  preferences: z.strictObject({
    theme: z.enum(["system", "light", "dark"]), language: z.enum(["system", "en", "zh-CN"]), notifications: z.boolean(),
    sendShortcut: z.enum(["enter", "smart", "modifier-enter"]), followUpBehavior: z.enum(["queue", "steer"]),
    webLinks: links, localLinks: links, streamFade: z.enum(["on", "off"]), messageNavigation: z.boolean(),
    showIgnoredDirectories: z.boolean(), homeUsageDashboard: z.boolean()
  }).partial(),
  appearance: z.strictObject({
    uiFamily: family, codeFamily: family, terminalFamily: family, uiSize: z.int().min(12).max(24),
    codeSize, terminalSize: codeSize.nullable(), windowZoom: z.number().min(0.5).max(3).multipleOf(0.1)
  }).partial()
};
export function isRendererSetting(section: string): section is RendererSection {
  return section === "preferences" || section === "appearance";
}

interface Services {
  store: OperationalStore;
  rendererSettings?: RendererSettingsCoordinator;
  approve: SessionHost["requestOwnerToolApproval"];
  locale: () => string;
}
interface Owner { connection: ConnectionRecord; assertCurrent: () => void }
export function readRenderer(services: Services, owner: Owner, sessionId: string, section: RendererSection, signal?: AbortSignal) {
  if (!services.rendererSettings) throw new SessionHelperError("HOST_NOT_READY", "The original application window is unavailable.");
  return services.rendererSettings.read(owner, sessionId, section, signal);
}

interface Operation {
  id: string;
  kind: string;
  body: { sessionId: string; inputId: string; generation: number; change: { expectedRevision: string; patch?: object } };
}
type Saved = { approved: false } | ({ approved: true } & Awaited<ReturnType<typeof readRenderer>>["snapshot"]);

export async function changeRenderer(services: Services, owner: Owner, operation: Operation, section: RendererSection, signal?: AbortSignal) {
  const { store } = services, { connection, assertCurrent } = owner;
  const { change, sessionId, inputId, generation } = operation.body;
  const interactionId = "renderer-settings-" + randomUUID();
  const review = async () => {
    if (store.findOperation(operation.id)) return;
    const client = await readRenderer(services, owner, sessionId, section, signal);
    const { value, defaults, revision } = client.snapshot;
    if (revision !== change.expectedRevision) throw new SessionHelperError("PRECONDITION_FAILED", "Read the current application settings first.");
    const reset = !change.patch;
    if (change.patch && Object.keys(change.patch).some(key => !Object.hasOwn(value, key))) {
      throw new SessionHelperError("PRECONDITION_FAILED", "This setting is unavailable in the original application window.");
    }
    let proposed;
    try {
      proposed = rendererValue(section, reset ? defaults : { ...value, ...change.patch });
      if (Object.values(proposed).some(item => typeof item === "string" && containsRecognizedCredential(item))) throw new TypeError();
    } catch { throw new SessionHelperError("INVALID_ARGS", "Choose valid public application settings."); }
    if (!await services.approve({
      id: interactionId, queueId: inputId, connectionId: connection.id, generation, tool: operation.kind, risk: "high", assertCurrent,
      ...rendererSettingsReview(section, value, proposed, reset, services.locale() === "zh-CN")
    }, signal)) return;
    return () => client.write(interactionId, proposed, reset);
  };
  const write = await review();
  assertCurrent();
  const claim = store.claimAuthorizedDeferredEffectOperation<Saved>(connection.id, connection.authKeyDigest, operation);
  if (!claim.claimed) return claim;
  let confirmed = false;
  try {
    const saved: Saved = write ? { approved: true, ...await write() } : { approved: false };
    confirmed = !!write;
    assertCurrent();
    return store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, operation.id,
      claim.operation.bodyHash, () => saved);
  } catch (error) {
    store.failEffectOperation(operation.id, claim.operation.bodyHash, new Error("The client setting was not confirmed."));
    if (confirmed) throw rendererUnknown();
    throw error;
  }
}
