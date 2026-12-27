import { randomUUID } from "node:crypto";
import {
  EXTENSION_COMPOSER_FILE_LIMIT, EXTENSION_COMPOSER_PART_LIMIT, EXTENSION_COMPOSER_FILE_COUNT,
  isExtensionHostUiId, type ExtensionComposerProvider, type PushExtensionComposerAttachmentRequest,
  type CallExtensionComposerProviderRequest, type ExtensionComposerFilePart
} from "@joko/contracts";
import { ComposerTransfer, composerFileInfo, type ComposerInput, type ComposerReply, type ComposerFile } from "./extension-composer.js";
import type { ExtensionHostAction } from "./extension-host-actions.js";

interface Upload {
  readonly file: ComposerFile;
  readonly connectionId: string;
  readonly owner: string;
  readonly revoke: () => void;
  timer: NodeJS.Timeout;
  offset: number;
}
const idle = 60_000;
const budget = (EXTENSION_COMPOSER_FILE_COUNT + 1) * EXTENSION_COMPOSER_FILE_LIMIT;
const ownerOf = (request: ExtensionHostAction) => JSON.stringify([request.connectionId, request.extensionId,
  String(request.revision), request.sessionId, String(request.generation), request.id]);

export function composerProvider(provider: ExtensionComposerProvider | undefined, connectionId: string,
  signal: AbortSignal, assertCurrent: () => void): ExtensionHostAction {
  signal.throwIfAborted(); assertCurrent();
  if (!provider?.extensionId || !provider.expectedRevision || !provider.sessionId || !isExtensionHostUiId(provider.contributionId))
    throw new Error("Missing composer provider.");
  return {
    connectionId, signal, assertCurrent, extensionId: provider.extensionId, revision: provider.expectedRevision.value,
    sessionId: provider.sessionId, generation: provider.expectedSessionGeneration, kind: "contribution", id: provider.contributionId
  };
}

/** Connection-bound, one-use input buffer. Uploads and tool outputs share a
 * single memory budget, including the time spent waiting for approval. */
export class ExtensionComposerUploads {
  readonly #uploads = new Map<string, Upload>();
  #bytes = 0;
  #reserve(size: number) {
    if (this.#bytes + size > budget) throw new Error("Composer file capacity exceeded.");
    this.#bytes += size;
  }
  #take(id: string) {
    const upload = this.#uploads.get(id);
    if (!upload) return;
    this.#uploads.delete(id);
    clearTimeout(upload.timer);
    upload.revoke();
    return upload;
  }
  #drop(id: string) { this.#bytes -= this.#take(id)?.file.size ?? 0; }
  close() { for (const id of this.#uploads.keys()) this.#drop(id); }

  push(action: ExtensionHostAction, request: Pick<PushExtensionComposerAttachmentRequest, "part" | "discard" | "uploadId">,
    onRevoked: (listener: () => void) => () => void) {
    action.assertCurrent();
    const { part, uploadId } = request;
    const owner = ownerOf(action);
    const id = uploadId ?? randomUUID();
    let upload = this.#uploads.get(id);
    if (uploadId !== undefined && (!upload || upload.owner !== owner)) throw new Error("Unknown upload.");
    if (request.discard) {
      if (!upload || part) throw new Error("Invalid discard.");
      this.#drop(id);
      return id;
    }
    const info = composerFileInfo.parse(part);
    if (!part || !part.data.length || part.data.length > EXTENSION_COMPOSER_PART_LIMIT || !Number.isSafeInteger(part.offset)
      || part.offset !== (upload?.offset ?? 0) || part.offset + part.data.length > info.size
      || upload && (info.name !== upload.file.name || info.mimeType !== upload.file.mimeType || info.size !== upload.file.size))
      throw new Error("Invalid attachment part.");
    if (!upload) {
      if (this.#uploads.size >= 32 || [...this.#uploads.values()].filter(item => item.connectionId === action.connectionId).length >= 4)
        throw new Error("Too many pending uploads.");
      this.#reserve(info.size);
      try {
        const bytes = Buffer.alloc(info.size);
        const revoke = onRevoked(() => this.#drop(id));
        upload = { owner, file: { ...info, bytes }, connectionId: action.connectionId, offset: 0, revoke,
          timer: setTimeout(() => this.#drop(id), idle).unref() };
        this.#uploads.set(id, upload);
      } catch (error) { this.#bytes -= info.size; throw error; }
    }
    try {
      action.assertCurrent();
      upload.file.bytes.set(part.data, part.offset);
      upload.offset += part.data.length;
      upload.timer.refresh();
      return id;
    } catch (error) { this.#drop(id); throw error; }
  }

  async *call(action: ExtensionHostAction, input: CallExtensionComposerProviderRequest["input"],
    run: (call: ExtensionHostAction) => Promise<ComposerReply>) {
    action.assertCurrent();
    let reserved = 0;
    let transfer: ComposerTransfer | undefined;
    const reserve = (size: number) => { this.#reserve(size); reserved += size; };
    try {
      let composer: ComposerInput;
      if (input.case === "uploadId") {
        const upload = this.#uploads.get(input.value);
        if (!upload || upload.owner !== ownerOf(action) || upload.offset !== upload.file.size)
          throw new Error("Missing or incomplete upload.");
        this.#take(input.value);
        reserved = upload.file.size;
        transfer = new ComposerTransfer(upload.file, reserve);
        composer = { type: "attachment", transfer };
      } else if (input.case === "completion") {
        composer = { type: "completion", query: input.value };
      } else throw new Error("Missing composer input.");
      const result = await run({ ...action, composer });
      for (const file of result.files) {
        const { name, mimeType, size } = file;
        for (let offset = 0; offset < size; offset += EXTENSION_COMPOSER_PART_LIMIT) {
          action.assertCurrent(); result.assertCurrent();
          const part: Omit<ExtensionComposerFilePart, "$typeName"> = {
            name, mimeType, size, offset, data: file.bytes.subarray(offset, offset + EXTENSION_COMPOSER_PART_LIMIT)
          };
          yield { event: { case: "part" as const, value: part } };
        }
      }
      action.assertCurrent(); result.assertCurrent();
      yield { event: { case: "result" as const, value: {
        items: result.items, handled: result.handled, ...(result.text !== undefined && { text: result.text }), fileCount: result.files.length
      } } };
    } finally { transfer?.close(); this.#bytes -= reserved; }
  }
}
