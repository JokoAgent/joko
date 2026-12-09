import {
  SPREADSHEET_PREVIEW_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_MAX_ROWS
} from "@joko/contracts";

export const CSV_PREVIEW_MAX_FIELD_CHARS = 4_096;
export const CSV_PREVIEW_MAX_TABLE_CHARS = 512 * 1_024;

export interface ParsedDelimitedTable {
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly totalColumns: number;
  readonly truncatedRows: boolean;
  readonly truncatedColumns: boolean;
}

export interface ParseDelimitedPreviewOptions {
  readonly delimiter?: "," | "\t";
  readonly maxRows?: number;
  readonly maxColumns?: number;
  readonly maxTableChars?: number;
}

export function parseDelimitedPreview(
  text: string,
  separatorOrOptions: "," | "\t" | ParseDelimitedPreviewOptions = ",",
  maybeOptions?: ParseDelimitedPreviewOptions
): ParsedDelimitedTable {
  const options: ParseDelimitedPreviewOptions = typeof separatorOrOptions === "string"
    ? { ...maybeOptions, delimiter: separatorOrOptions }
    : separatorOrOptions;
  const delimiter = options.delimiter ?? ",";
  const maxRows = Math.max(1, Math.trunc(options.maxRows ?? SPREADSHEET_PREVIEW_MAX_ROWS));
  const maxColumns = Math.max(1, Math.trunc(options.maxColumns ?? SPREADSHEET_PREVIEW_MAX_COLUMNS));
  const maxTableChars = Math.max(1, Math.trunc(options.maxTableChars ?? CSV_PREVIEW_MAX_TABLE_CHARS));
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  if (src.length === 0) {
    return {
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false
    };
  }

  const rows: string[][] = [];
  let totalRows = 0;
  let totalColumns = 0;
  let row: string[] = [];
  let rowColCount = 0;
  let field = "";
  let segmentStart = 0;
  let fieldClipped = false;
  let rowChars = 0;
  let tableChars = 0;
  let retainingRows = true;
  let inQuotes = false;
  let recordStarted = false;
  let atFieldStart = true;

  const append = (source: string, start: number, end: number): void => {
    if (start >= end || !retainingRows || rowColCount >= maxColumns) return;
    const allowed = Math.min(end - start, CSV_PREVIEW_MAX_FIELD_CHARS - field.length);
    if (allowed > 0) field += source.slice(start, start + allowed);
    if (allowed < end - start) fieldClipped = true;
  };

  const endField = (end: number): void => {
    append(src, segmentStart, end);
    if (retainingRows && rowColCount < maxColumns) {
      if (fieldClipped) {
        let clipped = field.slice(0, CSV_PREVIEW_MAX_FIELD_CHARS - 1);
        const tail = clipped.charCodeAt(clipped.length - 1);
        if (tail >= 0xd800 && tail <= 0xdbff) {
          clipped = clipped.slice(0, -1);
        }
        field = `${clipped}…`;
      }
      row.push(field);
      rowChars += field.length;
    }
    rowColCount += 1;
    field = "";
    fieldClipped = false;
    atFieldStart = true;
  };

  const endRow = (end: number): void => {
    endField(end);
    totalColumns = Math.max(totalColumns, rowColCount);
    totalRows += 1;
    if (retainingRows && (rows.length === 0 || tableChars + rowChars <= maxTableChars)) {
      rows.push(row);
      tableChars += rowChars;
      if (rows.length >= maxRows || tableChars >= maxTableChars) {
        retainingRows = false;
      }
    } else {
      retainingRows = false;
    }
    row = [];
    rowChars = 0;
    rowColCount = 0;
    recordStarted = false;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;

    if (inQuotes) {
      if (ch === "\"") {
        append(src, segmentStart, i);
        if (src[i + 1] === "\"") {
          append(src, i, i + 1);
          i += 1;
        } else {
          inQuotes = false;
        }
        segmentStart = i + 1;
      }
      continue;
    }

    if (ch === "\"" && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      recordStarted = true;
      segmentStart = i + 1;
      continue;
    }
    if (ch === delimiter) {
      recordStarted = true;
      endField(i);
      segmentStart = i + 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      endRow(i);
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      segmentStart = i + 1;
      continue;
    }
    atFieldStart = false;
    recordStarted = true;
  }

  if (recordStarted) endRow(src.length);

  return {
    rows,
    totalRows,
    totalColumns,
    truncatedRows: totalRows > rows.length,
    truncatedColumns: totalColumns > maxColumns
  };
}
