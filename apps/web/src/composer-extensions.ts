import {
  ExtensionService, EXTENSION_COMPOSER_FILE_LIMIT, EXTENSION_COMPOSER_FILE_COUNT, EXTENSION_COMPOSER_PART_LIMIT,
  type ExtensionComposerFilePart
} from "@joko/contracts";
import type { Client } from "@connectrpc/connect";
import type { ExtensionComposerRequest, ExtensionComposerResponse } from "./model.js";

type Service = Pick<Client<typeof ExtensionService>, "callExtensionComposerProvider" | "pushExtensionComposerAttachment">;
const checkFile = (name: string, type: string, size: number) => {
  if (!name.trim() || name.length > 200 || name === "." || name === ".." || /[/\\:\p{Cc}\p{Cf}]/u.test(name)
    || type.length > 256 || /[\p{Cc}\p{Cf}]/u.test(type) || !Number.isSafeInteger(size) || size < 1 || size > EXTENSION_COMPOSER_FILE_LIMIT)
    throw new Error("Invalid composer file.");
};

/** A partial stream never alters the draft. The terminal message and clean
 * completion of this exact connection are both required. */
export async function callExtensionComposer(client: Service, input: ExtensionComposerRequest,
  signal: AbortSignal, connection: AbortSignal): Promise<ExtensionComposerResponse> {
  const request = AbortSignal.any([signal, connection]);
  const provider = { extensionId: input.extensionId, expectedRevision: { value: input.revision }, sessionId: input.sessionId,
    expectedSessionGeneration: input.generation, contributionId: input.id };
  let uploadId: string | undefined;
  try {
    request.throwIfAborted();
    if (input.kind === "attachment") {
      const file = input.file;
      checkFile(file.name, file.type, file.size);
      for (let offset = 0; offset < file.size; offset += EXTENSION_COMPOSER_PART_LIMIT) {
        const data = new Uint8Array(await file.slice(offset, offset + EXTENSION_COMPOSER_PART_LIMIT).arrayBuffer());
        request.throwIfAborted();
        const receipt = await client.pushExtensionComposerAttachment({
          provider, uploadId, part: { name: file.name, size: file.size, mimeType: file.type, offset, data }
        }, { signal: request });
        if (!receipt.uploadId || uploadId && uploadId !== receipt.uploadId) throw new Error("Invalid upload receipt.");
        uploadId = receipt.uploadId;
        request.throwIfAborted();
      }
    }
    const files: File[] = [];
    let incoming: { info: ExtensionComposerFilePart; bytes: Uint8Array<ArrayBuffer>; offset: number } | undefined;
    let response: ExtensionComposerResponse | undefined;
    const stream = client.callExtensionComposerProvider({ provider, input: input.kind === "completion"
      ? { case: "completion", value: { trigger: input.trigger, query: input.query } } : { case: "uploadId", value: uploadId! }
    }, { signal: request });
    for await (const { event } of stream) {
      request.throwIfAborted();
      if (response) throw new Error("Unexpected data after composer result.");
      if (event.case === "part") {
        const part = event.value;
        checkFile(part.name, part.mimeType, part.size);
        if (input.kind !== "attachment" || files.length >= EXTENSION_COMPOSER_FILE_COUNT) throw new Error("Unexpected composer file.");
        incoming ??= { info: part, bytes: new Uint8Array(part.size), offset: 0 };
        const { info, bytes, offset } = incoming;
        if (part.name !== info.name || part.size !== info.size || part.mimeType !== info.mimeType || offset !== part.offset
          || !part.data.length || part.data.length > EXTENSION_COMPOSER_PART_LIMIT || offset + part.data.length > info.size)
          throw new Error("Invalid composer file transfer.");
        bytes.set(part.data, offset);
        incoming.offset += part.data.length;
        if (incoming.offset === info.size) {
          files.push(new File([bytes], info.name, { type: info.mimeType }));
          incoming = undefined;
        }
      } else if (event.case === "result") {
        const { items, handled, text, fileCount } = event.value;
        if (incoming || fileCount !== files.length || !handled && (text !== undefined || fileCount || items.length)
          || input.kind === "completion" && text !== undefined || input.kind === "attachment" && items.length
          || (text?.length ?? 0) > 128000 || items.length > 8 || new Set(items.map(item => item.id)).size !== items.length
          || items.some(item => !item.id || item.id.length > 64 || !item.label.trim() || item.label.length > 200
            || item.insertText.length > 32768 || (item.description?.length ?? 0) > 2000)) throw new Error("Invalid composer result.");
        response = { handled, files, items: items.map(({ id, label, insertText, description }) =>
          ({ id, label, insertText, ...(description !== undefined && { description }) })), ...(text !== undefined && { text }) };
      } else throw new Error("Unknown composer response.");
    }
    request.throwIfAborted();
    if (!response) throw new Error("Incomplete composer result.");
    uploadId = undefined;
    return response;
  } finally {
    if (uploadId && !connection.aborted) {
      void client.pushExtensionComposerAttachment({ provider, uploadId, discard: true },
        { signal: AbortSignal.any([connection, AbortSignal.timeout(5_000)]) }).catch(() => undefined);
    }
  }
}
