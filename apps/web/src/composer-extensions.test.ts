import { create } from "@bufbuild/protobuf";
import {
  CallExtensionComposerProviderResponseSchema, EXTENSION_COMPOSER_PART_LIMIT,
  PushExtensionComposerAttachmentResponseSchema
} from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { callExtensionComposer } from "./composer-extensions.js";

const owner = { extensionId: "plugin", revision: 3n, sessionId: "task", generation: 1n, id: "convert" };
const input = { ...owner, kind: "attachment" as const, file: new File([new Uint8Array(EXTENSION_COMPOSER_PART_LIMIT + 5)], "input.txt") };
const file = (offset: number, data: number[]) => create(CallExtensionComposerProviderResponseSchema,
  { event: { case: "part", value: { offset, data: new Uint8Array(data), name: "output.txt", mimeType: "text/plain", size: 3 } } });
const terminal = create(CallExtensionComposerProviderResponseSchema, { event: { case: "result", value: { handled: true, fileCount: 1, text: "ok" } } });
const stage = () => vi.fn(async () => create(PushExtensionComposerAttachmentResponseSchema, { uploadId: "receipt" }));

it("streams a selected file and accepts only a complete composer result bound to the original task", async () => {
  const upload = stage();
  const reply = vi.fn(async function* () { yield file(0, [97, 98]); yield file(2, [99]); yield terminal; });
  const result = await callExtensionComposer({ pushExtensionComposerAttachment: upload, callExtensionComposerProvider: reply },
    input, new AbortController().signal, new AbortController().signal);
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload).toHaveBeenLastCalledWith(expect.objectContaining({ uploadId: "receipt", part: expect.objectContaining({
    offset: EXTENSION_COMPOSER_PART_LIMIT, data: new Uint8Array(5)
  }) }), expect.anything());
  expect(reply).toHaveBeenCalledWith({ provider: { extensionId: "plugin", expectedRevision: { value: 3n }, sessionId: "task",
    expectedSessionGeneration: 1n, contributionId: "convert" }, input: { case: "uploadId", value: "receipt" } }, expect.anything());
  expect(result).toMatchObject({ handled: true, text: "ok" });
  expect(await result.files[0]!.text()).toBe("abc");
});

it("discards incomplete or malformed uploads and never exposes results delivered after cancellation or reconnection", async () => {
  const complete = file(0, [97, 98, 99]);
  for (const events of [[complete], [file(1, [1])], [file(0, [1]), terminal], [complete, terminal, terminal]]) {
    const upload = stage();
    await expect(callExtensionComposer({ pushExtensionComposerAttachment: upload,
      callExtensionComposerProvider: async function* () { yield* events; } }, input, new AbortController().signal,
    new AbortController().signal)).rejects.toThrow();
    expect(upload).toHaveBeenLastCalledWith(expect.objectContaining({ uploadId: "receipt", discard: true }), expect.anything());
  }
  for (const reconnected of [false, true]) {
    const abort = new AbortController(), connection = new AbortController(), upload = stage();
    await expect(callExtensionComposer({ pushExtensionComposerAttachment: upload, callExtensionComposerProvider: async function* () {
      yield complete;
      (reconnected ? connection : abort).abort();
      yield terminal;
    } }, input, abort.signal, connection.signal)).rejects.toThrow();
    expect(upload).toHaveBeenCalledTimes(reconnected ? 2 : 3);
  }
});
