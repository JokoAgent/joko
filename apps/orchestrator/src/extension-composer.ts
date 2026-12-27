import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  EXTENSION_COMPOSER_FILE_COUNT, EXTENSION_COMPOSER_FILE_LIMIT, EXTENSION_COMPOSER_PART_LIMIT,
  extensionComposerAccepts, type ExtensionComposerQuery
} from "@joko/contracts";
import type { ExtensionHostUiContribution } from "./extension-surface-manifest.js";
import type { BridgeToolCallResult } from "./mcp-router.js";

const name = z.string().min(1).max(200).refine(value =>
  value.trim() !== "" && value !== "." && value !== ".." && !/[/\\:\p{Cc}\p{Cf}]/u.test(value));
export const composerFileInfo = z.object({
  name, mimeType: z.string().max(256).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value)),
  size: z.number().int().min(1).max(EXTENSION_COMPOSER_FILE_LIMIT)
});
export type ComposerFileInfo = z.infer<typeof composerFileInfo>;
export interface ComposerFile extends ComposerFileInfo { readonly bytes: Buffer }
const item = z.object({
  id: z.string().min(1).max(64), label: z.string().max(200).refine(value => !!value.trim()),
  insertText: z.string().max(32768), description: z.string().max(2000).optional()
});
const attachment = z.object({
  handled: z.boolean(), text: z.string().max(128000).optional(),
  files: z.array(z.object({ type: z.literal("resource_link"), uri: z.string().max(256), name })).max(EXTENSION_COMPOSER_FILE_COUNT).optional()
});
const newUri = () => "handoff:" + randomUUID();
const transferRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read"), uri: z.string(), offset: z.number().int().nonnegative() }),
  composerFileInfo.extend({ kind: z.literal("create") }),
  z.object({ kind: z.literal("append"), uri: z.string(), offset: z.number().int().nonnegative(),
    data: z.string().min(4).max(4 * Math.ceil(EXTENSION_COMPOSER_PART_LIMIT / 3)) })
]);

/** This capability is reachable only from the originating live tool call.
 * No disk path, workspace handle or previously issued link is accepted. */
export class ComposerTransfer {
  readonly uri = newUri();
  readonly #output = new Map<string, { file: ComposerFile; offset: number }>();
  #source: ComposerFile | undefined;
  constructor(input: ComposerFile, private readonly reserve: (size: number) => void) { this.#source = input; }
  get input(): ComposerFile {
    if (!this.#source) throw new Error("The composer transfer is closed.");
    return this.#source;
  }
  close() {
    this.#source = undefined;
    this.#output.clear();
  }

  request(raw: unknown) {
    if (!this.#source) throw new Error("The composer transfer is closed.");
    const part = transferRequest.parse(raw);
    if (part.kind === "read") {
      if (part.uri !== this.uri || part.offset >= this.input.size) throw new Error("Invalid input receipt.");
      return this.input.bytes.subarray(part.offset, part.offset + EXTENSION_COMPOSER_PART_LIMIT).toString("base64");
    }
    if (part.kind === "create") {
      if (this.#output.size >= EXTENSION_COMPOSER_FILE_COUNT) throw new Error("Too many attachments.");
      this.reserve(part.size);
      const uri = newUri();
      this.#output.set(uri, { file: { ...composerFileInfo.parse(part), bytes: Buffer.alloc(part.size) }, offset: 0 });
      return uri;
    }
    const target = this.#output.get(part.uri);
    const bytes = Buffer.from(part.data, "base64");
    if (!target || target.offset !== part.offset || !bytes.length || bytes.length > EXTENSION_COMPOSER_PART_LIMIT
      || bytes.toString("base64") !== part.data || target.offset + bytes.length > target.file.size)
      throw new Error("Invalid attachment chunk.");
    bytes.copy(target.file.bytes, target.offset);
    target.offset += bytes.length;
    return target.offset;
  }

  file(uri: string, title: string): ComposerFile {
    if (uri === this.uri) return { ...this.input, name: title };
    const output = this.#output.get(uri);
    if (!output || output.offset !== output.file.size) throw new Error("Missing attachment receipt.");
    return { ...output.file, name: title };
  }
}

export type ComposerInput = { type: "completion"; query: Pick<ExtensionComposerQuery, "trigger" | "query"> }
  | { type: "attachment"; transfer: ComposerTransfer };

export function composerArguments(control: ExtensionHostUiContribution | undefined, input?: ComposerInput) {
  if (control?.position === "composer.completion") {
    if (input?.type !== "completion" || !control.trigger || input.query.trigger !== control.trigger
      || typeof input.query.query !== "string" || input.query.query.length > 32768) throw new Error("Invalid completion query.");
    return { trigger: control.trigger, query: input.query.query };
  }
  if (control?.position === "composer.attachment") {
    if (input?.type !== "attachment" || !control.accept) throw new Error("Missing attachment.");
    const { input: file, uri } = input.transfer;
    if (!extensionComposerAccepts(control.accept, file.name, file.mimeType) || file.size !== file.bytes.length)
      throw new Error("Unexpected attachment.");
    return { attachment: { ...composerFileInfo.parse(file), uri } };
  }
  if (input) throw new Error("Not a composer provider.");
  return {};
}

export interface ComposerReply {
  readonly assertCurrent: () => void;
  readonly handled: boolean;
  readonly text?: string;
  readonly files: ComposerFile[];
  readonly items: z.infer<typeof item>[];
}

export function composerResult(input: ComposerInput, result: BridgeToolCallResult, assertCurrent: () => void): ComposerReply {
  assertCurrent();
  if (result.isError) throw new Error("The composer tool failed.");
  const text = result.content.find((block): block is { type: "text"; text: string } =>
    !!block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string");
  let value: unknown = result.structuredContent;
  if (!value && text?.type === "text" && typeof text.text === "string") {
    const content = JSON.parse(text.text) as { result?: unknown };
    value = typeof content?.result === "string" ? JSON.parse(content.result) : content;
  }
  if (input.type === "completion") {
    const items: ComposerReply["items"] = [];
    for (const raw of z.object({ items: z.array(z.unknown()) }).parse(value).items.slice(0, 8)) {
      const parsed = item.safeParse(raw);
      if (parsed.success && !items.some(existing => existing.id === parsed.data.id)) items.push(parsed.data);
    }
    return { assertCurrent, items, handled: true, files: [] };
  }
  if (z.object({ handled: z.boolean() }).parse(value).handled === false)
    return { assertCurrent, items: [], files: [], handled: false };
  const output = attachment.parse(value);
  const files = (output.files ?? []).map(link => input.transfer.file(link.uri, link.name));
  return { assertCurrent, items: [], files, handled: true, ...(output.text !== undefined && { text: output.text }) };
}
