import { Readable } from "node:stream";
import { parentPort } from "node:worker_threads";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import type {
  SpreadsheetPreviewWorkerResponse,
  SpreadsheetPreviewWorkerTask,
  SpreadsheetSheetPreview,
} from "./spreadsheetPreview.js";

const SPREADSHEET_PREVIEW_MAX_FILE_BYTES = 30 * 1024 * 1024;
const SPREADSHEET_PREVIEW_DEFAULT_MAX_ROWS = 2000;
const SPREADSHEET_PREVIEW_HARD_MAX_ROWS = 5000;
const SPREADSHEET_PREVIEW_DEFAULT_MAX_COLUMNS = 100;
const SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS = 256;
const MAX_SHEET_INDEX = 10_000;

const MAX_XLSX_ZIP_ENTRIES = 4096;
const MAX_XLSX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 100;
const XLSX_SMALL_ENTRY_BYTES = 1024 * 1024;
const MAX_PREVIEW_PAYLOAD_BYTES = 8 * 1024 * 1024;

type WorkerErrorCode = "FILE_TOO_LARGE" | "PAYLOAD_TOO_LARGE" | "INVALID_XLSX";

class WorkerPreviewError extends Error {
  readonly code: WorkerErrorCode;

  constructor(code: WorkerErrorCode, message: string) {
    super(message);
    this.name = "WorkerPreviewError";
    this.code = code;
  }
}

function clampBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (Number.isNaN(n)) return fallback;
  if (n === Number.POSITIVE_INFINITY) return max;
  if (n === Number.NEGATIVE_INFINITY) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function previewStringCost(text: string): number {
  return 16 + text.length * 3;
}

function verifyZipCentralDirectory(bytes: Uint8Array): void {
  if (bytes.byteLength < 22) {
    throw new WorkerPreviewError("INVALID_XLSX", "Invalid or truncated spreadsheet archive.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minEocdOffset = Math.max(0, bytes.byteLength - 0xffff - 22);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= minEocdOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLength = view.getUint16(i + 20, true);
      if (i + 22 + commentLength === bytes.byteLength) {
        eocd = i;
        break;
      }
      if (eocd < 0) {
        eocd = i;
      }
    }
  }
  if (eocd < 0) {
    throw new WorkerPreviewError("INVALID_XLSX", "Missing ZIP end of central directory record.");
  }

  const diskNumber = view.getUint16(eocd + 4, true);
  const cdDiskNumber = view.getUint16(eocd + 6, true);
  const diskEntries = view.getUint16(eocd + 8, true);
  const declaredEntries = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);

  if (
    diskNumber === 0xffff ||
    cdDiskNumber === 0xffff ||
    diskEntries === 0xffff ||
    declaredEntries === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff
  ) {
    throw new WorkerPreviewError("FILE_TOO_LARGE", "ZIP64 spreadsheet archives are not supported.");
  }
  if (diskNumber !== 0 || cdDiskNumber !== 0 || diskEntries !== declaredEntries) {
    throw new WorkerPreviewError("INVALID_XLSX", "Multi-disk spreadsheet archives are not supported.");
  }
  if (declaredEntries > MAX_XLSX_ZIP_ENTRIES) {
    throw new WorkerPreviewError("FILE_TOO_LARGE", "Too many ZIP entries in workbook.");
  }

  const cdEnd = directoryOffset + directorySize;
  if (!Number.isSafeInteger(cdEnd) || directoryOffset > eocd || cdEnd > eocd) {
    throw new WorkerPreviewError("INVALID_XLSX", "Truncated or out-of-bounds ZIP central directory.");
  }

  let offset = directoryOffset;
  let count = 0;
  let totalCompressed = 0;
  let totalUncompressed = 0;

  while (offset < cdEnd) {
    if (offset + 46 > cdEnd || view.getUint32(offset, true) !== 0x02014b50) {
      throw new WorkerPreviewError("INVALID_XLSX", "Corrupt or truncated ZIP central directory entry.");
    }
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const entryDiskStart = view.getUint16(offset + 34, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);

    if (
      entryDiskStart === 0xffff ||
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new WorkerPreviewError("FILE_TOO_LARGE", "ZIP64 spreadsheet archive entries are not supported.");
    }

    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > cdEnd || localHeaderOffset + 30 > bytes.byteLength) {
      throw new WorkerPreviewError("INVALID_XLSX", "Truncated ZIP archive entry.");
    }

    count += 1;
    if (count > MAX_XLSX_ZIP_ENTRIES) {
      throw new WorkerPreviewError("FILE_TOO_LARGE", "Too many ZIP entries in workbook.");
    }

    const entryLimit =
      compressedSize === 0
        ? 0
        : Math.max(XLSX_SMALL_ENTRY_BYTES, compressedSize * MAX_XLSX_COMPRESSION_RATIO);
    if (
      uncompressedSize > entryLimit ||
      uncompressedSize > MAX_XLSX_UNCOMPRESSED_BYTES - totalUncompressed
    ) {
      throw new WorkerPreviewError("FILE_TOO_LARGE", "Workbook exceeds uncompressed size limit.");
    }

    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
    offset = nextOffset;
  }

  if (offset !== cdEnd || count !== declaredEntries) {
    throw new WorkerPreviewError("INVALID_XLSX", "ZIP central directory size or entry count mismatch.");
  }

  if (
    totalUncompressed > 0 &&
    (totalCompressed === 0 || totalUncompressed / totalCompressed > MAX_XLSX_COMPRESSION_RATIO)
  ) {
    throw new WorkerPreviewError("FILE_TOO_LARGE", "Workbook compression ratio exceeds safety limit.");
  }
}

async function assertSafeXlsxArchive(archive: Uint8Array): Promise<Uint8Array> {
  if (!(archive instanceof Uint8Array)) {
    throw new WorkerPreviewError("INVALID_XLSX", "Invalid spreadsheet buffer.");
  }
  if (archive.byteLength > SPREADSHEET_PREVIEW_MAX_FILE_BYTES) {
    throw new WorkerPreviewError("FILE_TOO_LARGE", "Spreadsheet exceeds 30 MB preview limit.");
  }
  const bytes = new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength);
  verifyZipCentralDirectory(bytes);

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes, { createFolders: false });
  } catch {
    throw new WorkerPreviewError("INVALID_XLSX", "Invalid or unsupported spreadsheet archive.");
  }

  const entries = Object.values(zip.files);
  if (entries.length > MAX_XLSX_ZIP_ENTRIES) {
    throw new WorkerPreviewError("FILE_TOO_LARGE", "Too many ZIP entries in workbook.");
  }

  let totalCompressed = 0;
  let totalUncompressed = 0;

  for (const entry of entries) {
    if (entry.dir) continue;
    const data = (entry as unknown as { _data?: { compressedSize?: number; uncompressedSize?: number } })._data;
    const compressedSize = data?.compressedSize ?? 0;
    const declaredSize = data?.uncompressedSize ?? 0;
    if (
      !Number.isSafeInteger(compressedSize) ||
      !Number.isSafeInteger(declaredSize) ||
      compressedSize < 0 ||
      declaredSize < 0
    ) {
      throw new WorkerPreviewError("INVALID_XLSX", "Workbook archive entry is invalid.");
    }

    const entryLimit =
      compressedSize === 0
        ? 0
        : Math.max(XLSX_SMALL_ENTRY_BYTES, compressedSize * MAX_XLSX_COMPRESSION_RATIO);
    if (
      declaredSize > entryLimit ||
      declaredSize > MAX_XLSX_UNCOMPRESSED_BYTES - totalUncompressed
    ) {
      throw new WorkerPreviewError("FILE_TOO_LARGE", "Workbook exceeds uncompressed size limit.");
    }
    totalCompressed += compressedSize;

    let actualEntryBytes = 0;
    try {
      const stream = new Readable().wrap(entry.nodeStream());
      for await (const chunk of stream) {
        actualEntryBytes += (chunk as Buffer).byteLength;
        if (
          actualEntryBytes > entryLimit ||
          actualEntryBytes > MAX_XLSX_UNCOMPRESSED_BYTES - totalUncompressed
        ) {
          throw new WorkerPreviewError("FILE_TOO_LARGE", "Workbook exceeds uncompressed size limit.");
        }
      }
    } catch (error) {
      if (error instanceof WorkerPreviewError) {
        throw error;
      }
      throw new WorkerPreviewError("INVALID_XLSX", "Corrupt compressed entry in spreadsheet archive.");
    }

    totalUncompressed += actualEntryBytes;
  }

  if (
    totalUncompressed > 0 &&
    (totalCompressed === 0 || totalUncompressed / totalCompressed > MAX_XLSX_COMPRESSION_RATIO)
  ) {
    throw new WorkerPreviewError("FILE_TOO_LARGE", "Workbook compression ratio exceeds safety limit.");
  }

  return bytes;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad4(n: number): string {
  if (n < 0) return `-${pad4(-n)}`;
  return String(n).padStart(4, "0");
}

function formatDateCell(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  const y = pad4(date.getUTCFullYear());
  const m = pad2(date.getUTCMonth() + 1);
  const d = pad2(date.getUTCDate());
  const hh = date.getUTCHours();
  const mm = date.getUTCMinutes();
  const ss = date.getUTCSeconds();
  if (hh === 0 && mm === 0 && ss === 0) {
    return `${y}-${m}-${d}`;
  }
  return `${y}-${m}-${d} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
}

function formatFormulaString(formula: string): string {
  if (formula.length === 0) return "";
  return formula.startsWith("=") ? formula : `=${formula}`;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return formatDateCell(value);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj["richText"])) {
      return obj["richText"]
        .map((part) => {
          if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
            return (part as { text: string }).text;
          }
          return "";
        })
        .join("");
    }
    if ("result" in obj && obj["result"] !== undefined && obj["result"] !== null) {
      return formatCellValue(obj["result"]);
    }
    if (typeof obj["formula"] === "string") {
      return formatFormulaString(obj["formula"]);
    }
    if ("error" in obj && obj["error"] !== undefined && obj["error"] !== null) {
      return typeof obj["error"] === "string" ? obj["error"] : String(obj["error"]);
    }
    if (typeof obj["text"] === "string") return obj["text"];
    if (typeof obj["hyperlink"] === "string") return obj["hyperlink"];
    if ("sharedFormula" in obj || "formula" in obj) return "";
  }
  return String(value);
}

function formatCell(cell: ExcelJS.Cell): string {
  if (cell.type !== ExcelJS.ValueType.Formula) {
    return formatCellValue(cell.value);
  }
  const result = cell.result;
  if (result !== undefined && result !== null) {
    return formatCellValue(result);
  }
  let formula: string | undefined;
  try {
    formula = cell.formula;
  } catch {
    return "";
  }
  return typeof formula === "string" && formula.length > 0 ? formatFormulaString(formula) : "";
}

interface SparseInternalRow {
  readonly number: number;
  eachCell(callback: (cell: ExcelJS.Cell, colNumber: number) => void): void;
}

function discoverWorksheetDimensions(worksheet: ExcelJS.Worksheet): {
  readonly totalRows: number;
  readonly totalColumns: number;
} {
  const internalRows = (worksheet as unknown as { _rows?: readonly (SparseInternalRow | undefined)[] })._rows;
  if (Array.isArray(internalRows)) {
    let maxRow = 0;
    let maxCol = 0;
    (internalRows as readonly (SparseInternalRow | undefined)[]).forEach((row) => {
      if (!row) return;
      row.eachCell((_cell: ExcelJS.Cell, colNumber: number) => {
        if (row.number > maxRow) maxRow = row.number;
        if (colNumber > maxCol) maxCol = colNumber;
      });
    });
    return { totalRows: maxRow, totalColumns: maxCol };
  }
  return {
    totalRows: Math.max(worksheet.rowCount || 0, worksheet.actualRowCount || 0),
    totalColumns: Math.max(worksheet.columnCount || 0, worksheet.actualColumnCount || 0),
  };
}

async function parsePreview(task: SpreadsheetPreviewWorkerTask): Promise<SpreadsheetSheetPreview> {
  const bytes = await assertSafeXlsxArchive(task.buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as unknown as Parameters<
        typeof workbook.xlsx.load
      >[0],
      { ignoreNodes: ["dataValidations"] },
    );
  } catch {
    throw new WorkerPreviewError("INVALID_XLSX", "Failed to parse spreadsheet workbook.");
  }

  const worksheets = workbook.worksheets;
  if (worksheets.length === 0) {
    return {
      sheetNames: [],
      sheetIndex: 0,
      sheetName: "",
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false,
    };
  }

  const sheetNames = worksheets.map((ws) => ws.name);
  const clampedRequestedIndex = clampBoundedInt(task.sheetIndex, 0, 0, MAX_SHEET_INDEX);
  const safeIndex = Math.max(0, Math.min(worksheets.length - 1, clampedRequestedIndex));
  const worksheet = worksheets[safeIndex]!;

  const maxRows = clampBoundedInt(
    task.maxRows,
    SPREADSHEET_PREVIEW_DEFAULT_MAX_ROWS,
    1,
    SPREADSHEET_PREVIEW_HARD_MAX_ROWS,
  );
  const maxColumns = clampBoundedInt(
    task.maxColumns,
    SPREADSHEET_PREVIEW_DEFAULT_MAX_COLUMNS,
    1,
    SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS,
  );

  const { totalRows, totalColumns } = discoverWorksheetDimensions(worksheet);
  const rowLimit = Math.min(totalRows, maxRows);
  const colLimit = Math.min(totalColumns, maxColumns);

  let remaining = MAX_PREVIEW_PAYLOAD_BYTES - 256 - previewStringCost(worksheet.name);
  for (const name of sheetNames) {
    remaining -= previewStringCost(name);
  }
  if (remaining < 0) {
    throw new WorkerPreviewError("PAYLOAD_TOO_LARGE", "Workbook metadata exceeds preview size limit.");
  }

  const rows: string[][] = [];
  rowLoop: for (let r = 1; r <= rowLimit; r += 1) {
    const row = worksheet.findRow(r);
    const cells: string[] = [];
    remaining -= 16;
    if (remaining < 0) break;
    for (let c = 1; c <= colLimit; c += 1) {
      const cell = row?.findCell(c);
      const text =
        !cell || (cell.isMerged && cell.master && cell.master !== cell) ? "" : formatCell(cell);
      remaining -= previewStringCost(text);
      if (remaining < 0) break rowLoop;
      cells.push(text);
    }
    rows.push(cells);
  }

  if (remaining < 0 && rows.length === 0) {
    throw new WorkerPreviewError("PAYLOAD_TOO_LARGE", "First spreadsheet row exceeds preview size limit.");
  }

  return {
    sheetNames,
    sheetIndex: safeIndex,
    sheetName: worksheet.name,
    rows,
    totalRows,
    totalColumns,
    truncatedRows: totalRows > rows.length,
    truncatedColumns: totalColumns > colLimit,
  };
}

let taskChain: Promise<void> = Promise.resolve();

parentPort?.on("message", (task: SpreadsheetPreviewWorkerTask) => {
  taskChain = taskChain.then(async () => {
    try {
      const data = await parsePreview(task);
      const response: SpreadsheetPreviewWorkerResponse = {
        id: task.id,
        ok: true,
        data,
      };
      parentPort?.postMessage(response);
    } catch (error) {
      const expected = error instanceof WorkerPreviewError ? error : undefined;
      const response: SpreadsheetPreviewWorkerResponse = {
        id: task?.id ?? -1,
        ok: false,
        code: expected?.code ?? "INVALID_XLSX",
        message: expected?.message ?? "Failed to parse spreadsheet workbook.",
      };
      parentPort?.postMessage(response);
    }
  });
});
