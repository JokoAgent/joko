import { describe, expect, it } from "vitest";
import { CSV_PREVIEW_MAX_FIELD_CHARS, parseDelimitedPreview } from "./csv-parser.js";

describe("parseDelimitedPreview RFC 4180 & memory-cap guarantees", () => {
  it("strips UTF-8 BOM, handles quoted delimiters/escaped quotes/embedded CRLF newlines, and treats mid-field quotes literally", () => {
    const csv = [
      "\uFEFFid,title,notes",
      `1,"Hello, ""World""","Line 1\r\nLine 2"`,
      `2, size 15" monitor ,plain`
    ].join("\r\n");

    const parsed = parseDelimitedPreview(csv, ",");
    expect(parsed.totalRows).toBe(3);
    expect(parsed.totalColumns).toBe(3);
    expect(parsed.truncatedRows).toBe(false);
    expect(parsed.truncatedColumns).toBe(false);
    expect(parsed.rows).toEqual([
      ["id", "title", "notes"],
      ["1", `Hello, "World"`, "Line 1\r\nLine 2"],
      ["2", ` size 15" monitor `, "plain"]
    ]);
  });

  it("supports TSV tab delimiters without splitting on commas", () => {
    const tsv = "colA\tcolB\n1,000\t\"multi\tpart\"\n";
    const parsed = parseDelimitedPreview(tsv, "\t");
    expect(parsed.totalRows).toBe(2);
    expect(parsed.totalColumns).toBe(2);
    expect(parsed.rows).toEqual([
      ["colA", "colB"],
      ["1,000", "multi\tpart"]
    ]);
  });

  it("clips > 4096-char fields cleanly without leaving an unpaired UTF-16 high surrogate at the clip boundary", () => {
    // Place an emoji (2 UTF-16 code units: high surrogate at 4094, low surrogate at 4095) right across index 4094..4095
    const prefix = "a".repeat(CSV_PREVIEW_MAX_FIELD_CHARS - 2);
    const emoji = "🚀"; // length === 2 in UTF-16
    expect(prefix.length).toBe(4094);
    const raw = `${prefix}${emoji}trailing,second`;

    const parsed = parseDelimitedPreview(raw, ",");
    const cell = parsed.rows[0]?.[0] ?? "";
    expect(cell.endsWith("…")).toBe(true);
    expect(cell.length).toBeLessThanOrEqual(CSV_PREVIEW_MAX_FIELD_CHARS);
    // Verify zero lone surrogates exist in the clipped string
    for (let i = 0; i < cell.length; i += 1) {
      const code = cell.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = cell.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      } else {
        expect(code < 0xdc00 || code > 0xdfff).toBe(true);
      }
    }
    expect(parsed.rows[0]?.[1]).toBe("second");
  });

  it("enforces row, column, and table character retention caps while still counting exact totalRows and totalColumns", () => {
    const header = Array.from({ length: 8 }, (_, i) => `h${i}`).join(",");
    const dataRows = Array.from({ length: 10 }, (_, r) =>
      Array.from({ length: 8 }, (_, c) => `r${r}c${c}-${"x".repeat(20)}`).join(",")
    );
    const input = [header, ...dataRows].join("\n");

    const byRowsAndCols = parseDelimitedPreview(input, {
      delimiter: ",",
      maxRows: 4,
      maxColumns: 3
    });
    expect(byRowsAndCols.rows).toHaveLength(4);
    expect(byRowsAndCols.rows[0]).toEqual(["h0", "h1", "h2"]);
    expect(byRowsAndCols.totalRows).toBe(11);
    expect(byRowsAndCols.totalColumns).toBe(8);
    expect(byRowsAndCols.truncatedRows).toBe(true);
    expect(byRowsAndCols.truncatedColumns).toBe(true);

    const byTableChars = parseDelimitedPreview(input, {
      delimiter: ",",
      maxRows: 100,
      maxColumns: 100,
      maxTableChars: 260
    });
    expect(byTableChars.rows.length).toBeGreaterThanOrEqual(1);
    expect(byTableChars.rows.length).toBeLessThan(11);
    expect(byTableChars.totalRows).toBe(11);
    expect(byTableChars.totalColumns).toBe(8);
    expect(byTableChars.truncatedRows).toBe(true);
  });
});
