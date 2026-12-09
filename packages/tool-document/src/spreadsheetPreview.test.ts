import { createHash, randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_HARD_MAX_ROWS,
  SPREADSHEET_PREVIEW_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_MAX_FILE_BYTES,
  SPREADSHEET_PREVIEW_MAX_ROWS,
  SpreadsheetPreviewError,
  disposeSpreadsheetPreviewWorker,
  readSpreadsheetPreviewFromBuffer,
} from "./index.js";

async function buildMultiSheetWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const jan = wb.addWorksheet("一月");
  jan.addRow(["一月", "区域", "数量", "日期"]);
  jan.addRow(["华东", "上海, 浦东", 12, new Date(Date.UTC(2026, 2, 15))]);
  jan.addRow([
    "合计",
    { richText: [{ text: "重点" }, { text: "区域" }] },
    { formula: "SUM(C2:C2)", result: 12 },
    true,
  ]);
  jan.mergeCells("A1:B1");

  const feb = wb.addWorksheet("二月");
  feb.addRow(["编号", "产品", "单价", "更新时间", "启用"]);
  feb.addRow(["A001", "机械键盘", 299.5, new Date(Date.UTC(2026, 2, 15, 14, 30, 5)), false]);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function buildBaseSingleSheetZip(): Promise<JSZip> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1");
  ws.addRow([1]);
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return await JSZip.loadAsync(buffer);
}

describe("readSpreadsheetPreviewFromBuffer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterAll(async () => {
    await disposeSpreadsheetPreviewWorker();
  });

  it("parses multi-sheet workbooks, clamps sheetIndex/maxRows/maxColumns, reuses idle worker, and preserves caller buffer", async () => {
    const threadIds: number[] = [];
    const originalPostMessage = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, value, transferList) {
      threadIds.push(this.threadId);
      return originalPostMessage.call(this, value, transferList as never);
    });

    const buffer = await buildMultiSheetWorkbook();
    const originalByteLength = buffer.byteLength;

    const sheet0 = await readSpreadsheetPreviewFromBuffer(buffer);
    expect(buffer.byteLength).toBe(originalByteLength);
    expect(sheet0.sheetNames).toEqual(["一月", "二月"]);
    expect(sheet0.sheetIndex).toBe(0);
    expect(sheet0.sheetName).toBe("一月");
    expect(sheet0.totalRows).toBe(3);
    expect(sheet0.totalColumns).toBe(4);
    expect(sheet0.truncatedRows).toBe(false);
    expect(sheet0.truncatedColumns).toBe(false);
    expect(sheet0.rows).toEqual([
      ["一月", "", "数量", "日期"],
      ["华东", "上海, 浦东", "12", "2026-03-15"],
      ["合计", "重点区域", "12", "TRUE"],
    ]);

    const sheet1 = await readSpreadsheetPreviewFromBuffer(buffer, { sheetIndex: 1 });
    expect(sheet1.sheetIndex).toBe(1);
    expect(sheet1.sheetName).toBe("二月");
    expect(sheet1.rows).toEqual([
      ["编号", "产品", "单价", "更新时间", "启用"],
      ["A001", "机械键盘", "299.5", "2026-03-15 14:30:05", "FALSE"],
    ]);

    const clampedLow = await readSpreadsheetPreviewFromBuffer(buffer, { sheetIndex: -5 });
    expect(clampedLow.sheetIndex).toBe(0);
    expect(clampedLow.sheetName).toBe("一月");

    const clampedHigh = await readSpreadsheetPreviewFromBuffer(buffer, { sheetIndex: 99 });
    expect(clampedHigh.sheetIndex).toBe(1);
    expect(clampedHigh.sheetName).toBe("二月");

    const bounded = await readSpreadsheetPreviewFromBuffer(buffer, {
      sheetIndex: 0,
      maxRows: 2,
      maxColumns: 2,
    });
    expect(bounded.rows).toEqual([
      ["一月", ""],
      ["华东", "上海, 浦东"],
    ]);
    expect(bounded.totalRows).toBe(3);
    expect(bounded.totalColumns).toBe(4);
    expect(bounded.truncatedRows).toBe(true);
    expect(bounded.truncatedColumns).toBe(true);

    const clampedZeroCaps = await readSpreadsheetPreviewFromBuffer(buffer, {
      sheetIndex: 0,
      maxRows: 0,
      maxColumns: -3,
    });
    expect(clampedZeroCaps.rows).toEqual([["一月"]]);
    expect(clampedZeroCaps.truncatedRows).toBe(true);
    expect(clampedZeroCaps.truncatedColumns).toBe(true);

    // All sequential valid reads reuse the exact same worker thread.
    expect(threadIds.length).toBe(6);
    expect(new Set(threadIds).size).toBe(1);
  }, 30_000);

  it("handles empty workbooks and empty worksheets gracefully", async () => {
    const emptyWb = new ExcelJS.Workbook();
    const emptyBuffer = Buffer.from(await emptyWb.xlsx.writeBuffer());
    const emptyPreview = await readSpreadsheetPreviewFromBuffer(emptyBuffer, { sheetIndex: 3 });
    expect(emptyPreview).toEqual({
      sheetNames: [],
      sheetIndex: 0,
      sheetName: "",
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false,
    });

    const blankSheetWb = new ExcelJS.Workbook();
    blankSheetWb.addWorksheet("Blank");
    const blankSheetBuffer = Buffer.from(await blankSheetWb.xlsx.writeBuffer());
    const blankPreview = await readSpreadsheetPreviewFromBuffer(blankSheetBuffer);
    expect(blankPreview).toEqual({
      sheetNames: ["Blank"],
      sheetIndex: 0,
      sheetName: "Blank",
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false,
    });
  }, 30_000);

  it("reads sparse worksheets (row 1500 and row 100,000 / XFD) without materializing empty ExcelJS Row objects", async () => {
    const zip1500 = await buildBaseSingleSheetZip();
    zip1500.file(
      "xl/worksheets/sheet1.xml",
      [
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Start</t></is></c></row>',
        '<row r="1500"><c r="C1500" t="inlineStr"><is><t>End</t></is></c></row>',
        "</sheetData></worksheet>",
      ].join(""),
    );
    const preview1500 = await readSpreadsheetPreviewFromBuffer(
      await zip1500.generateAsync({ type: "nodebuffer" }),
    );
    expect(preview1500.totalRows).toBe(1500);
    expect(preview1500.totalColumns).toBe(3);
    expect(preview1500.truncatedRows).toBe(false);
    expect(preview1500.truncatedColumns).toBe(false);
    expect(preview1500.rows).toHaveLength(1500);
    expect(preview1500.rows[0]).toEqual(["Start", "", ""]);
    expect(preview1500.rows[750]).toEqual(["", "", ""]);
    expect(preview1500.rows[1499]).toEqual(["", "", "End"]);

    const zipExtreme = await buildBaseSingleSheetZip();
    zipExtreme.file(
      "xl/worksheets/sheet1.xml",
      [
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Origin</t></is></c></row>',
        '<row r="100000"><c r="XFD100000"><v>42</v></c></row>',
        "</sheetData></worksheet>",
      ].join(""),
    );
    const extremeBuffer = await zipExtreme.generateAsync({ type: "nodebuffer" });
    const previewDefault = await readSpreadsheetPreviewFromBuffer(extremeBuffer);
    expect(previewDefault.totalRows).toBe(100_000);
    expect(previewDefault.totalColumns).toBe(16_384);
    expect(previewDefault.rows).toHaveLength(SPREADSHEET_PREVIEW_MAX_ROWS);
    expect(previewDefault.rows[0]).toHaveLength(SPREADSHEET_PREVIEW_MAX_COLUMNS);
    expect(previewDefault.rows[0]?.[0]).toBe("Origin");
    expect(previewDefault.truncatedRows).toBe(true);
    expect(previewDefault.truncatedColumns).toBe(true);

    const previewMaxRows = await readSpreadsheetPreviewFromBuffer(extremeBuffer, {
      maxRows: 99_999,
      maxColumns: 50,
    });
    expect(previewMaxRows.rows).toHaveLength(SPREADSHEET_PREVIEW_HARD_MAX_ROWS);
    expect(previewMaxRows.rows[0]).toHaveLength(50);

    const previewMaxCols = await readSpreadsheetPreviewFromBuffer(extremeBuffer, {
      maxRows: 10,
      maxColumns: 999,
    });
    expect(previewMaxCols.rows).toHaveLength(10);
    expect(previewMaxCols.rows[0]).toHaveLength(SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS);
  }, 30_000);

  it("clears merged slave cells, preserves falsy 0/false formula results, expands uncached shared formulas, and tolerates broken shared-formula masters", async () => {
    const zip = await buildBaseSingleSheetZip();
    zip.file(
      "xl/worksheets/sheet1.xml",
      [
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
        '<row r="1">',
        '<c r="A1" t="inlineStr"><is><t>Merged Header</t></is></c>',
        '<c r="B1" t="inlineStr"><is><t>Hidden Slave</t></is></c>',
        '<c r="C1"><f>1-1</f><v>0</v></c>',
        '<c r="D1" t="b"><f>1=2</f><v>0</v></c>',
        "</row>",
        '<row r="2">',
        '<c r="A2" t="inlineStr"><is><t>Hidden Row2 Slave</t></is></c>',
        '<c r="B2"/>',
        '<c r="C2"><f t="shared" ref="C2:D2" si="0">C1+10</f></c>',
        '<c r="D2"><f t="shared" si="0"/></c>',
        "</row>",
        '<row r="3">',
        // si="1" master has no formula body -> slave B3 throws inside ExcelJS slideFormula(undefined, ...)
        '<c r="A3"><f t="shared" ref="A3:B3" si="1"/></c>',
        '<c r="B3"><f t="shared" si="1"/></c>',
        // si="99" master is completely missing
        '<c r="C3"><f t="shared" si="99"/></c>',
        '<c r="D3" t="e"><f>1/0</f><v>#DIV/0!</v></c>',
        "</row>",
        '<row r="4">',
        '<c r="A4" t="e"><v>#N/A</v></c>',
        '<c r="B4"><v>-42.75</v></c>',
        '<c r="C4"><v>0</v></c>',
        '<c r="D4" t="inlineStr"><is><t>Tail</t></is></c>',
        "</row>",
        "</sheetData>",
        '<mergeCells count="1"><mergeCell ref="A1:B2"/></mergeCells>',
        "</worksheet>",
      ].join(""),
    );
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const preview = await readSpreadsheetPreviewFromBuffer(buffer);
    expect(preview.rows).toEqual([
      ["Merged Header", "", "0", "FALSE"],
      ["", "", "=C1+10", "=D1+10"],
      ["", "", "", "#DIV/0!"],
      ["#N/A", "-42.75", "0", "Tail"],
    ]);

    const linkWb = new ExcelJS.Workbook();
    const linkSheet = linkWb.addWorksheet("Links");
    linkSheet.getCell("A1").value = { text: "Joko Docs", hyperlink: "https://example.test/docs" };
    const linkPreview = await readSpreadsheetPreviewFromBuffer(
      Buffer.from(await linkWb.xlsx.writeBuffer()),
    );
    expect(linkPreview.rows).toEqual([["Joko Docs"]]);
  }, 30_000);

  it("ignores <dataValidations sqref='A1:XFD1048576'> without OOM inside the 128 MB worker", async () => {
    const zip = await buildBaseSingleSheetZip();
    zip.file(
      "xl/worksheets/sheet1.xml",
      [
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Validated</t></is></c></row>',
        '</sheetData><dataValidations count="1">',
        '<dataValidation type="list" sqref="A1:XFD1048576"><formula1>"Ready,Blocked"</formula1></dataValidation>',
        "</dataValidations></worksheet>",
      ].join(""),
    );
    const preview = await readSpreadsheetPreviewFromBuffer(
      await zip.generateAsync({ type: "nodebuffer" }),
    );
    expect(preview.rows).toEqual([["Validated"]]);
    expect(preview.totalRows).toBe(1);
    expect(preview.totalColumns).toBe(1);
  }, 30_000);

  it("rejects oversized files, corrupt/truncated ZIPs, ZIP64 sentinels, >4096 entries, compression bombs, and spoofed CD uncompressed-size bombs", async () => {
    expect(SPREADSHEET_PREVIEW_MAX_ROWS).toBe(2000);
    expect(SPREADSHEET_PREVIEW_MAX_COLUMNS).toBe(100);

    // 1. Input buffer > 30 MiB
    const over30Mb = new Uint8Array(SPREADSHEET_PREVIEW_MAX_FILE_BYTES + 1);
    await expect(readSpreadsheetPreviewFromBuffer(over30Mb)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "FILE_TOO_LARGE",
    });

    // 2. Corrupt non-ZIP archive (missing EOCD)
    await expect(readSpreadsheetPreviewFromBuffer(Buffer.from("not-an-xlsx-archive"))).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "INVALID_XLSX",
    });

    // 3. Truncated Central Directory (patch EOCD directorySize to extend past EOCD)
    const validBase = Buffer.from(await (await buildBaseSingleSheetZip()).generateAsync({ type: "nodebuffer" }));
    const truncatedCd = Buffer.from(validBase);
    const eocdOffset = truncatedCd.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(eocdOffset).toBeGreaterThan(0);
    truncatedCd.writeUInt32LE(0x00ffff00, eocdOffset + 12);
    await expect(readSpreadsheetPreviewFromBuffer(truncatedCd)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "INVALID_XLSX",
    });

    // 4. ZIP64 sentinel in EOCD (declaredEntries === 0xffff)
    const zip64Archive = Buffer.from(validBase);
    zip64Archive.writeUInt16LE(0xffff, eocdOffset + 10);
    await expect(readSpreadsheetPreviewFromBuffer(zip64Archive)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "FILE_TOO_LARGE",
    });

    // 5. > 4096 ZIP entries
    const manyEntriesZip = new JSZip();
    for (let i = 0; i < 4097; i += 1) {
      manyEntriesZip.file(`f/${i}.txt`, "x");
    }
    const manyEntriesBuffer = await manyEntriesZip.generateAsync({ type: "nodebuffer", compression: "STORE" });
    await expect(readSpreadsheetPreviewFromBuffer(manyEntriesBuffer)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "FILE_TOO_LARGE",
    });

    // 6. Standard > 100x compression ratio bomb
    const ratioBombZip = new JSZip();
    ratioBombZip.file("xl/worksheets/sheet1.xml", "x".repeat(2 * 1024 * 1024));
    const ratioBombBuffer = await ratioBombZip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await expect(readSpreadsheetPreviewFromBuffer(ratioBombBuffer)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "FILE_TOO_LARGE",
    });

    // 7. Spoofed Central Directory & Local File Header uncompressedSize bomb:
    // Actual decompressed size is 3 MiB (compressed ~3 KiB, ratio ~1000x > 100x and > 1 MiB small-entry cap),
    // but both LFH (offset+22) and CDH (offset+24) declare uncompressedSize = 1024 bytes!
    const spoofedBomb = Buffer.from(
      await new JSZip()
        .file("xl/worksheets/sheet1.xml", "0".repeat(3 * 1024 * 1024))
        .generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
    );
    const lfhOffset = spoofedBomb.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const cdhOffset = spoofedBomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(lfhOffset).toBe(0);
    expect(cdhOffset).toBeGreaterThan(0);
    spoofedBomb.writeUInt32LE(1024, lfhOffset + 22);
    spoofedBomb.writeUInt32LE(1024, cdhOffset + 24);
    await expect(readSpreadsheetPreviewFromBuffer(spoofedBomb)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "FILE_TOO_LARGE",
    });
  }, 45_000);

  it("bounds preview output to 8 MiB strictly on complete-row boundaries and rejects when row 1 alone exceeds 8 MiB", async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet("LargeReport");
    for (let row = 0; row < 100; row += 1) {
      sheet.addRow(
        Array.from({ length: 60 }, (_, col) => {
          const ref = createHash("sha256").update(`${row}:${col}`).digest("hex");
          return `Reference ${ref}\n` + "Inventory checked and reconciled. ".repeat(14);
        }),
      );
    }
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const preview = await readSpreadsheetPreviewFromBuffer(buffer);
    expect(preview.totalRows).toBe(100);
    expect(preview.totalColumns).toBe(60);
    expect(preview.truncatedRows).toBe(true);
    expect(preview.truncatedColumns).toBe(false);
    expect(preview.rows.length).toBeGreaterThan(0);
    expect(preview.rows.length).toBeLessThan(100);
    expect(preview.rows.every((row) => row.length === 60)).toBe(true);

    // Row 1 alone exceeds 8 MiB payload budget (100 columns * 30,000 base64 chars * 3 = 9,000,000 bytes > 8 MiB)
    // Using random base64 strings keeps archive compression ratio ~1.3x so archive safety check passes.
    const row1Wb = new ExcelJS.Workbook();
    const row1Sheet = row1Wb.addWorksheet("Row1TooBig");
    row1Sheet.addRow(
      Array.from({ length: 100 }, () => randomBytes(22_500).toString("base64")),
    );
    const row1Buffer = Buffer.from(await row1Wb.xlsx.writeBuffer());
    await expect(readSpreadsheetPreviewFromBuffer(row1Buffer)).rejects.toMatchObject({
      name: "SpreadsheetPreviewError",
      code: "PAYLOAD_TOO_LARGE",
    });
  }, 45_000);

  it("enforces MAX_QUEUED_TASKS = 4 with BUSY rejection on the 5th concurrent request and recovers with a fresh worker after error, crash, abort, or timeout", async () => {
    const validBuffer = await buildMultiSheetWorkbook();

    // Ensure clean starting state
    await disposeSpreadsheetPreviewWorker();

    // 1. Queue saturation test: hold Task 1's postMessage briefly while queueing Tasks 2, 3, 4, and 5
    const originalPostMessage = Worker.prototype.postMessage;
    let releaseFirstTask: (() => void) | undefined;
    let interceptedFirst = false;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, value, transferList) {
      if (!interceptedFirst) {
        interceptedFirst = true;
        releaseFirstTask = () => {
          originalPostMessage.call(this, value, transferList as never);
        };
        return;
      }
      return originalPostMessage.call(this, value, transferList as never);
    });

    const p1 = readSpreadsheetPreviewFromBuffer(validBuffer, { sheetIndex: 0 });
    const queuedAbortController = new AbortController();
    const pQueuedAborted = readSpreadsheetPreviewFromBuffer(validBuffer, {
      sheetIndex: 1,
      signal: queuedAbortController.signal,
    });
    const p2 = readSpreadsheetPreviewFromBuffer(validBuffer, { sheetIndex: 1 });
    const p3 = readSpreadsheetPreviewFromBuffer(validBuffer, { sheetIndex: 0 });
    const p5 = readSpreadsheetPreviewFromBuffer(validBuffer, { sheetIndex: 0 });

    await expect(p5).rejects.toBeInstanceOf(SpreadsheetPreviewError);
    await expect(p5).rejects.toMatchObject({ code: "BUSY" });

    // Aborting a queued task frees its slot immediately without killing Task 1
    queuedAbortController.abort();
    await expect(pQueuedAborted).rejects.toMatchObject({ code: "ABORTED" });

    const p4 = readSpreadsheetPreviewFromBuffer(validBuffer, { sheetIndex: 1 });

    releaseFirstTask?.();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(r1.sheetIndex).toBe(0);
    expect(r2.sheetIndex).toBe(1);
    expect(r3.sheetIndex).toBe(0);
    expect(r4.sheetIndex).toBe(1);
    vi.restoreAllMocks();

    // 2. Worker crash recovery: record threadIds across crash, abort, and timeout
    const observedThreadIds: number[] = [];
    let simulateCrashOnce = false;
    let simulateHangOnce = false;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, value, transferList) {
      observedThreadIds.push(this.threadId);
      if (simulateCrashOnce) {
        simulateCrashOnce = false;
        void this.terminate();
        return;
      }
      if (simulateHangOnce) {
        simulateHangOnce = false;
        return;
      }
      return originalPostMessage.call(this, value, transferList as never);
    });

    const beforeCrash = await readSpreadsheetPreviewFromBuffer(validBuffer);
    expect(beforeCrash.sheetName).toBe("一月");
    const initialThreadId = observedThreadIds.at(-1)!;

    // Unexpected worker exit mid-flight
    simulateCrashOnce = true;
    await expect(readSpreadsheetPreviewFromBuffer(validBuffer)).rejects.toMatchObject({
      code: "INVALID_XLSX",
    });

    const afterCrash = await readSpreadsheetPreviewFromBuffer(validBuffer);
    expect(afterCrash.sheetName).toBe("一月");
    const postCrashThreadId = observedThreadIds.at(-1)!;
    expect(postCrashThreadId).not.toBe(initialThreadId);

    // In-flight abort terminates worker and next request spawns a fresh worker
    const abortController = new AbortController();
    simulateHangOnce = true;
    const abortedPromise = readSpreadsheetPreviewFromBuffer(validBuffer, {
      signal: abortController.signal,
    });
    abortController.abort();
    await expect(abortedPromise).rejects.toMatchObject({ code: "ABORTED" });

    const afterAbort = await readSpreadsheetPreviewFromBuffer(validBuffer);
    expect(afterAbort.sheetName).toBe("一月");
    const postAbortThreadId = observedThreadIds.at(-1)!;
    expect(postAbortThreadId).not.toBe(postCrashThreadId);

    // Timeout terminates worker and next request spawns a fresh worker
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    simulateHangOnce = true;
    const timedOutPromise = readSpreadsheetPreviewFromBuffer(validBuffer);
    const timeoutAssertion = expect(timedOutPromise).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(15_000);
    await timeoutAssertion;
    vi.useRealTimers();

    const afterTimeout = await readSpreadsheetPreviewFromBuffer(validBuffer);
    expect(afterTimeout.sheetName).toBe("一月");
    const postTimeoutThreadId = observedThreadIds.at(-1)!;
    expect(postTimeoutThreadId).not.toBe(postAbortThreadId);
  }, 45_000);
});
