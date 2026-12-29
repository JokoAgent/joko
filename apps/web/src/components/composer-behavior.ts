import type { JSONContent } from "@tiptap/core";
import { queuePauseForStopReason } from "@joko/contracts";
import type { ComposerFollowUpBehavior, ComposerSendShortcutPreference } from "../local-state.js";
import type { AppController } from "../controller.js";
import type { BackendView, DeliveryMode, QueueItemView } from "../model.js";

export type ComposerEnterIntent = "queue" | "steer" | "native" | "ignore" | null;
export type ComposerSubmissionKind = "send" | "bash" | "reset" | "review";
export type ComposerEscapeIntent = "collapseQueue" | "stopRun" | "stopShell" | "exitShell" | null;
export type ComposerPaletteKeyIntent =
  | { readonly kind: "move"; readonly index: number }
  | { readonly kind: "select"; readonly index: number }
  | { readonly kind: "close" }
  | null;
export type ComposerHistoryKeyIntent = { readonly index: number } | null;
export type TypedComposerPalette = "commands" | "mention" | null;
export interface UserShellDraft {
  readonly command: string;
  readonly excludeFromContext: boolean;
  readonly prefix: "none" | "include" | "exclude";
}

export interface ComposerAttachmentPolicy {
  readonly images: boolean;
  readonly imageMetadataOnly?: true;
  readonly files: boolean;
  readonly maximumItems?: number;
  readonly maximumBytes?: number;
}

export interface ComposerQueueWindow<T> {
  readonly items: readonly T[];
  readonly collapsible: boolean;
  readonly hiddenCount: number;
}

export type QueueReorderShortcutIntent =
  | { readonly placement: "first" | "last" }
  | { readonly placement: "before" | "after"; readonly anchorIndex: number };

export function resolveQueueReorderShortcut(key: string, index: number, count: number): QueueReorderShortcutIntent | null {
  if (!Number.isInteger(index) || !Number.isInteger(count) || count <= 1 || index < 0 || index >= count) return null;
  if (key === "ArrowUp" && index > 0) return { placement: "before", anchorIndex: index - 1 };
  if (key === "ArrowDown" && index < count - 1) return { placement: "after", anchorIndex: index + 1 };
  if (key === "Home" && index > 0) return { placement: "first" };
  if (key === "End" && index < count - 1) return { placement: "last" };
  return null;
}

export function composerQueueWindow<T>(items: readonly T[], expanded: boolean, collapseAt = 5, collapsedCount = 3): ComposerQueueWindow<T> {
  const collapsible = items.length >= collapseAt;
  const visibleCount = collapsible && !expanded ? Math.min(collapsedCount, items.length) : items.length;
  return {
    items: items.slice(0, visibleCount),
    collapsible,
    hiddenCount: Math.max(0, items.length - visibleCount)
  };
}

export interface ComposerEnterEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
}

export interface ComposerEscapeEvent {
  readonly key: string;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly paletteTarget: boolean;
}

/** Composer priority: disclosure first, then active work, then Shell mode. */
export function resolveComposerEscapeIntent(
  event: ComposerEscapeEvent,
  context: {
    readonly queueExpanded: boolean;
    readonly canStopRun: boolean;
    readonly shellRunning: boolean;
    readonly shellMode: boolean;
  }
): ComposerEscapeIntent {
  if (event.key !== "Escape" || event.repeat || event.isComposing || event.paletteTarget) return null;
  if (context.queueExpanded) return "collapseQueue";
  if (context.canStopRun) return "stopRun";
  if (context.shellRunning) return "stopShell";
  if (context.shellMode) return "exitShell";
  return null;
}

export interface ComposerOwnershipToken {
  readonly sessionId: string;
  readonly generation: number;
  readonly draftRevision: number;
}

export function preferredComposerDeliveryMode(
  supported: readonly DeliveryMode[], preference: ComposerFollowUpBehavior, saved?: DeliveryMode
): DeliveryMode | undefined {
  if (saved && supported.includes(saved)) return saved;
  if (supported.includes("prompt")) return "prompt";
  const desired = preference === "steer" ? "steer" : "followUp";
  return supported.includes(desired) ? desired : supported[0];
}

export function multilineComposerText(text: string): boolean {
  if (/[\r\n]/u.test(text)) return true;
  const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
  return !!opening && (opening[1]![0] === "~" || !opening[2]!.includes("`"));
}

// A wrapped line is still one line. An attachment or folded paste is an
// atomic chip even when its private contents contain several paragraphs.
export function multilineComposerDocument(doc: JSONContent, voiceText = ""): boolean {
  if (multilineComposerText(voiceText) || (doc.content?.length ?? 0) > 1) return true;
  const first = doc.content?.[0];
  if (!first) return false;
  if (first.type === "bulletList" || first.type === "orderedList" || first.type === "codeBlock") return true;
  const paragraph = first.content?.map(item => item.type === "hardBreak" ? "\n" : item.type === "text" ? item.text : "\ufffc");
  return multilineComposerText(paragraph?.join("") ?? "");
}

export function textComposerEnter(event: KeyboardEvent, preference: ComposerSendShortcutPreference, text: string) {
  if (event.key !== "Enter" || event.keyCode === 229) return null;
  return resolveComposerEnterIntent(event, preference, {
    turnRunning: false, platform: currentComposerPlatform(), multiline: preference === "smart" && multilineComposerText(text)
  });
}

export function resolveComposerEnterIntent(
  event: ComposerEnterEvent,
  preference: ComposerSendShortcutPreference,
  options: { readonly turnRunning: boolean; readonly multiline?: boolean; readonly platform?: string; readonly followUpBehavior?: ComposerFollowUpBehavior; readonly alternateOnModifier?: boolean }
): ComposerEnterIntent {
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return null;
  if (event.isComposing) return "native";

  const hasModifier = hasComposerModifier(event, options.platform);
  const requiresModifier = preference === "modifier-enter" || preference === "smart" && options.multiline;
  if (requiresModifier && !hasModifier) return "native";
  if (event.repeat) return "ignore";
  if (!options.turnRunning) return "queue";
  const mode = options.followUpBehavior ?? "queue";
  const alternate = options.alternateOnModifier ?? options.followUpBehavior === undefined;
  if (preference === "enter" && hasModifier && alternate) return mode === "queue" ? "steer" : "queue";
  return mode;
}

export function getComposerSendShortcutLabel(preference: ComposerSendShortcutPreference, platform?: string, multiline = false): string {
  if (preference === "enter" || preference === "smart" && !multiline) return "Enter";
  return isMacPlatform(platform) ? "⌘+Enter" : "Ctrl+Enter";
}

export function hasComposerModifier(event: { readonly ctrlKey?: boolean; readonly metaKey?: boolean }, platform?: string): boolean {
  return event.ctrlKey === true || (isMacPlatform(platform) && event.metaKey === true);
}

export function currentComposerPlatform(): string | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.platform;
}

export function resolveComposerPaletteKey(key: string, activeIndex: number, itemCount: number): ComposerPaletteKeyIntent {
  if (key === "Escape") return { kind: "close" };
  if (itemCount <= 0) return null;
  const current = Math.min(Math.max(activeIndex, 0), itemCount - 1);
  if (key === "Home") return { kind: "move", index: 0 };
  if (key === "End") return { kind: "move", index: itemCount - 1 };
  if (key === "ArrowDown") return { kind: "move", index: (current + 1) % itemCount };
  if (key === "ArrowUp") return { kind: "move", index: (current - 1 + itemCount) % itemCount };
  if (key === "Enter" || key === "Tab") return { kind: "select", index: current };
  return null;
}

export function resolveTypedComposerPalette(text: string, isComposing: boolean, bashMode: boolean): TypedComposerPalette {
  if (isComposing || bashMode) return null;
  if (text === "/") return "commands";
  if (text === "@") return "mention";
  return null;
}

/** Supports Pi's `!` / `!!` shell prefixes alongside the graphical Shell toggle. */
export function resolveUserShellDraft(
  text: string,
  shellMode: boolean,
  explicitExcludeFromContext: boolean
): UserShellDraft | null {
  const value = text;
  if (value.startsWith("!!")) {
    return { command: value.slice(2).trim(), excludeFromContext: true, prefix: "exclude" };
  }
  if (value.startsWith("!")) {
    return {
      command: value.slice(1).trim(),
      excludeFromContext: explicitExcludeFromContext,
      prefix: "include"
    };
  }
  if (!shellMode) return null;
  return { command: text.trim(), excludeFromContext: explicitExcludeFromContext, prefix: "none" };
}

export function resolveComposerAttachmentPolicy(
  backend: BackendView | undefined,
  modelSupportsImages: boolean | undefined
): ComposerAttachmentPolicy {
  const image = backend?.capabilities.get("input.image");
  const metadata = backend?.capabilities.get("input.image_metadata");
  const file = backend?.capabilities.get("input.file");
  const imageMetadataOnly = image?.supported === false && metadata?.supported === true;
  const images = imageMetadataOnly || image?.supported === true && modelSupportsImages === true;
  const files = file?.supported === true;
  const limits = [imageMetadataOnly ? metadata : images ? image : undefined, files ? file : undefined];
  const itemLimits = limits.flatMap((capability) => capability?.maximumItems === undefined ? [] : [capability.maximumItems]);
  const byteLimits = limits.flatMap((capability) => capability?.maximumBytes === undefined ? [] : [capability.maximumBytes]);
  return {
    images,
    ...(imageMetadataOnly && { imageMetadataOnly: true }),
    files,
    ...(itemLimits.length > 0 ? { maximumItems: Math.min(...itemLimits) } : {}),
    ...(byteLimits.length > 0 ? { maximumBytes: Math.min(...byteLimits) } : {})
  };
}

export function hasPendingComposerQueueItems(items: readonly QueueItemView[], sessionId: string): boolean {
  return items.some((item) => item.sessionId === sessionId && (
    item.state === "accepted"
    || item.state === "dispatching"
    || item.state === "dispatchUnknown"
  ));
}

export function resolveComposerHistoryKey(
  key: string,
  text: string,
  activeIndex: number,
  historyLength: number,
  activeEntryUnmodified: boolean
): ComposerHistoryKeyIntent {
  if (historyLength <= 0 || (key !== "ArrowUp" && key !== "ArrowDown")) return null;
  if (activeIndex >= 0 && !activeEntryUnmodified) return null;
  if (key === "ArrowUp") {
    if (activeIndex === -1 && text.trim() !== "") return null;
    const next = Math.min(activeIndex + 1, historyLength - 1);
    return next === activeIndex ? null : { index: next };
  }
  if (activeIndex < 0) return null;
  return { index: activeIndex - 1 };
}

export async function pauseQueueThenAbort(
  controller: Pick<AppController, "abort" | "pauseQueue">,
  sessionId: string,
  runId: string,
  hasPendingQueueItems: boolean,
  queueAlreadyPaused: boolean
): Promise<void> {
  if (hasPendingQueueItems && !queueAlreadyPaused) await controller.pauseQueue(sessionId, queuePauseForStopReason);
  await controller.abort(runId);
}

export async function pauseQueueThenAbortRetry(
  controller: Pick<AppController, "abortRetry" | "pauseQueue">,
  sessionId: string,
  runId: string,
  hasPendingQueueItems: boolean,
  queueAlreadyPaused: boolean
): Promise<void> {
  if (hasPendingQueueItems && !queueAlreadyPaused) await controller.pauseQueue(sessionId);
  await controller.abortRetry(runId);
}

export class ComposerOperationGuard {
  readonly #draftRevisions = new Map<string, number>();
  readonly #submissions = new Map<string, ComposerSubmissionKind>();
  #activeSessionId: string | undefined;
  #generation = 0;

  activate(sessionId: string): void {
    if (this.#activeSessionId === sessionId) return;
    this.#activeSessionId = sessionId;
    this.#generation += 1;
  }

  capture(sessionId: string): ComposerOwnershipToken {
    if (this.#activeSessionId !== sessionId) throw new Error("Composer ownership must be captured for the active session.");
    return { sessionId, generation: this.#generation, draftRevision: this.draftRevision(sessionId) };
  }

  markDraftEdited(sessionId: string): void {
    this.#draftRevisions.set(sessionId, this.draftRevision(sessionId) + 1);
  }

  ownsActivation(token: ComposerOwnershipToken): boolean {
    return this.#activeSessionId === token.sessionId && this.#generation === token.generation;
  }

  draftUnchanged(token: ComposerOwnershipToken): boolean {
    return this.draftRevision(token.sessionId) === token.draftRevision;
  }

  /**
   * Atomically consume the draft revision captured by one accepted operation.
   * Advancing the revision also fences draft reads and autosaves that began
   * before acceptance, including an A -> B -> A route round trip.
   */
  consumeUnchangedDraft(token: ComposerOwnershipToken): boolean {
    if (!this.draftUnchanged(token)) return false;
    this.#draftRevisions.set(token.sessionId, token.draftRevision + 1);
    return true;
  }

  beginSubmission(sessionId: string, kind: ComposerSubmissionKind): boolean {
    if (this.#submissions.has(sessionId)) return false;
    this.#submissions.set(sessionId, kind);
    return true;
  }

  finishSubmission(sessionId: string, kind: ComposerSubmissionKind): void {
    if (this.#submissions.get(sessionId) === kind) this.#submissions.delete(sessionId);
  }

  activeSubmission(sessionId: string): ComposerSubmissionKind | undefined {
    return this.#submissions.get(sessionId);
  }

  get activeSessionId(): string | undefined {
    return this.#activeSessionId;
  }

  private draftRevision(sessionId: string): number {
    return this.#draftRevisions.get(sessionId) ?? 0;
  }
}

function isMacPlatform(platform: string | undefined): boolean {
  return /darwin|mac|iphone|ipad/i.test(platform ?? "");
}
