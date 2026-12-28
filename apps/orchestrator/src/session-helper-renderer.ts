import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { rendererSettingsReview, rendererValue, wallpaperPresets, type RendererSection } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { SessionHost } from "./session-host.js";
import { rendererUnknown, type RendererSettingsCoordinator } from "./renderer-settings.js";
import { commitNodeToggle, NODE_TOGGLE_DEFAULTS, readNodeToggle, type NodeToggleServices } from "./node-toggle-settings.js";
import { SessionHelperError } from "./session-helper-error.js";

const links = z.enum(["external", "sidebar"]);
const family = z.string().max(256);
const codeSize = z.int().min(10).max(24);
export const rendererPatches = {
  preferences: z.strictObject({
    theme: z.enum(["system", "light", "dark"]), language: z.enum(["system", "en", "zh-CN"]), notifications: z.boolean(),
    sendShortcut: z.enum(["enter", "smart", "modifier-enter"]), followUpBehavior: z.enum(["queue", "steer"]),
    webLinks: links, localLinks: links, streamFade: z.enum(["on", "off"]), messageNavigation: z.boolean(),
    showIgnoredDirectories: z.boolean(), homeUsageDashboard: z.boolean(), worktreeModelNaming: z.boolean(), promptRecommendations: z.boolean()
  }).partial(),
  appearance: z.strictObject({
    uiFamily: family, codeFamily: family, terminalFamily: family, uiSize: z.int().min(12).max(24),
    codeSize, terminalSize: codeSize.nullable(), windowZoom: z.number().min(0.5).max(3).multipleOf(0.1),
    wallpaperId: z.enum(["none", "custom", ...wallpaperPresets]), wallpaperOverlay: z.number().min(0).max(1).multipleOf(0.05),
    wallpaperVisibility: z.number().min(0).max(1).multipleOf(0.01).nullable(), wallpaperBlur: z.int().min(0).max(20).nullable(),
    wallpaperMotion: z.enum(["static", "dynamic"]), appIcon: z.enum(["default", "night", "mark", "portrait"])
  }).partial()
};
export function isRendererSetting(section: string): section is RendererSection {
  return section === "preferences" || section === "appearance";
}

interface Services extends Pick<NodeToggleServices, "promptPrediction"> {
  store: OperationalStore;
  rendererSettings?: RendererSettingsCoordinator;
  approve: SessionHost["requestOwnerToolApproval"];
  locale: () => string;
}
interface Owner { connection: ConnectionRecord; assertCurrent: () => void }
type ClientState = Awaited<ReturnType<RendererSettingsCoordinator["read"]>>["snapshot"];

/** Present a single preferences read without letting a renderer set the node's
 * prediction policy or including task content or model routes in its approval. */
function preferencesView(services: Services, original: ClientState) {
  const prediction = services.promptPrediction?.();
  if (!("theme" in original.value) || !prediction) return original;
  const setting = readNodeToggle(services.store, "promptRecommendations");
  return {
    ...original,
    revision: createHash("sha256").update(JSON.stringify([original.revision, setting])).digest("hex"),
    value: { ...original.value, promptRecommendations: setting.value.enabled },
    defaults: { ...original.defaults, promptRecommendations: NODE_TOGGLE_DEFAULTS.promptRecommendations.enabled },
    overrides: { ...original.overrides, ...(setting.overrides.enabled !== undefined && { promptRecommendations: setting.overrides.enabled }) },
    nodeOwnedFields: ["promptRecommendations"], separateUpdates: ["promptRecommendations"]
  };
}

export async function readRenderer(services: Services, owner: Owner, sessionId: string, section: RendererSection, signal?: AbortSignal) {
  if (!services.rendererSettings) throw new SessionHelperError("HOST_NOT_READY", "The original application window is unavailable.");
  const client = await services.rendererSettings.read(owner, sessionId, section, signal);
  client.assertCurrent();
  return { ...client, original: client.snapshot, snapshot: preferencesView(services, client.snapshot) };
}

interface Operation {
  id: string;
  kind: string;
  body: { sessionId: string; inputId: string; generation: number; change: { expectedRevision: string; patch?: object } };
}
type Saved = { approved: false } | ({ approved: true } & Awaited<ReturnType<typeof readRenderer>>["snapshot"]);

async function changePrediction(services: Services, owner: Owner, operation: Operation, enabled: boolean, signal?: AbortSignal) {
  const { store } = services, { connection, assertCurrent } = owner;
  const { change, sessionId, inputId, generation } = operation.body;
  const prediction = services.promptPrediction?.();
  const stale = () => new SessionHelperError("PRECONDITION_FAILED", "Read the current application preferences again.");
  let confirmed: Awaited<ReturnType<typeof readRenderer>> | undefined;
  if (!store.findOperation(operation.id)) {
    if (!prediction) throw new SessionHelperError("HOST_NOT_READY", "Prompt recommendations are unavailable on this computer.");
    const before = await readRenderer(services, owner, sessionId, "preferences", signal);
    if (before.snapshot.revision !== change.expectedRevision || prediction !== services.promptPrediction?.()) throw stale();
    const zh = services.locale() === "zh-CN";
    const from = readNodeToggle(store, "promptRecommendations").value.enabled;
    const display = (on: boolean) => zh ? on ? "开" : "关" : on ? "On" : "Off";
    if (await services.approve({
      id: "helper-settings-permission-" + randomUUID(), queueId: inputId, connectionId: connection.id, generation,
      tool: operation.kind, risk: "high", assertCurrent,
      title: zh ? "修改这台电脑的提示推荐？" : "Change prompt recommendations on this computer?",
      summary: (zh ? "影响连接到这台电脑的所有客户端。开启后辅助文本模型可根据最近的任务消息推荐下一条提示。"
        : "Applies to all connected clients. When enabled, the auxiliary text model may suggest prompts from recent task messages.")
        + "\n" + display(from) + " → " + display(enabled)
    }, signal)) {
      before.assertCurrent();
      confirmed = await readRenderer(services, owner, sessionId, "preferences", signal);
    }
  }
  assertCurrent();
  return store.runAuthorizedOperation<Saved>(connection.id, connection.authKeyDigest, operation, () => {
    assertCurrent();
    if (!confirmed) return { approved: false };
    confirmed.assertCurrent();
    if (signal?.aborted || prediction !== services.promptPrediction?.()
      || preferencesView(services, confirmed.original).revision !== change.expectedRevision) throw stale();
    commitNodeToggle(store, "promptRecommendations", enabled);
    return { approved: true, ...preferencesView(services, confirmed.original) };
  });
}

export async function changeRenderer(services: Services, owner: Owner, operation: Operation, section: RendererSection, signal?: AbortSignal) {
  const { store } = services, { connection, assertCurrent } = owner;
  const { change, sessionId, inputId, generation } = operation.body;
  if (section === "preferences" && change.patch && "promptRecommendations" in change.patch) {
    if (Object.keys(change.patch).length !== 1 || typeof change.patch.promptRecommendations !== "boolean") {
      throw new SessionHelperError("INVALID_ARGS", "Update the computer's prompt recommendations separately from window preferences.");
    }
    return changePrediction(services, owner, operation, change.patch.promptRecommendations, signal);
  }
  const interactionId = "renderer-settings-" + randomUUID();
  const review = async () => {
    if (store.findOperation(operation.id)) return;
    const client = await readRenderer(services, owner, sessionId, section, signal);
    const { value, defaults } = client.original, { revision } = client.snapshot;
    if (revision !== change.expectedRevision) throw new SessionHelperError("PRECONDITION_FAILED", "Read the current application settings first.");
    const reset = !change.patch;
    if (change.patch && Object.keys(change.patch).some(key => !Object.hasOwn(value, key))) {
      throw new SessionHelperError("PRECONDITION_FAILED", "This setting is unavailable in the original application window.");
    }
    let proposed;
    try {
      proposed = rendererValue(section, reset ? defaults : { ...value, ...change.patch,
        ...("wallpaperPlaylistActive" in value && change.patch && "wallpaperId" in change.patch && { wallpaperPlaylistActive: false }) });
      if (Object.values(proposed).some(item => typeof item === "string" && containsRecognizedCredential(item))) throw new TypeError();
    } catch { throw new SessionHelperError("INVALID_ARGS", "Choose valid public application settings."); }
    if (!await services.approve({
      id: interactionId, queueId: inputId, connectionId: connection.id, generation, tool: operation.kind, risk: "high", assertCurrent,
      ...rendererSettingsReview(section, value, proposed, reset, services.locale() === "zh-CN", client.original.wallpaperRevision)
    }, signal)) return;
    return async () => preferencesView(services, await client.write(interactionId, proposed, reset));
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
