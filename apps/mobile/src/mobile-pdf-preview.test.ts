import { describe, expect, it, vi } from "vitest";
import { mobilePdfBlockBytes, mobilePdfRangeThreshold } from "./mobile-pdf-ranges";
import {
  MobilePdfPreviewFiles,
  inspectMobilePdfPreviewBytes,
  isMobilePdfPreviewMediaType,
  mobilePdfPreviewTesting,
  type MobilePdfPreviewFileDriver,
  type MobilePdfPreviewFileSnapshot
} from "./mobile-pdf-preview";

describe("mobile PDF preview bytes", () => {
  it("accepts canonical PDF 1.x and 2.0 cross-reference tables", () => {
    const first = pdfBytes("1.7");
    const second = pdfBytes("2.0");
    expect(inspectMobilePdfPreviewBytes(first, "application/pdf; charset=binary", "docs/Proof.PDF"))
      .toMatchObject({ mediaType: "application/pdf", version: "1.7", xrefKind: "table" });
    expect(inspectMobilePdfPreviewBytes(second, "application/pdf", "proof.pdf"))
      .toMatchObject({ version: "2.0", xrefKind: "table" });
    expect(isMobilePdfPreviewMediaType("APPLICATION/PDF; version=1.7")).toBe(true);
    expect(isMobilePdfPreviewMediaType("application/octet-stream")).toBe(false);
  });

  it("accepts an exact xref-stream target", () => {
    const bytes = xrefStreamPdfBytes();
    expect(inspectMobilePdfPreviewBytes(bytes, "application/pdf", "stream.pdf"))
      .toMatchObject({ xrefKind: "stream" });
  });

  it("rejects mismatched type, extension, header, EOF, pointer, trailer and object structure", () => {
    const bytes = pdfBytes();
    expect(() => inspectMobilePdfPreviewBytes(bytes, "application/octet-stream", "proof.pdf")).toThrow(/application\/pdf/u);
    expect(() => inspectMobilePdfPreviewBytes(bytes, "application/pdf", "proof.bin")).toThrow(/extension/u);
    expect(() => inspectMobilePdfPreviewBytes(replace(bytes, "%PDF-", "%PDE-"), "application/pdf", "proof.pdf"))
      .toThrow(/header/u);
    expect(() => inspectMobilePdfPreviewBytes(bytes.subarray(0, bytes.length - 7), "application/pdf", "proof.pdf"))
      .toThrow(/EOF/u);
    expect(() => inspectMobilePdfPreviewBytes(replace(bytes, "startxref\n", "startxred\n"), "application/pdf", "proof.pdf"))
      .toThrow(/cross-reference/u);
    expect(() => inspectMobilePdfPreviewBytes(replace(bytes, "trailer", "trailee"), "application/pdf", "proof.pdf"))
      .toThrow(/trailer/u);
    expect(() => inspectMobilePdfPreviewBytes(replace(bytes, "endobj", "endobx"), "application/pdf", "proof.pdf"))
      .toThrow(/indirect object/u);
  });
});

describe("MobilePdfPreviewFiles", () => {
  it("keeps other readers live and cannot retire a reused PDF name with an older receipt", async () => {
    const bytes = pdfBytes();
    const fixture = filesFixture(bytes);
    const files = new MobilePdfPreviewFiles(fixture.driver, async () => "a".repeat(64));
    const stage = (profile: string, id: string) => files.stage(profile, id, "proof.pdf", "application/pdf", "a".repeat(64), bytes);
    const first = await stage("one", "first");
    const other = await stage("two", "other");
    await expect(stage("two", "first")).rejects.toThrow(/in use/u);
    expect(fixture.prepare).toHaveBeenCalledOnce();
    await expect(files.remove({ ...other, profileId: "one" })).rejects.toThrow(/belongs/u);
    const retire = files.remove({ ...first });
    expect(first.readerSignal?.aborted).toBe(true);
    expect(other.readerSignal?.aborted).toBe(false);
    await retire;
    const replacement = await stage("one", "first");
    await files.remove(first);
    expect(replacement.readerSignal?.aborted).toBe(false);
    expect(fixture.remove).toHaveBeenCalledExactlyOnceWith(first);
    await Promise.all([files.remove(replacement), files.remove(other), files.remove(other)]);
    expect(fixture.remove).toHaveBeenCalledTimes(3);
    expect(fixture.prepare).toHaveBeenCalledOnce();
  });

  it.each([0, 1])("binds ranges to the verified readback only above one MiB (+%i)", async extra => {
    const bytes = pdfBytes("1.7", mobilePdfRangeThreshold + extra - pdfBytes().length);
    expect(bytes.byteLength).toBe(mobilePdfRangeThreshold + extra);
    const fixture = filesFixture(bytes);
    const sizes: number[] = [];
    const digest = "f".repeat(64);
    const files = new MobilePdfPreviewFiles(fixture.driver, async data => {
      sizes.push(data.length);
      return data.length === bytes.length ? digest : data.length.toString(16).padStart(64, "0");
    });
    const lease = await files.stage("profile", "file", "reader.pdf", "application/pdf", digest, bytes);
    expect(sizes.slice(0, 2)).toEqual([bytes.length, bytes.length]);
    if (!extra) {
      expect(sizes).toHaveLength(2);
      expect(lease.rangeIndex).toBeUndefined();
    } else {
      expect(sizes.slice(2)).toEqual([...Array(8).fill(mobilePdfBlockBytes), 1]);
      expect(lease.rangeIndex).toMatchObject({ fileSha256Hex: digest, leaseId: "file" });
      expect(lease.rangeIndex?.hashes.at(-1)).toBe("1".padStart(64, "0"));
    }
  });

  it("removes the original lease if the owner retires while indexing a large PDF", async () => {
    const bytes = pdfBytes("1.7", mobilePdfRangeThreshold);
    const fixture = filesFixture(bytes);
    const owner = new AbortController();
    const digest = "a".repeat(64);
    const files = new MobilePdfPreviewFiles(fixture.driver, async data => {
      if (data.length === mobilePdfBlockBytes) owner.abort();
      return digest;
    });
    await expect(files.stage("node", "retired", "reader.pdf", "application/pdf", digest, bytes, owner.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(fixture.remove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fileName: "preview-retired.pdf" }));
  });

  it("writes one controlled lease and verifies exact readback", async () => {
    const bytes = pdfBytes();
    const fixture = filesFixture(bytes);
    const files = new MobilePdfPreviewFiles(fixture.driver, async () => "a".repeat(64));
    await expect(files.stage("profile-one", "lease-one", "../../source.pdf", "application/pdf", "a".repeat(64), bytes))
      .resolves.toEqual(expect.objectContaining({
        profileId: "profile-one",
        leaseId: "lease-one",
        fileName: "preview-lease-one.pdf",
        uri: "file:///cache/joko-pdf-preview/preview-lease-one.pdf",
        mediaType: "application/pdf",
        localByteSize: bytes.byteLength
      }));
    expect(fixture.prepare).toHaveBeenCalledOnce();
    expect(fixture.write).toHaveBeenCalledWith("preview-lease-one.pdf", bytes);
    expect(mobilePdfPreviewTesting.pdfPreviewRootDirectory).toBe("joko-pdf-preview");
  });

  it("fails closed on digest or readback mismatch and removes a written stage", async () => {
    const bytes = pdfBytes();
    const fixture = filesFixture(bytes, Uint8Array.from(bytes, (value, index) => index === 12 ? value ^ 1 : value));
    const badDigest = new MobilePdfPreviewFiles(fixture.driver, async () => "b".repeat(64));
    await expect(badDigest.stage("profile", "lease", "proof.pdf", "application/pdf", "a".repeat(64), bytes))
      .rejects.toThrow(/SHA-256/u);
    expect(fixture.write).not.toHaveBeenCalled();

    const badReadback = new MobilePdfPreviewFiles(fixture.driver, async () => "a".repeat(64));
    await expect(badReadback.stage("profile", "lease", "proof.pdf", "application/pdf", "a".repeat(64), bytes))
      .rejects.toThrow(/readback/u);
    expect(fixture.remove).toHaveBeenCalledWith(expect.objectContaining({ fileName: "preview-lease.pdf" }));
  });

  it("removes a stage completed after cancellation", async () => {
    const bytes = pdfBytes();
    const controller = new AbortController();
    const fixture = filesFixture(bytes, bytes, () => controller.abort());
    const files = new MobilePdfPreviewFiles(fixture.driver, async () => "a".repeat(64));
    await expect(files.stage("profile", "late", "proof.pdf", "application/pdf", "a".repeat(64), bytes, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(fixture.remove).toHaveBeenCalledWith(expect.objectContaining({ fileName: "preview-late.pdf" }));
  });
});

function filesFixture(bytes: Uint8Array, readback = bytes, afterWrite?: () => void) {
  const prepare = vi.fn(async () => undefined);
  const write = vi.fn(async (fileName: string): Promise<MobilePdfPreviewFileSnapshot> => {
    afterWrite?.();
    return { uri: `file:///cache/joko-pdf-preview/${fileName}`, fileName,
      byteSize: readback.byteLength, bytes: readback };
  });
  const remove = vi.fn(async () => undefined);
  const driver: MobilePdfPreviewFileDriver = { prepare, write, remove };
  return { driver, prepare, write, remove };
}

function pdfBytes(version = "1.7", padding = 0): Uint8Array {
  const body = `%PDF-${version}\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 /Kids [] >>\nendobj\n`;
  const xref = new TextEncoder().encode(body).byteLength;
  return new TextEncoder().encode(`${body}xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000060 00000 n \ntrailer\n<< /Size 3 /Root 1 0 R >>\n${" ".repeat(padding)}startxref\n${xref}\n%%EOF\n`);
}

function xrefStreamPdfBytes(): Uint8Array {
  const body = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
  const xref = new TextEncoder().encode(body).byteLength;
  return new TextEncoder().encode(`${body}2 0 obj\n<< /Type /XRef /Size 3 /Length 1 >>\nstream\n0\nendstream\nendobj\nstartxref\n${xref}\n%%EOF\n`);
}

function replace(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const text = new TextDecoder().decode(bytes);
  if (from.length !== to.length || !text.includes(from)) throw new Error("Invalid PDF fixture replacement.");
  return new TextEncoder().encode(text.replaceAll(from, to));
}
