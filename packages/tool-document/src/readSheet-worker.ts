import { Readable } from "node:stream";
import { parentPort, workerData } from "node:worker_threads";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { parseDelimitedWindow } from "./csv.js";

const MAX_XLSX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 100;
const MAX_XLSX_ZIP_ENTRIES = 4_096;
const XLSX_SMALL_ENTRY_BYTES = 1024 * 1024;

interface ReadRequest {
  readonly contents: Uint8Array;
  readonly delimiter?: string;
  readonly sheetSelector?: string | number;
  readonly startRow: number;
  readonly maxRows: number;
  readonly startColumn: number;
  readonly maxColumns: number;
}

class WorkerReadError extends Error {
  readonly code: "FILE_TOO_LARGE" | "SHEET_NOT_FOUND" | "UNSUPPORTED_ENCODING";
  readonly available: readonly string[] | undefined;

  constructor(code: WorkerReadError["code"], available?: readonly string[]) {
    super(code);
    this.code = code;
    this.available = available;
  }
}

function decodeUnicodeText(bytes: Uint8Array): string {
  let encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8";
  let offset = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) offset = 3;
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) { encoding = "utf-16le"; offset = 2; }
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) { encoding = "utf-16be"; offset = 2; }
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset));
  } catch {
    throw new WorkerReadError("UNSUPPORTED_ENCODING");
  }
}

function findSignature(bytes: Uint8Array, signature: number, start: number, end: number): number {
  for (let i = end - 4; i >= start; i -= 1) {
    if (bytes[i] === (signature & 0xff) && bytes[i + 1] === ((signature >>> 8) & 0xff)
      && bytes[i + 2] === ((signature >>> 16) & 0xff) && bytes[i + 3] === ((signature >>> 24) & 0xff)) return i;
  }
  return -1;
}

function centralDirectoryEntryCount(archive: Uint8Array): number | null {
  const bytes = new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findSignature(bytes, 0x06054b50, Math.max(0, bytes.length - 0xffff - 22), bytes.length);
  if (eocd < 0 || eocd + 22 > bytes.length) return null;
  const declared = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (declared === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) return MAX_XLSX_ZIP_ENTRIES + 1;
  if (declared > MAX_XLSX_ZIP_ENTRIES) return declared;
  const end = directoryOffset + directorySize;
  if (!Number.isSafeInteger(end) || end > bytes.length) return null;
  let offset = directoryOffset;
  let count = 0;
  while (offset < end) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) return null;
    offset += 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    count += 1;
    if (count > MAX_XLSX_ZIP_ENTRIES) return count;
  }
  return offset === end ? count : null;
}

async function assertSafeArchive(archive: Uint8Array): Promise<void> {
  const entryCount = centralDirectoryEntryCount(archive);
  if (entryCount !== null && entryCount > MAX_XLSX_ZIP_ENTRIES) throw new WorkerReadError("FILE_TOO_LARGE");
  const zip = await JSZip.loadAsync(archive, { createFolders: false });
  const entries = Object.values(zip.files);
  if (entries.length > MAX_XLSX_ZIP_ENTRIES) throw new WorkerReadError("FILE_TOO_LARGE");
  let compressed = 0;
  let uncompressed = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    const data = (entry as unknown as { _data?: { compressedSize?: number; uncompressedSize?: number } })._data;
    // JSZip represents empty entries without a compressed-data descriptor.
    const compressedSize = data?.compressedSize ?? 0;
    const declaredSize = data?.uncompressedSize ?? 0;
    if (!Number.isSafeInteger(compressedSize) || !Number.isSafeInteger(declaredSize)
      || compressedSize < 0 || declaredSize < 0) throw new Error("Workbook archive entry is invalid.");
    const entryLimit = compressedSize === 0 ? 0 : Math.max(XLSX_SMALL_ENTRY_BYTES, compressedSize * MAX_XLSX_COMPRESSION_RATIO);
    if (declaredSize > entryLimit || declaredSize > MAX_XLSX_UNCOMPRESSED_BYTES - uncompressed) throw new WorkerReadError("FILE_TOO_LARGE");
    compressed += compressedSize;
    let actualEntryBytes = 0;
    const stream = new Readable().wrap(entry.nodeStream());
    for await (const chunk of stream) {
      actualEntryBytes += (chunk as Buffer).byteLength;
      if (actualEntryBytes > entryLimit || actualEntryBytes > MAX_XLSX_UNCOMPRESSED_BYTES - uncompressed) {
        throw new WorkerReadError("FILE_TOO_LARGE");
      }
    }
    uncompressed += actualEntryBytes;
  }
  if (uncompressed > 0 && (compressed === 0 || uncompressed / compressed > MAX_XLSX_COMPRESSION_RATIO)) throw new WorkerReadError("FILE_TOO_LARGE");
}

type SheetCell = string | number | boolean | null;

function normalizeCell(value: unknown): SheetCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const cell = value as Record<string, unknown>;
    if (typeof cell["hyperlink"] === "string") return normalizeCell(cell["text"]) ?? cell["hyperlink"];
    if ("result" in cell) return normalizeCell(cell["result"]);
    if (typeof cell["formula"] === "string") return `=${cell["formula"]}`;
    if (Array.isArray(cell["richText"])) return cell["richText"].map(part => String((part as { text?: unknown }).text ?? "")).join("");
    if ("error" in cell) return String(cell["error"]);
  }
  return String(value);
}

async function read(request: ReadRequest): Promise<Readonly<Record<string, unknown>>> {
  if (request.delimiter !== undefined) {
    const parsed = parseDelimitedWindow(decodeUnicodeText(request.contents), {
      delimiter: request.delimiter, startRow: request.startRow, maxRows: request.maxRows,
      startColumn: request.startColumn, maxColumns: request.maxColumns, includeTotalColumns: true
    });
    const totalColumns = parsed.totalColumns ?? 0;
    const endColumn = Math.min(totalColumns, request.startColumn + request.maxColumns - 1);
    return { rows: parsed.rows, totalRows: parsed.totalRows, totalColumns, startColumn: request.startColumn,
      endColumn: Math.max(request.startColumn - 1, endColumn) };
  }
  await assertSafeArchive(request.contents);
  const workbook = new ExcelJS.Workbook();
  const { buffer, byteOffset, byteLength } = request.contents;
  await workbook.xlsx.load(
    Buffer.from(buffer, byteOffset, byteLength) as unknown as Parameters<typeof workbook.xlsx.load>[0],
    { ignoreNodes: ["dataValidations"] }
  );
  const sheetNames = workbook.worksheets.map(sheet => sheet.name);
  if (sheetNames.length === 0) return { rows: [], totalRows: 0, totalColumns: 0, startColumn: request.startColumn, endColumn: request.startColumn - 1, sheetNames };
  const worksheet = request.sheetSelector === undefined ? workbook.worksheets[0]
    : typeof request.sheetSelector === "number" ? workbook.worksheets[request.sheetSelector - 1]
      : workbook.worksheets.find(sheet => sheet.name === request.sheetSelector);
  if (!worksheet) throw new WorkerReadError("SHEET_NOT_FOUND", sheetNames);
  const totalRows = Math.max(worksheet.rowCount || 0, worksheet.actualRowCount || 0);
  const totalColumns = Math.max(worksheet.columnCount || 0, worksheet.actualColumnCount || 0);
  const endRow = Math.min(totalRows, request.startRow + request.maxRows - 1);
  const endColumn = Math.min(totalColumns, request.startColumn + request.maxColumns - 1);
  const rows: SheetCell[][] = [];
  let unavailable = 0;
  for (let row = request.startRow; row <= endRow; row += 1) {
    const worksheetRow = worksheet.findRow(row);
    const cells: SheetCell[] = [];
    for (let column = request.startColumn; column <= endColumn; column += 1) {
      const cell = worksheetRow?.findCell(column)?.master;
      if (cell?.type !== ExcelJS.ValueType.Formula) {
        cells.push(normalizeCell(cell?.value));
        continue;
      }
      const cached = cell.result;
      if (cached !== undefined && cached !== null) {
        cells.push(normalizeCell(cached));
        continue;
      }
      // ExcelJS translates shared formulas lazily. An invalid reference affects only this cell.
      let formula: string | undefined;
      try { formula = cell.formula; } catch { /* Missing master or out-of-range reference. */ }
      if (!formula) unavailable++;
      cells.push(formula ? `=${formula}` : null);
    }
    rows.push(cells);
  }
  return { rows, totalRows, totalColumns, startColumn: request.startColumn,
    ...(unavailable ? { formulaWarning: `${unavailable} uncached ${unavailable === 1 ? "formula" : "formulas"} in this window could not be expanded. Each affected cell contains null.` } : {}),
    endColumn: Math.max(request.startColumn - 1, endColumn), sheetName: worksheet.name, sheetNames };
}

async function reply(request: ReadRequest): Promise<void> {
  try {
    parentPort?.postMessage({ ok: true, result: await read(request) });
  } catch (error) {
    const expected = error instanceof WorkerReadError ? error : undefined;
    parentPort?.postMessage({ ok: false, code: expected?.code ?? "SHEET_READ_FAILED", ...(expected?.available ? { available: expected.available } : {}) });
  }
}

if (workerData === null || workerData === undefined) parentPort?.on("message", (request: ReadRequest) => { void reply(request); });
else void reply(workerData as ReadRequest);
