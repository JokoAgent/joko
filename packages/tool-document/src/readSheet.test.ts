import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { expect, it, vi } from "vitest";
import { createXlsxBuffer, readSheet } from "./index.js";

it("reads false and zero cached results and expands uncached shared formulas from XLSX", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-formula-sheet-"));
  try {
    const generated = await createXlsxBuffer({ sheets: [{ name: "Formulas", rows: [[1]] }] });
    const zip = await JSZip.loadAsync(generated.buffer);
    zip.file("xl/worksheets/sheet1.xml", [
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
      '<row r="1"><c r="A1"><f>1-1</f><v>0</v></c><c r="B1" t="b"><f>1=2</f><v>0</v></c></row>',
      '<row r="2"><c r="A2"><f t="shared" ref="A2:B2" si="0">A1+1</f></c><c r="B2"><f t="shared" si="0"/></c></row>',
      '</sheetData></worksheet>'
    ].join(""));
    await writeFile(join(root, "formulas.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));
    expect((await readSheet({ path: "formulas.xlsx" }, root)).rows).toEqual([[0, false], ["=A1+1", "=B1+1"]]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it("keeps unavailable shared formulas local to the requested cells and reports every affected window", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-sheet-window-"));
  try {
    const generated = await createXlsxBuffer({ sheets: [{ name: "Totals", rows: [[1]] }] });
    const zip = await JSZip.loadAsync(generated.buffer);
    zip.file("xl/worksheets/sheet1.xml", [
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
      '<row r="1"><c r="A1"><f t="shared" ref="A1:C1" si="0">XFD2+1</f><v>7</v></c>',
      '<c r="B1"><f t="shared" si="0"/></c><c r="C1"><f t="shared" si="0"/></c><c r="D1"><v>9</v></c></row>',
      '<row r="2"><c r="A2"><f t="shared" ref="A2:B2" si="1">A1*2</f><v>14</v></c>',
      '<c r="B2"><f t="shared" si="1"/></c><c r="D2" t="e"><f>0/0</f><v>#DIV/0!</v></c></row>',
      '</sheetData><mergeCells count="1"><mergeCell ref="B2:C2"/></mergeCells></worksheet>'
    ].join(""));
    const path = "totals.xlsx";
    await writeFile(join(root, path), await zip.generateAsync({ type: "nodebuffer" }));
    for (let i = 0; i < 2; i++) {
      const result = await readSheet({ path }, root);
      expect(result.rows).toEqual([[7, null, null, 9], [14, "=B1*2", "=B1*2", "#DIV/0!"]]);
      expect(result.formulaWarning).toMatch(/2 .*null/);
    }
    const window = await readSheet({ path, startColumn: 3 }, root);
    expect(window.rows).toEqual([[null, 9], ["=B1*2", "#DIV/0!"]]);
    expect(window.formulaWarning).toMatch(/1 .*null/);
    expect(await readSheet({ path, maxColumns: 1 }, root)).not.toHaveProperty("formulaWarning");
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it("reads hyperlink display values including formulas, dates, rich text and false before using the URL", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-sheet-links-"));
  try {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Results");
    const link = "https://example.test/item";
    sheet.addRow([{ text: "Item", hyperlink: link }, 12, { formula: "B1*3", result: 36 },
      new Date("2026-03-01T00:00:00Z"), { richText: [{ text: "View " }, { text: "item", font: { bold: true } }] }, false]);
    sheet.getCell("D1").numFmt = "yyyy-mm-dd";
    sheet.getCell("G1").numFmt = "0.00";
    const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
    const entry = "xl/worksheets/sheet1.xml";
    const xml = await zip.file(entry)!.async("string");
    zip.file(entry, xml.replace(/<hyperlink ref="A1"[^>]*\/>/, tag =>
      [..."ABCDEFG"].map(column => tag.replace("A1", column + "1")).join("")));
    await writeFile(join(root, "links.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));
    const result = await readSheet({ path: "links.xlsx" }, root);
    expect(result.rows).toEqual([["Item", 12, 36, "2026-03-01T00:00:00.000Z", "View item", false, link]]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it("backpressures a fifth workbook, reuses the parser, and recovers after queued and running cancellation", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-workbook-queue-"));
  const queuedCancel = new AbortController(), runningCancel = new AbortController();
  const dispatched: Worker[] = [];
  let abortOnDispatch = false;
  const postMessage = Worker.prototype.postMessage;
  const observeDispatch = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker, ...args: Parameters<Worker["postMessage"]>
  ) {
    dispatched.push(this);
    postMessage.apply(this, args);
    if (abortOnDispatch) {
      abortOnDispatch = false;
      queueMicrotask(() => runningCancel.abort());
    }
  });
  try {
    const workbook = await createXlsxBuffer({ sheets: [
      { name: "Metrics", rows: [["Version", 1], ["Revenue", 42]] },
      { name: "Status", rows: [["Ready", true]] }
    ] });
    await writeFile(join(root, "report.xlsx"), workbook.buffer);
    const input = { path: "report.xlsx" };
    const first = readSheet(input, root);
    const cancelled = expect(readSheet({ ...input, sheet: "Status" }, root, queuedCancel.signal))
      .rejects.toMatchObject({ code: "SHEET_READ_FAILED", message: "Table read was cancelled." });
    const third = readSheet({ ...input, sheet: "Metrics", startRow: 2, startColumn: 2, maxRows: 1 }, root);
    const fourth = readSheet({ ...input, sheet: 2 }, root);
    await expect(readSheet(input, root)).rejects.toMatchObject({ code: "READ_TIMEOUT", message: expect.stringContaining("pending") });
    queuedCancel.abort();
    await cancelled;
    const replacement = readSheet({ ...input, sheet: "Status", startColumn: 2 }, root);
    const rows = await Promise.all([first, third, fourth, replacement]);
    expect(rows.map(result => result.rows)).toEqual([
      [["Version", 1], ["Revenue", 42]], [[42]], [["Ready", true]], [[true]]
    ]);
    expect(dispatched).toHaveLength(4);
    expect(new Set(dispatched).size).toBe(1);

    abortOnDispatch = true;
    const interrupted = expect(readSheet(input, root, runningCancel.signal))
      .rejects.toMatchObject({ code: "SHEET_READ_FAILED", message: "Table read was cancelled." });
    const recovered = readSheet({ ...input, sheet: "Status" }, root);
    await interrupted;
    expect((await recovered).rows).toEqual([["Ready", true]]);
    expect(dispatched).toHaveLength(6);
    expect(dispatched[4]).toBe(dispatched[0]);
    expect(dispatched[5]).not.toBe(dispatched[4]);
  } finally {
    observeDispatch.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps a large delimited read cancellable after handing it to the parser", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-delimited-cancellation-"));
  const controller = new AbortController();
  const once = Worker.prototype.once;
  const observeParser = vi.spyOn(Worker.prototype, "once").mockImplementation(function (this: Worker, event, listener) {
    if (event === "message") queueMicrotask(() => controller.abort());
    return once.call(this, event, listener);
  });
  try {
    await writeFile(join(root, "large.csv"), Buffer.alloc(32 * 1024 * 1024, "a,b\n"));
    await expect(readSheet({ path: "large.csv" }, root, controller.signal)).rejects.toMatchObject({ code: "SHEET_READ_FAILED", message: "Table read was cancelled." });
  } finally {
    observeParser.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps empty cells sparse in a wide worksheet and preserves long quoted text fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-sparse-table-"));
  try {
    const generated = await createXlsxBuffer({ sheets: [{ name: "Sparse", rows: [[1]] }] });
    const zip = await JSZip.loadAsync(generated.buffer);
    zip.file("xl/worksheets/sheet1.xml", [
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
      '<row r="1048576"><c r="XFD1048576"><v>7</v></c></row>',
      '</sheetData></worksheet>'
    ].join(""));
    await writeFile(join(root, "sparse.xlsx"), await zip.generateAsync({ type: "nodebuffer" }));
    const first = await readSheet({ path: "sparse.xlsx", maxRows: 5_000, maxColumns: 256 }, root);
    expect(first).toMatchObject({ returnedRows: 5_000, totalRows: 1_048_576, totalColumns: 16_384, nextStartRow: 5_001, nextStartColumn: 257 });
    expect(first.rows[4_999]).toEqual(Array(256).fill(null));
    const last = await readSheet({ path: "sparse.xlsx", startRow: 1_048_576, startColumn: 16_384 }, root);
    expect(last.rows).toEqual([[7]]);

    const validatedZip = await JSZip.loadAsync(generated.buffer);
    validatedZip.file("xl/worksheets/sheet1.xml", [
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Ready</t></is></c></row>',
      '</sheetData><dataValidations count="2">',
      '<dataValidation type="list" sqref="A1:A1048576 B1:XFD1048576"><formula1>"Ready,Pending"</formula1></dataValidation>',
      '</dataValidations></worksheet>'
    ].join(""));
    await writeFile(join(root, "validated.xlsx"), await validatedZip.generateAsync({ type: "nodebuffer" }));
    expect((await readSheet({ path: "validated.xlsx" }, root)).rows).toEqual([["Ready"]]);

    const partLength = 8 * 1024 * 1024;
    await writeFile(join(root, "long.csv"), `"prefix""${"x".repeat(partLength)}",end\r\n`);
    const long = await readSheet({ path: "long.csv" }, root);
    expect(long.rows[0]?.[0]).toHaveLength(partLength + 7);
    expect((long.rows[0]?.[0] as string).slice(0, 7)).toBe('prefix"');
    expect(long.rows[0]?.[1]).toBe("end");
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it("reads bounded workbook and delimited windows with explicit row and column continuation", async () => {
  // This chain starts several real parser Workers; allow cold Windows startup.
  const root = await mkdtemp(join(tmpdir(), "joko-read-sheet-"));
  const outside = await mkdtemp(join(tmpdir(), "joko-read-sheet-outside-"));
  try {
    const generated = await createXlsxBuffer({ sheets: [
      { name: "Metrics", header: ["Name", "Rate", "Total"], rows: [
        ["East", 0.1, 100], ["West", 0.2, 200], ["Overall", { formula: "SUM(B2:B3)", result: 0.3 }, 300]
      ] },
      { name: "Notes", rows: [["Ready", true]] }
    ] });
    await writeFile(join(root, "metrics.xlsx"), generated.buffer);
    const first = await readSheet({ path: "metrics.xlsx", sheet: "Metrics", startRow: 2, maxRows: 1, startColumn: 1, maxColumns: 2 }, root);
    expect(first).toMatchObject({ format: "xlsx", sheet: "Metrics", sheetNames: ["Metrics", "Notes"],
      rows: [["East", 0.1]], totalRows: 4, totalColumns: 3, startRow: 2, endRow: 2,
      startColumn: 1, endColumn: 2, truncated: true, nextStartRow: 3, nextStartColumn: 3 });
    expect((await readSheet({ path: "metrics.xlsx", sheet: 1, startRow: 4, startColumn: 2, maxColumns: 1 }, root)).rows)
      .toEqual([[0.3]]);
    expect((await readSheet({ path: "metrics.xlsx", sheet: 2 }, root)).rows).toEqual([["Ready", true]]);
    await expect(readSheet({ path: "metrics.xlsx", sheet: "Missing" }, root))
      .rejects.toMatchObject({ code: "SHEET_NOT_FOUND", available: ["Metrics", "Notes"] });

    await writeFile(join(root, "data.csv"), Buffer.from("\ufeffname,note,value\r\nEast,\"line one\nline two\",1\r\nWest,\"a,b\",2\r\n"));
    expect(await readSheet({ path: "data.csv", startRow: 2, maxRows: 1, startColumn: 2, maxColumns: 1 }, root))
      .toMatchObject({ rows: [["line one\nline two"]], totalRows: 3, totalColumns: 3,
        truncated: true, nextStartRow: 3, nextStartColumn: 3 });
    const utf16 = Buffer.from("A\tB\r\n1\t2", "utf16le");
    await writeFile(join(root, "wide.csv"), Array.from({ length: 65 }, (_, index) => `cell-${index + 1}`).join(","));
    const wide = await readSheet({ path: "wide.csv" }, root);
    expect(wide).toMatchObject({ returnedRows: 1, totalColumns: 65, endColumn: 64, truncated: true, nextStartColumn: 65 });
    expect(wide.nextStartRow).toBeUndefined();
    expect(await readSheet({ path: "wide.csv", startColumn: wide.nextStartColumn }, root))
      .toMatchObject({ rows: [["cell-65"]], truncated: false });
    await writeFile(join(root, "data.tsv"), Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]));
    expect((await readSheet({ path: "data.tsv" }, root)).rows).toEqual([["A", "B"], ["1", "2"]]);
    await writeFile(join(root, "broken.csv"), Buffer.from([0xff, 0xfe, 0x00]));
    await expect(readSheet({ path: "broken.csv" }, root)).rejects.toMatchObject({ code: "UNSUPPORTED_ENCODING" });
    await writeFile(join(root, "broken.xlsx"), Buffer.from("not a zip"));
    await expect(readSheet({ path: "broken.xlsx" }, root)).rejects.toMatchObject({ code: "SHEET_READ_FAILED" });
    await writeFile(join(root, "legacy.xls"), Buffer.from("old format"));
    await expect(readSheet({ path: "legacy.xls" }, root)).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" });
    await expect(readSheet({ path: "data.csv", sheet: "Metrics" }, root)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const compressed = await new JSZip().file("xl/worksheets/sheet1.xml", "x".repeat(1024 * 1024))
      .generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await writeFile(join(root, "compressed.xlsx"), compressed);
    await expect(readSheet({ path: "compressed.xlsx" }, root)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    await writeFile(join(outside, "private.csv"), "outside");
    await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    await expect(readSheet({ path: "linked/private.csv" }, root)).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    await expect(readSheet({ path: "../private.csv" }, root)).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    await expect(readSheet({ path: "../private.xls" }, root)).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    await expect(readSheet({ path: "data.csv", maxRows: 5_001 }, root)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(readSheet({ path: "metrics.xlsx" }, root, cancelled.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect((await readFile(join(root, "metrics.xlsx"))).subarray(0, 2).toString("ascii")).toBe("PK");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
}, 30_000);
