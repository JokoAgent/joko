import { createHash, createHmac, randomBytes } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { ExtensionMessageDisplaySchema, extensionMessagePermission, type ExtensionMessageDisplay,
  type ExtensionMessagePermission, type ExtensionMessageViewBinding } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { z } from "zod";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import type { ExtensionHostAction } from "./extension-host-actions.js";

const signingKey = randomBytes(32);
type MessageOwner = Pick<ExtensionHostAction, "extensionId" | "revision" | "sessionId" | "generation" | "id" | "connectionId">;
type MessageTarget = ExtensionMessageViewBinding["target"];

function sign(owner: MessageOwner, target: MessageTarget, kind: "view" | "message" | "display", value: unknown) {
  return createHmac("sha256", signingKey).update(JSON.stringify([kind, owner.connectionId, owner.sessionId,
    owner.generation.toString(), owner.extensionId, owner.revision.toString(), owner.id,
    target.eventId, target.clientId, target.sourceSha256, value])).digest("hex");
}

export function acceptsMessageView(owner: MessageOwner, view: ExtensionMessageViewBinding): boolean {
  return view.token === sign(owner, view.target, "view", view.viewId);
}

/** A rendered block is client input like an explicit selection. Never substitute
 * stored Markdown, thinking, attachment URLs or prior versions for that input. */
export function assertMessageSource(store: OperationalStore, sessionId: string, generation: bigint, target: MessageTarget) {
  const { eventId, clientId, sourceSha256 } = target;
  if (!eventId || eventId.length > 512 || !clientId.trim() || clientId.length > 256 || !/^[0-9a-f]{64}$/u.test(sourceSha256))
    throw new Error("Missing message identity.");
  const origin = store.findVisibleSessionMessageOrigin({ sessionId, eventId, role: "assistant", includeRetainedContext: false });
  const event = origin?.messageId === clientId && origin.eventId === eventId ? store.findEvent(eventId) : undefined;
  const message = event?.payload;
  if (!event || event.sessionId !== sessionId || BigInt(event.generation) !== generation
    || message?.type !== "message_complete" || message.role !== "assistant"
    || message.partnerPrivateOrigin || message.taskMessageOrigin || message.collaborationReportOrigin || message.partnerPackageOpening)
    throw new Error("The assistant message is no longer available.");
  const presentation = store.findEvent("assistant-presentation:" + eventId)?.payload;
  if (presentation && (presentation.type !== "assistant_message_presentation_changed" || presentation.card
    || presentation.completionEventId !== eventId || presentation.messageId !== clientId))
    throw new Error("Unavailable assistant presentation.");
  const text = presentation?.text ?? message.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("");
  if (!text.trim() || createHash("sha256").update(text).digest("hex") !== sourceSha256)
    throw new Error("The assistant reply changed.");
}

const validBlock = /^\d{1,8}\.\d{1,6}$/u;
const bodyKinds = new Set(["heading", "paragraph", "listItem", "quote", "tableCell", "math", "code"]);
const spanKinds = new Set(["code", "image", "link", "math"]);
const index = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
export function projectMessageAction(request: ExtensionHostAction, extension: ExtensionCatalogDescriptor,
  access: ExtensionMessagePermission, store: OperationalStore) {
  const input = request.message;
  if (!input?.target || request.kind !== "contribution" || request.composer || request.list || request.selectedText !== undefined
    || request.value !== undefined || request.selectionToken !== undefined || input.blocks.length > 8192
    || !extension.permissions.some(item => item.id === extensionMessagePermission(access) && item.granted))
    throw new Error("Message access is unavailable.");
  assertMessageSource(store, request.sessionId, request.generation, input.target);
  const known = new Set<string>();
  let total = 0, count = 0;
  const blocks = input.blocks.map(({ id, kind, text, table, row, column, spans }) => {
    if (!validBlock.test(id) || known.has(id) || !bodyKinds.has(kind) || (total += text.length) > 1024 * 1024
      || (count += spans.length) > 32768 || (kind === "tableCell"
        ? ![table, row, column].every(index) : [table, row, column].some(value => value !== undefined)))
      throw new Error("Invalid assistant block.");
    known.add(id);
    return { id, kind, text, ...(kind === "tableCell" ? { table, row, column } : {}),
      ...(spans.length ? { spans: spans.map(({ kind, start, end }) => {
        if (!spanKinds.has(kind) || !index(start) || !index(end) || start > end || end > text.length)
          throw new Error("Invalid assistant span.");
        return { kind, start, end };
      }) } : {}) };
  });
  const version = sign(request, input.target, "message", blocks);
  // The tool version can appear in the approval prompt. Only a completed
  // action can issue the distinct version accepted by the refresh path.
  if (input.refreshVersion !== undefined && (input.refreshVersion !== sign(request, input.target, "display", version) || access === "read"))
    throw new Error("The previous message action expired.");
  return { clientId: input.target.clientId, role: "assistant", version, blocks };
}

const display = z.strictObject({
  version: z.string().regex(/^[0-9a-f]{64}$/u), busy: z.boolean().optional(),
  items: z.array(z.strictObject({ block: z.string().regex(validBlock),
    position: z.union([z.enum(["before", "after", "replace"]), z.number().int().nonnegative()]),
    text: z.string().optional(), view: z.string().optional() })).max(8192)
});

export function projectMessageDisplay(request: ExtensionHostAction, extension: ExtensionCatalogDescriptor,
  message: ReturnType<typeof projectMessageAction>, raw: unknown, redact: (text: string) => string): ExtensionMessageDisplay {
  const access = extension.hostUi?.contributions.find(control => control.id === request.id)?.messageAccess;
  const target = request.message?.target;
  const result = display.parse(raw);
  if (!target || !access || access === "read" || result.version !== message.version)
    throw new Error("Unexpected message display.");
  const blocks = new Map(message.blocks.map(block => [block.id, block]));
  let total = 0, views = 0;
  return create(ExtensionMessageDisplaySchema, {
    version: sign(request, target, "display", message.version), busy: !!result.busy,
    items: result.items.map(({ block, position, text, view }) => {
      const current = blocks.get(block);
      const offset = typeof position === "number" ? position : undefined;
      if (!current || (position === "replace" && access !== "transform")
        || (text === undefined ? !view : (total += text.length) > 512 * 1024)
        || (view !== undefined && (++views > 4 || !extension.hostUi?.views.some(page => page.id === view && page.scope === "task")))
        || (offset !== undefined && (view !== undefined || offset > current.text.length
          || current.kind === "math" || current.kind === "code"
          || current.spans?.some(span => span.start < offset && offset < span.end)
          || offset > 0 && /[\uD800-\uDBFF]/u.test(current.text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/u.test(current.text.charAt(offset)))))
        throw new Error("Invalid message addition.");
      return { block, position: typeof position === "number" ? { case: "offset" as const, value: position }
        : { case: "edge" as const, value: position }, ...(text !== undefined && { text: redact(text) }),
        ...(view && { view: { target, viewId: view, token: sign(request, target, "view", view) } }) };
    })
  });
}
