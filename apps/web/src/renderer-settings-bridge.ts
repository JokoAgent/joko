import type { Client } from "@connectrpc/connect";
import { PermissionDecisionKind, RendererSettingsService, isDesktopAppearanceStoreId, rendererSectionName,
  rendererSettingsReview, rendererStateFromWire, rendererStateWire, rendererValueFromWire, rendererValue,
  rendererWallpaperFields, desktopAppearanceFields, type RendererWallpaper,
  type RendererSection, type RendererSnapshot, type RendererValue } from "@joko/contracts";
import type { InteractionResolutionDraft, InteractionView } from "./model.js";
import type { LocalState, UiPreferences } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";
import { currentWallpaperApi, normalizeWallpaperSettings } from "./wallpaper-settings.js";

interface Grant {
  title: string;
  summary: string;
  sessionId: string;
  reset: boolean;
  until: number;
  submitted: Promise<boolean>;
}

const invalid = () => new Error("The client did not authorize this application setting.");
const prefix = "renderer-settings-";

/** An authenticated RPC by itself cannot change local application preferences.
 * The application must also have submitted the matching explicit approval. */
export class RendererSettingsApprovals {
  readonly #grants = new Map<string, Grant>();

  clear() { this.#grants.clear(); }

  resolve(interaction: InteractionView, decision: InteractionResolutionDraft, submit: () => Promise<void>): Promise<void> {
    const { id, title, message, sessionId, permissionSubject: subject } = interaction;
    if (!id.startsWith(prefix) || !isDesktopAppearanceStoreId(id.slice(prefix.length))) return submit();
    this.#grants.delete(id);
    if (interaction.kind !== "permission" || interaction.risk !== "high" || subject?.kind !== "customTool"
      || subject.toolId !== "update_app_settings" && subject.toolId !== "reset_app_settings"
      || decision.kind !== "permission" || decision.decisionId !== String(PermissionDecisionKind.ALLOW_ONCE)
      || !interaction.options.some(option => option.id === decision.decisionId)) return submit();
    const until = performance.now() + 5_000;
    const completion = submit();
    const grant: Grant = { title, summary: message, sessionId, reset: subject.toolId === "reset_app_settings", until,
      submitted: completion.then(() => true, () => false) };
    this.#grants.set(id, grant);
    setTimeout(() => { if (this.#grants.get(id) === grant) this.#grants.delete(id); }, 5_000);
    return completion;
  }

  async take(id: string, sessionId: string, section: RendererSection, expected: RendererSnapshot, requested: RendererValue, reset: boolean) {
    const grant = this.#grants.get(id);
    this.#grants.delete(id);
    if (!grant || grant.sessionId !== sessionId || reset !== grant.reset || performance.now() >= grant.until
      || reset && (section !== "appearance" || JSON.stringify(requested) !== JSON.stringify(expected.defaults))) throw invalid();
    const matches = [false, true].some(zh => {
      const review = rendererSettingsReview(section, expected.value, requested, reset, zh, expected.wallpaperRevision);
      return review.title === grant.title && review.summary === grant.summary;
    });
    if (!matches || !await grant.submitted) throw invalid();
    return grant.until;
  }
}

interface Host {
  signal: AbortSignal;
  ownerId?: string | undefined;
  approvals: RendererSettingsApprovals;
  local: Pick<LocalState, "readRendererSettings" | "commitRendererSettings">;
  check(): void;
  mutate(themeChanged: boolean, apply: () => Promise<void>): Promise<void>;
  publish(settings: UiPreferences, themeChanged: boolean): Promise<void>;
}

const nativeDefaults: RendererWallpaper = {
  wallpaperId: "none", wallpaperOverlay: 0.2, wallpaperVisibility: null, wallpaperBlur: null
};

function localAppearance(value: RendererValue) {
  if (!("uiFamily" in value)) throw invalid();
  return rendererValue("appearance", Object.fromEntries(desktopAppearanceFields.map(key => [key, value[key]])));
}

export function createRendererSettingsHandler(client: Client<typeof RendererSettingsService>, host: Host) {
  const { signal, approvals, local } = host;
  const documentId = randomUuid();
  const respond = async (requestId: string) => {
    const identity = { documentId, requestId };
    const started = performance.now();
    const claim = await client.claimRendererSettings(identity, { signal });
    let deadline = started + claim.remainingMs;
    const check = () => {
      signal.throwIfAborted();
      host.check();
      if (claim.remainingMs < 1 || claim.remainingMs > 5_000 || performance.now() >= deadline) throw invalid();
    };
    const wallpaper = currentWallpaperApi();
    // Send only controls named in the original review. Older nodes may omit motion or the Dock icon.
    let includeMotion = true, includeIcon = true;
    let includePlayback = true, playing = false;
    let hasImage = false;
    const read = async (section: RendererSection) => {
      const localState = await local.readRendererSettings(section, check, host.ownerId);
      check();
      if (section !== "appearance" || !wallpaper) return localState;
      if (currentWallpaperApi() !== wallpaper) throw invalid();
      const native = normalizeWallpaperSettings(await wallpaper.get());
      hasImage = native.customImage !== null;
      playing = !!native.playlist?.current;
      check();
      if (currentWallpaperApi() !== wallpaper) throw invalid();
      // Only public controls and the device revision leave this document.
      const appIcon = includeIcon && window.jokoDesktop?.capabilities.includes("appearance.dockIcon") ? native.appIcon : undefined;
      const presets = includePlayback && window.jokoDesktop?.capabilities.includes("appearance.wallpaperPresets");
      const controls: RendererWallpaper = { wallpaperId: native.mode, wallpaperOverlay: native.maskOpacity,
        wallpaperVisibility: native.visibility ?? null, wallpaperBlur: native.blur ?? null,
        ...(includeMotion && { wallpaperMotion: native.motion ?? "static" }), ...(appIcon && { appIcon }),
        ...(presets && { wallpaperPlaylistActive: playing }) };
      return { revision: localState.revision, wallpaperRevision: native.revision,
        value: rendererValue(section, { ...localState.value, ...controls }),
        defaults: rendererValue(section, { ...localState.defaults, ...nativeDefaults,
          ...(includeMotion && { wallpaperMotion: "static" }), ...(appIcon && { appIcon: "default" }),
          ...(presets && { wallpaperPlaylistActive: false }) }) };
    };
    let mayHaveCommitted = false;
    try {
      check();
      const section = rendererSectionName(claim.section);
      if (claim.write) {
        const { interactionId, reset } = claim.write;
        const expected = rendererStateFromWire(section, claim.write.expected);
        const requested = rendererValueFromWire(section, claim.write.requested);
        includeMotion = "wallpaperMotion" in expected.value;
        includeIcon = "appIcon" in expected.value;
        includePlayback = "wallpaperPlaylistActive" in expected.value;
        if (includePlayback !== ("wallpaperPlaylistActive" in requested)) throw invalid();
        if (includeMotion !== ("wallpaperMotion" in requested) || includeIcon !== ("appIcon" in requested)) throw invalid();
        deadline = Math.min(deadline, await approvals.take(interactionId, claim.sessionId, section, expected, requested, reset));
        check();
        const themeChanged = "theme" in requested && "theme" in expected.value && requested.theme !== expected.value.theme;
        await host.mutate(themeChanged, async () => {
          check();
          let previous = expected, proposal = requested;
          if (expected.wallpaperRevision !== undefined || "wallpaperId" in requested) {
            if (!wallpaper || expected.wallpaperRevision === undefined || !("wallpaperId" in requested)
              || !("wallpaperId" in expected.value)) throw invalid();
            const before = expected.value;
            const observed = await read(section);
            if (observed.revision !== expected.revision || observed.wallpaperRevision !== expected.wallpaperRevision
              || JSON.stringify(observed.value) !== JSON.stringify(before)
              || JSON.stringify(observed.defaults) !== JSON.stringify(expected.defaults)) throw invalid();
            previous = { revision: expected.revision, value: localAppearance(before), defaults: localAppearance(expected.defaults) };
            proposal = localAppearance(requested);
            if (rendererWallpaperFields.some(key => requested[key] !== before[key])) {
              const next = requested as RendererWallpaper;
              check();
              if (currentWallpaperApi() !== wallpaper || (next.wallpaperId === "custom" && !hasImage)) throw invalid();
              const selects = reset || next.wallpaperId !== before.wallpaperId
                || next.wallpaperPlaylistActive !== before.wallpaperPlaylistActive;
              if (selects && (next.wallpaperPlaylistActive || playing && !includePlayback)) throw invalid();
              // The native store can publish before IPC loses its acknowledgement.
              mayHaveCommitted = true;
              const result = await wallpaper.set({ expectedRevision: expected.wallpaperRevision,
                ...(selects && { mode: next.wallpaperId }),
                maskOpacity: next.wallpaperOverlay, visibility: next.wallpaperVisibility, blur: next.wallpaperBlur,
                ...(next.wallpaperMotion !== undefined && { motion: next.wallpaperMotion }),
                ...(next.appIcon !== undefined && next.appIcon !== before.appIcon && { appIcon: next.appIcon }) });
              check();
              if (currentWallpaperApi() !== wallpaper || normalizeWallpaperSettings(result).revision !== expected.wallpaperRevision + 1) throw invalid();
              if (JSON.stringify(previous.value) === JSON.stringify(proposal)) return;
            }
          }
          const saved = await local.commitRendererSettings({ section, expected: previous, check, ownerId: host.ownerId }, proposal);
          mayHaveCommitted = true;
          check();
          await host.publish(saved, themeChanged);
        });
      }
      const state = await read(section);
      check();
      await client.replyRendererSettings({ ...identity, result: { case: "state", value: rendererStateWire(section, state) } }, { signal });
    } catch {
      // A lost acknowledgement after a commit must remain outcome-unknown.
      if (!mayHaveCommitted && !signal.aborted) {
        await client.replyRendererSettings({ ...identity, result: { case: "conflict", value: true } }, { signal });
      }
    }
  };
  return {
    documentId,
    async handle(requestId: string) {
      if (signal.aborted || !isDesktopAppearanceStoreId(requestId)) return;
      host.check();
      await respond(requestId).catch(() => undefined);
    }
  };
}
