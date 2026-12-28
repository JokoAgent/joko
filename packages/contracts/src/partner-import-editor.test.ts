import { protoPartnerAvatar } from "./partner-avatar-input.js";
import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import { PartnerImportEditor, PartnerImportReceipts, type ImportReceiptStorage } from "./partner-import-editor.js";
import { PartnerImportCategory, PartnerImportSourceKind, PartnerImportSourceSchema, PartnerImportStatus, PartnerImportPreviewPageSchema, PartnerImportResultSchema, RegisterGrokBotExportResponseSchema, type PartnerImportResult } from "./gen/joko/v1/partner_import_pb.js";
import { createPartnerImportApi, importSelectionInput, grokBotExportByteLimit, type PartnerImportApi } from "./partner-import.js";

function storage(): ImportReceiptStorage & { rows: Map<string, string> } {
  const rows = new Map<string, string>(); return { rows, getItem: async key => rows.get(key) ?? null,
    setItem: async (key, value) => { rows.set(key, value); }, removeItem: async key => { rows.delete(key); } };
}
function fixture() {
  const preview = create(PartnerImportPreviewPageSchema, { id: "preview", source: { id: "source", name: "Native analyst" }, name: "Local analyst", avatar: protoPartnerAvatar("peach"), total: 2,
    entries: [{ id: "memory", index: 0, name: "Memory", category: PartnerImportCategory.MEMORY, selected: true },
      { id: "skill", index: 1, name: "Skill", category: PartnerImportCategory.SKILLS, selected: true }] });
  let receipt: PartnerImportResult | undefined;
  const api: PartnerImportApi = { packages: vi.fn(), invitePackage: vi.fn(), registerGrokBotExport: vi.fn(),
    ownerKey: "owner", newRequestId: vi.fn(() => "import_request_000001"), sources: vi.fn(async () => [preview.source!]), preview: vi.fn(async () => preview),
    status: vi.fn(async () => receipt), start: vi.fn(async selection => {
      receipt = create(PartnerImportResultSchema, { requestId: selection.requestId, partnerId: "partner", canonicalSessionId: "task", status: PartnerImportStatus.NEEDS_ATTENTION,
        saved: true, savedEntryIds: ["memory"], checks: [{ entryId: "memory", status: 1 }, { entryId: "skill", status: 3, message: "IMPORT_ITEM_FAILED" }] });
      throw new Error("Lost acceptance response");
    }), retry: vi.fn(async requestId => receipt = create(PartnerImportResultSchema, { requestId, partnerId: "partner", canonicalSessionId: "task",
      status: PartnerImportStatus.COMPLETE, saved: true, savedEntryIds: ["memory", "skill"] })) };
  return { preview, api };
}
describe("import controller recovery", () => {
  it.each([undefined, "original-photo"])("prefers source artwork, allows an explicit replacement, and preserves the submitted choice (%s)", async photo => {
    const { api, preview } = fixture();
    if (photo) preview.avatar = protoPartnerAvatar({ base64: photo });
    const editor = new PartnerImportEditor(api, new PartnerImportReceipts(storage(), "node"));
    await editor.load();
    await editor.choose("source");
    expect(editor.state.avatar).toEqual(photo ? { base64: photo } : "peach");
    editor.edit({ avatar: { base64: "replacement" } });
    expect(editor.state.avatar).toEqual({ base64: "replacement" });
    editor.edit({ avatar: "mint-crane" });
    expect(editor.state.avatar).toBe("mint-crane");
    await editor.start();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ avatar: protoPartnerAvatar("mint-crane") }), expect.any(AbortSignal));
    expect(editor.state.pendingId).toBe("import_request_000001");
    await editor.refresh();
    expect(editor.state.result?.saved).toBe(true);
    expect(api.start).toHaveBeenCalledOnce();
    editor.dispose();
  });

  it("uses one avatar field for the preview, a selected portrait or a replacement image", () => {
    const { preview } = fixture();
    const fields = { requestId: "import_request_000001", name: "Analyst", takeover: false, deferSetup: true };
    expect(() => importSelectionInput(preview, new Set(), { ...fields, avatar: "unknown-look" })).toThrow("INVALID_SELECTION");
    expect(importSelectionInput(preview, new Set(), fields).avatar).toEqual(preview.avatar);
    expect(importSelectionInput(preview, new Set(), { ...fields, avatar: { base64: "photo" } }).avatar?.value)
      .toEqual({ case: "imageBase64", value: "photo" });
  });
  it("checks file size before reading and discards a changed file before registering it", async () => {
    const { api } = fixture();
    const editor = new PartnerImportEditor(api, new PartnerImportReceipts(storage(), "node"));
    await editor.load();
    const read = vi.fn(async () => new ArrayBuffer(4));
    expect(await editor.registerGrokBot({ name: "export.zip", size: grokBotExportByteLimit(true) + 1, arrayBuffer: read })).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(editor.state.error).toBe("SOURCE_FILE_TOO_LARGE");
    expect(await editor.registerGrokBot({ name: "export.md", size: 5, arrayBuffer: read })).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(editor.state.error).toBe("SOURCE_CHANGED");
    expect(api.registerGrokBotExport).not.toHaveBeenCalled();
    editor.dispose();
  });

  it("binds the upload acknowledgement to its request and accepts only Grok sources", async () => {
    const uploadId = "grok_upload_request_0001";
    const registerGrokBotExport = vi.fn();
    const api = createPartnerImportApi({ ownerKey: "owner", controllerId: "sheet", assertCurrent() {}, newRequestId: () => uploadId,
      rpc: { listPartnerPackages: vi.fn(), invitePartnerPackage: vi.fn(), registerGrokBotExport, listPartnerImportSources: vi.fn(), previewPartnerImport: vi.fn(), readPartnerImportPreview: vi.fn(),
        startPartnerImport: vi.fn(), retryPartnerImport: vi.fn(), getPartnerImportStatus: vi.fn() } });
    const source = create(PartnerImportSourceSchema, { id: "atlas", name: "Atlas", kind: PartnerImportSourceKind.GROK_BOT });
    const signal = new AbortController().signal;
    const upload = () => api.registerGrokBotExport(Uint8Array.of(42), false, signal);
    for (const bad of [{ uploadId: "another_upload_00001", nextOffset: 1, sources: [source] },
      { uploadId, nextOffset: 0, sources: [source] }, { uploadId, nextOffset: 1, sources: [source, source] },
      { uploadId, nextOffset: 1, sources: [{ ...source, kind: PartnerImportSourceKind.OPENCLAW }] }]) {
      registerGrokBotExport.mockResolvedValueOnce(create(RegisterGrokBotExportResponseSchema, bad));
      await expect(upload()).rejects.toThrow(/SOURCE_CHANGED|SOURCE_EXPORT_INVALID/);
    }
    registerGrokBotExport.mockResolvedValueOnce(create(RegisterGrokBotExportResponseSchema, { uploadId, nextOffset: 1, sources: [source] }));
    await expect(upload()).resolves.toEqual([source]);
  });

  it("checks preview identity and resets takeover when switching between an export and a native agent", async () => {
    const { api, preview } = fixture();
    const native = create(PartnerImportSourceSchema, { id: "native", name: "Scout", kind: PartnerImportSourceKind.HERMES });
    const grok = create(PartnerImportSourceSchema, { id: "export", name: "Scout", kind: PartnerImportSourceKind.GROK_BOT });
    api.sources = vi.fn(async () => [native]);
    api.registerGrokBotExport = vi.fn(async () => [grok]);
    api.preview = vi.fn(async id => id === grok.id ? { ...preview, source: grok, entries: [preview.entries[0]!,
      { ...preview.entries[1]!, category: PartnerImportCategory.AUTOMATIONS, id: "routine", selected: false }] }
      : { ...preview, source: native });
    const driver = storage();
    const editor = new PartnerImportEditor(api, new PartnerImportReceipts(driver, "node"));
    await editor.load();
    expect(await editor.registerGrokBot("完整导出")).toBe(true);
    expect(api.registerGrokBotExport).toHaveBeenCalledWith(new TextEncoder().encode("完整导出"), false, expect.any(AbortSignal));
    expect(editor.state.preview?.source).toEqual(grok);
    expect(editor.grokSelection).toEqual({ review: true, paused: false });
    editor.select(["routine"], true);
    expect(editor.grokSelection).toEqual({ review: false, paused: true });
    editor.select(["memory"], false);
    expect(editor.grokSelection).toEqual({ review: true, paused: true });
    expect(driver.rows.size).toBe(0);
    editor.edit({ takeover: true, takeoverBots: true });
    expect(editor.state).toMatchObject({ takeover: false, takeoverBots: false });
    editor.showSources();
    await editor.choose(native.id);
    expect(editor.grokSelection).toBeUndefined();
    expect(editor.state.takeover).toBe(true);
    editor.showSources();
    vi.mocked(api.preview).mockResolvedValueOnce({ ...preview, source: { ...grok, kind: PartnerImportSourceKind.OPENCLAW } });
    await editor.choose(grok.id);
    expect(editor.state.preview).toBeUndefined();
    expect(editor.state.error).toBe("SOURCE_CHANGED");
    await editor.choose(grok.id);
    await editor.start();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ takeover: false, takeoverBots: false }), expect.any(AbortSignal));
    editor.dispose();
  });
  it("keeps only the original opaque receipt after a lost response and resumes missing work explicitly without resending creation", async () => {
    const f = fixture(); const driver = storage(); const receipts = new PartnerImportReceipts(driver, "node"); const editor = new PartnerImportEditor(f.api, receipts);
    await editor.load(); await editor.choose("source"); await editor.start();
    expect(editor.state.pendingId).toBe("import_request_000001"); expect(editor.state.error).toBe("IMPORT_FAILED");
    expect([...driver.rows.values()]).toEqual([JSON.stringify({ version: 1, requestId: "import_request_000001" })]); editor.dispose();
    const recovered = new PartnerImportEditor(f.api, new PartnerImportReceipts(driver, "node")); await recovered.load();
    expect(recovered.state.result?.savedEntryIds).toEqual(["memory"]); expect(recovered.locked).toBe(true); expect(recovered.state.preview).toBeUndefined();
    expect(f.api.start).toHaveBeenCalledOnce(); expect(f.api.preview).toHaveBeenCalledOnce(); expect(f.api.retry).not.toHaveBeenCalled();
    await recovered.retry(); expect(f.api.retry).toHaveBeenCalledExactlyOnceWith("import_request_000001", false, expect.any(AbortSignal));
    expect(recovered.state.result?.status).toBe(PartnerImportStatus.COMPLETE); await recovered.release(); expect(driver.rows.size).toBe(0);
    expect(f.api.newRequestId).toHaveBeenCalledOnce(); recovered.dispose();
  });
  it("serializes competing receipt claims and retires a late preview when its controller closes", async () => {
    const driver = storage(); const a = new PartnerImportReceipts(driver, "same-node"); const b = new PartnerImportReceipts(driver, "same-node");
    const outcomes = await Promise.allSettled([a.claim("import_request_000001"), b.claim("import_request_000002")]);
    expect(outcomes.map(value => value.status)).toEqual(["fulfilled", "rejected"]); expect(await a.read()).toBe("import_request_000001");
    await b.release("import_request_000002"); expect(await a.read()).toBe("import_request_000001");
    const f = fixture(); let finish!: (value: typeof f.preview) => void;
    f.api.preview = vi.fn(() => new Promise<typeof f.preview>(resolve => { finish = resolve; }));
    const editor = new PartnerImportEditor(f.api, new PartnerImportReceipts(storage(), "other-node")); await editor.load(); const loading = editor.choose("source");
    editor.dispose(); finish(f.preview); await loading; expect(editor.state.preview).toBeUndefined(); expect(editor.active).toBe(false);
  });
});
