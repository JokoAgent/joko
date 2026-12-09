import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { createConnectServices } from "./connect-services.js";
import { mkdtemp } from "./test-paths.js";
import { WorkspaceFilePreviewError, WorkspaceService } from "./workspace-service.js";

const activeConnection = {
  id: "connection-spreadsheet-preview",
  name: "Spreadsheet preview tests",
  authKeyDigest: "digest",
  state: "active" as const,
  pairedAt: 1,
  revision: 1n
};

function rpcContext(): never {
  return {
    requestHeader: new Headers({ authorization: "Bearer spreadsheet-preview-test" }),
    signal: new AbortController().signal
  } as never;
}

function makeApp(options: {
  readonly workspaces: unknown;
  readonly authenticate?: () => unknown;
}): OrchestratorApplication {
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store: {
      findOperation: () => undefined,
      listTargets: () => [{ descriptor: { id: "target-xlsx", backendId: "backend-xlsx" }, metadata: { workspaceId: "workspace-xlsx" } }],
      getBackend: () => ({ descriptor: { capabilities: new Map() } })
    },
    connections: {
      authenticate: options.authenticate ?? (() => activeConnection),
      onRevoked: () => () => undefined,
      fence: () => undefined
    },
    artifacts: {
      maximumBlobBytes: 256 * 1024 * 1024,
      ingestBytes: async () => { throw new Error("Unexpected artifact ingest."); }
    },
    blobTransfers: {},
    artifactRepository: {},
    workspaces: options.workspaces,
    workspaceChanges: {},
    sessionHost: {},
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined
  } as unknown as OrchestratorApplication;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipArchive(entries: readonly { readonly name: string; readonly content: string }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const compBuf = deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    localParts.push(localHeader, nameBuf, compBuf);
    centralParts.push(centralHeader, nameBuf);
    localOffset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildWorkbookBytes(): Buffer {
  return createZipArchive([
    {
      name: "[Content_Types].xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`
    },
    {
      name: "_rels/.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
    },
    {
      name: "xl/workbook.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Revenue" sheetId="1" r:id="rId1"/>
    <sheet name="Notes" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Region</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Q1</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Q2</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>APAC</t></is></c>
      <c r="B2"><v>1200</v></c>
      <c r="C2"><v>1450</v></c>
    </row>
  </sheetData>
</worksheet>`
    },
    {
      name: "xl/worksheets/sheet2.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Key</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Value</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Owner</t></is></c>
      <c r="B2" t="inlineStr"><is><t>Finance</t></is></c>
    </row>
  </sheetData>
</worksheet>`
    }
  ]);
}

describe("Connect ReadWorkspaceSpreadsheetPreview RPC", () => {
  it("parses multi-sheet .xlsx workbooks from local WorkspaceService and clamps sheetIndex", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-xlsx-connect-"));
    const workspace = new WorkspaceService();
    try {
      const registration = await workspace.register({
        id: "workspace-xlsx",
        root,
        displayName: "Spreadsheet project",
        trusted: true
      });
      const xlsxBytes = buildWorkbookBytes();
      await writeFile(join(registration.root, "report.xlsx"), xlsxBytes);

      const services = createConnectServices(makeApp({ workspaces: workspace }));
      const sheet0 = await services.workspace.readWorkspaceSpreadsheetPreview(
        create(contract.ReadWorkspaceSpreadsheetPreviewRequestSchema, {
          workspaceId: registration.id,
          relativePath: "report.xlsx",
          sheetIndex: 0
        }),
        rpcContext()
      );
      expect(sheet0.sheetNames).toEqual(["Revenue", "Notes"]);
      expect(sheet0.sheetIndex).toBe(0);
      expect(sheet0.totalRows).toBe(2);
      expect(sheet0.totalColumns).toBe(3);
      expect((sheet0.rows ?? []).map((r) => r.cells)).toEqual([
        ["Region", "Q1", "Q2"],
        ["APAC", "1200", "1450"]
      ]);

      const clamped = await services.workspace.readWorkspaceSpreadsheetPreview(
        create(contract.ReadWorkspaceSpreadsheetPreviewRequestSchema, {
          workspaceId: registration.id,
          relativePath: "report.xlsx",
          sheetIndex: 99
        }),
        rpcContext()
      );
      expect(clamped.sheetIndex).toBe(1);
      expect((clamped.rows ?? []).map((r) => r.cells)).toEqual([
        ["Key", "Value"],
        ["Owner", "Finance"]
      ]);
    } finally {
      await workspace.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("works across remote SSH-backed workspace preview providers and enforces auth, extension, and 30 MB limits", async () => {
    const xlsxBytes = buildWorkbookBytes();
    const remotePreview = vi.fn(async (_workspaceId: string, relativePath: string) => {
      if (relativePath === "huge.xlsx") {
        throw new WorkspaceFilePreviewError("Binary exceeds maximum preview bytes.", "unsupported");
      }
      return {
        entry: {
          name: "remote.xlsx",
          path: relativePath,
          kind: "file" as const,
          size: xlsxBytes.byteLength,
          modifiedAt: 100,
          revision: "rev-remote-1"
        },
        bytes: new Uint8Array(xlsxBytes),
        truncated: false,
        binary: true,
        observedRevision: "rev-remote-1"
      };
    });

    const services = createConnectServices(makeApp({ workspaces: { preview: remotePreview } }));

    await expect(
      services.workspace.readWorkspaceSpreadsheetPreview(
        create(contract.ReadWorkspaceSpreadsheetPreviewRequestSchema, {
          workspaceId: "remote-ws",
          relativePath: "notes.csv",
          sheetIndex: 0
        }),
        rpcContext()
      )
    ).rejects.toMatchObject({ code: Code.InvalidArgument });

    await expect(
      services.workspace.readWorkspaceSpreadsheetPreview(
        create(contract.ReadWorkspaceSpreadsheetPreviewRequestSchema, {
          workspaceId: "remote-ws",
          relativePath: "huge.xlsx",
          sheetIndex: 0
        }),
        rpcContext()
      )
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });

    const remoteRes = await services.workspace.readWorkspaceSpreadsheetPreview(
      create(contract.ReadWorkspaceSpreadsheetPreviewRequestSchema, {
        workspaceId: "remote-ws",
        relativePath: "sub/remote.XLSX",
        sheetIndex: 1
      }),
      rpcContext()
    );
    expect(remotePreview).toHaveBeenCalledWith(
      "remote-ws",
      "sub/remote.XLSX",
      contract.SPREADSHEET_PREVIEW_MAX_FILE_BYTES,
      contract.SPREADSHEET_PREVIEW_MAX_FILE_BYTES,
      expect.any(Object)
    );
    expect(remoteRes.sheetIndex).toBe(1);
    expect((remoteRes.rows ?? [])[1]?.cells).toEqual(["Owner", "Finance"]);

    const unauthServices = createConnectServices(
      makeApp({
        workspaces: { preview: remotePreview },
        authenticate: () => {
          throw new ConnectError("Unauthenticated", Code.Unauthenticated);
        }
      })
    );
    await expect(
      unauthServices.workspace.readWorkspaceSpreadsheetPreview(
        create(contract.ReadWorkspaceSpreadsheetPreviewRequestSchema, {
          workspaceId: "remote-ws",
          relativePath: "sub/remote.xlsx",
          sheetIndex: 0
        }),
        rpcContext()
      )
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
  });
});
