import type { DesktopAppearanceBridge, DesktopAppearanceReply, DesktopAppearanceRequest } from "@joko/contracts";
import type { LocalState } from "./local-state.js";

/** Only the Desktop preload for the current trusted main document supplies this bridge. */
export function installSetupAppearanceHost(api: DesktopAppearanceBridge, local: Pick<LocalState,
  "initializeSetupAppearanceOwner" | "readSetupAppearance" | "applySetupAppearance" | "readSetupRendererPreferences" | "applySetupRendererPreferences" | "bindRendererDocument">,
  mirrorTheme?: () => Promise<void>): () => void {
  let live = true, storeId: string | undefined;
  let releaseDocument: (() => void) | undefined;
  async function handle(request: DesktopAppearanceRequest) {
    const check = () => {
      if (!live || request.clientStoreId !== storeId || Date.now() >= request.expiresAt || !api.authorize(request.requestId)) {
        throw new Error("The original appearance request has retired.");
      }
    };
    let reply: DesktopAppearanceReply;
    try {
      check();
      if (request.kind === "read") reply = { kind: "read", values: await local.readSetupAppearance(request.clientStoreId, check) };
      else if (request.kind === "readPreferences") reply = { kind: "preferences", values: await local.readSetupRendererPreferences(request.clientStoreId, check) };
      else if (request.kind === "applyPreferences") {
        reply = await local.applySetupRendererPreferences(request, check);
        if (reply.kind === "applied" && request.values.theme !== undefined && live) await mirrorTheme?.().catch(() => {});
      } else reply = { kind: "applied", ...await local.applySetupAppearance(request, check) };
      check();
    } catch { reply = { kind: "unavailable" }; }
    if (live) await api.reply(request.requestId, reply).catch(() => {});
  }
  const unsubscribe = api.onRequest(request => { void handle(request); });
  void local.initializeSetupAppearanceOwner().then(async id => {
    if (live) {
      storeId = id; await api.ready(id);
      if (live) releaseDocument = local.bindRendererDocument(id);
    }
  }).catch(() => {});
  return () => { live = false; releaseDocument?.(); unsubscribe(); if (storeId) void api.ready(null).catch(() => {}); };
}
