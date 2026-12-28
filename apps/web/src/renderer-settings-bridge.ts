import type { Client } from "@connectrpc/connect";
import { PermissionDecisionKind, RendererSettingsService, isDesktopAppearanceStoreId, rendererSectionName,
  rendererSettingsReview, rendererStateFromWire, rendererStateWire, rendererValueFromWire,
  type RendererSection, type RendererSnapshot, type RendererValue } from "@joko/contracts";
import type { InteractionResolutionDraft, InteractionView } from "./model.js";
import type { LocalState, UiPreferences } from "./local-state.js";
import { randomUuid } from "./web-crypto.js";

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
      const review = rendererSettingsReview(section, expected.value, requested, reset, zh);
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
    let committed = false;
    try {
      check();
      const section = rendererSectionName(claim.section);
      if (claim.write) {
        const { interactionId, reset } = claim.write;
        const expected = rendererStateFromWire(section, claim.write.expected);
        const requested = rendererValueFromWire(section, claim.write.requested);
        deadline = Math.min(deadline, await approvals.take(interactionId, claim.sessionId, section, expected, requested, reset));
        check();
        const themeChanged = "theme" in requested && "theme" in expected.value && requested.theme !== expected.value.theme;
        await host.mutate(themeChanged, async () => {
          check();
          const saved = await local.commitRendererSettings({ section, expected, check, ownerId: host.ownerId }, requested);
          committed = true;
          check();
          await host.publish(saved, themeChanged);
        });
      }
      const state = await local.readRendererSettings(section, check, host.ownerId);
      check();
      await client.replyRendererSettings({ ...identity, result: { case: "state", value: rendererStateWire(section, state) } }, { signal });
    } catch {
      // A lost acknowledgement after a commit must remain outcome-unknown.
      if (!committed && !signal.aborted) {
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
