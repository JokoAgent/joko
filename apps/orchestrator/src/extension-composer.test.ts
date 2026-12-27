import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import {
  ExtensionComposerFilePartSchema, ExtensionComposerProviderSchema, EXTENSION_COMPOSER_FILE_LIMIT
} from "@joko/contracts";
import { composerArguments, composerResult, ComposerTransfer, type ComposerInput } from "./extension-composer.js";
import { ExtensionComposerUploads, composerProvider } from "./extension-composer-uploads.js";
import { parseExtensionHostUi } from "./extension-surface-manifest.js";
import type { ExtensionHostAction } from "./extension-host-actions.js";

const completion = { id: "suggest", title: "Suggestions", position: "composer.completion", trigger: "/", tool: "approved" } as const;
const attachment = { id: "file", title: "Read", position: "composer.attachment",
  accept: { extensions: [".tar.gz"], mimeTypes: ["image/*"] }, tool: "approved" } as const;
const action = (id = "original") => composerProvider(create(ExtensionComposerProviderSchema, {
  extensionId: "plugin", expectedRevision: { value: 7n }, sessionId: "task", expectedSessionGeneration: 3n,
  contributionId: "file"
}), id, new AbortController().signal, () => undefined);
const part = (offset: number, data: string) => create(ExtensionComposerFilePartSchema,
  { name: "Example.TAR.GZ", mimeType: "application/gzip", size: 6, offset, data: Buffer.from(data) });
const result = (input: ComposerInput, structuredContent: Record<string, unknown>, assertCurrent = () => {}) =>
  composerResult(input, { content: [], isError: false, structuredContent }, assertCurrent);

describe("Extension composer providers", () => {
  it("allows only declared tool providers and rejects fixed client inputs and malformed file filters", () => {
    const hostUi = parseExtensionHostUi({ contributions: [completion, attachment] });
    expect(parseExtensionHostUi(hostUi).contributions).toEqual([completion, attachment]);
    for (const bad of [{ ...completion, trigger: "#" }, { ...completion, trigger: undefined }, { ...completion, kind: "select" },
      { ...completion, arguments: { query: "forged" } }, { ...attachment, accept: {} },
      { ...attachment, accept: { extensions: ["../x"] } }, { ...attachment, accept: { mimeTypes: ["*"] } },
      { ...attachment, arguments: { attachment: "file:" } }, { ...attachment, position: "composer.header" }])
      expect(() => parseExtensionHostUi({ contributions: [bad] })).toThrow();
    expect(() => composerArguments(completion)).toThrow();
    expect(() => composerArguments(attachment)).toThrow();
    expect(() => composerArguments(undefined, { type: "completion", query: { trigger: "/", query: "other" } })).toThrow();
  });

  it("binds the trigger and query, limits and deduplicates results and rejects a late response", () => {
    const input = { type: "completion", query: { trigger: "/", query: "test" } } as const;
    expect(composerArguments(completion, input)).toEqual(input.query);
    for (const query of [{ trigger: "@", query: "test" }, { trigger: "/", query: "a".repeat(32769) }])
      expect(() => composerArguments(completion, { ...input, query })).toThrow();
    const item = { id: "first", label: "First", insertText: "hello" };
    const items = [item, item, { ...item, id: "bad", label: "" }, { ...item, id: "long", insertText: "a".repeat(32769) },
      ...[1, 2, 3, 4, 5].map(i => ({ ...item, id: String(i) }))];
    expect(result(input, { items }).items.map(entry => entry.id)).toEqual(["first", "1", "2", "3", "4"]);
    const fallback = composerResult(input, { content: [{ type: "text", text: JSON.stringify({ items: [item] }) }], isError: false }, () => {});
    expect(fallback.items).toEqual([item]);
    expect(() => result(input, { items }, () => { throw new Error("retired"); })).toThrow("retired");
  });

  it("pins uploads to the original connection, task generation, contribution and revision and drops revoked uploads", async () => {
    const uploads = new ExtensionComposerUploads();
    const original = action();
    let retire = () => {};
    const push = (who: ExtensionHostAction, offset: number, data: string, uploadId?: string) =>
      uploads.push(who, { ...(uploadId && { uploadId }), part: part(offset, data), discard: false },
        handler => { retire = handler; return () => {}; });
    const id = push(original, 0, "abc");
    const run = vi.fn(async () => { throw new Error("Unexpected call"); });
    const call = (who: ExtensionHostAction) => uploads.call(who, { case: "uploadId", value: id }, run).next();
    await expect(call(original)).rejects.toThrow("incomplete");
    for (const change of [{ connectionId: "other" }, { sessionId: "other" }, { generation: 4n }, { id: "other" },
      { extensionId: "other" }, { revision: 8n }]) {
      expect(() => push({ ...original, ...change }, 3, "def", id)).toThrow();
      await expect(call({ ...original, ...change })).rejects.toThrow();
    }
    expect(() => push(original, 2, "def", id)).toThrow();
    expect(push(original, 3, "def", id)).toBe(id);
    retire();
    await expect(call(original)).rejects.toThrow("incomplete");
    expect(run).not.toHaveBeenCalled();
    uploads.close();
  });

  it("streams only complete resources from the current call and never completes a retired or replayed draft", async () => {
    const uploads = new ExtensionComposerUploads(), original = action();
    const id = uploads.push(original, { part: part(0, "abcdef"), discard: false }, () => () => {});
    const run = vi.fn(async (request: ExtensionHostAction) => {
      const input = request.composer!;
      if (input.type !== "attachment") throw new Error("Missing file.");
      const { transfer } = input;
      expect(composerArguments(attachment, input)).toMatchObject({ attachment: { size: 6, uri: transfer.uri } });
      expect(transfer.request({ kind: "read", uri: transfer.uri, offset: 0 })).toBe(Buffer.from("abcdef").toString("base64"));
      const link = { type: "resource_link", name: "copy.txt", uri: transfer.request({ kind: "create", name: "copy.txt", size: 2, mimeType: "text/plain" }) };
      expect(() => result(input, { handled: true, files: [link] })).toThrow();
      expect(() => transfer.request({ kind: "append", uri: link.uri, offset: 1, data: "YWI=" })).toThrow();
      transfer.request({ kind: "append", uri: link.uri, offset: 0, data: "YWI=" });
      for (const uri of ["file:///etc/hidden", "https://example.com", "handoff:stale"])
        expect(() => result(input, { handled: true, files: [{ ...link, uri }] })).toThrow();
      expect(() => result(input, { handled: true, files: [{ ...link, name: "../x" }] })).toThrow();
      expect(result(input, { handled: false, files: [link] }).files).toEqual([]);
      return result(input, { handled: true, files: [link], text: "processed" }, () => { if (!active) throw new Error("retired"); });
    });
    let active = true;
    const call = () => uploads.call(original, { case: "uploadId", value: id }, run);
    const stream = call();
    expect(await stream.next()).toMatchObject({ value: { event: { case: "part", value: { data: Buffer.from("ab") } } } });
    active = false;
    await expect(stream.next()).rejects.toThrow("retired");
    await expect(call().next()).rejects.toThrow("incomplete");
    expect(run).toHaveBeenCalledTimes(1);
    uploads.close();
  });

  it("accepts MIME wildcards case-insensitively and rejects oversize files, unsupported types and other calls' links", () => {
    const make = (mimeType: string) => new ComposerTransfer({ bytes: Buffer.of(1), name: "image", size: 1, mimeType }, () => {});
    const original = make("IMAGE/JPEG; q=1"), second = make("text/plain");
    expect(composerArguments(attachment, { type: "attachment", transfer: original })).toMatchObject({ attachment: { name: "image" } });
    expect(() => composerArguments(attachment, { type: "attachment", transfer: second })).toThrow();
    expect(() => original.request({ kind: "read", offset: 0, uri: second.uri })).toThrow();
    expect(() => original.request({ kind: "create", name: "too-big", mimeType: "", size: EXTENSION_COMPOSER_FILE_LIMIT + 1 })).toThrow();
  });
});
