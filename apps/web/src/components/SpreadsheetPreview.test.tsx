// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpreadsheetSheetPreviewView } from "../model.js";
import { SpreadsheetTable, excelColumnLabel, isNumericCellValue } from "./SpreadsheetTable.js";
import { XLSX_PREVIEW_MAX_CACHED_SHEETS, XlsxPreview } from "./XlsxPreview.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function sheetPayload(sheetIndex: number, sheetNames = ["S0", "S1", "S2", "S3", "S4"]): SpreadsheetSheetPreviewView {
  return {
    path: "report.xlsx",
    name: "report.xlsx",
    sheetNames,
    sheetIndex,
    sheetName: sheetNames[sheetIndex] ?? "S0",
    rows: [
      ["ColA", "ColB"],
      [`Sheet-${sheetIndex}`, `${(sheetIndex + 1) * 100}`]
    ],
    totalRows: 2,
    totalColumns: 2,
    truncatedRows: false,
    truncatedColumns: false
  };
}

describe("SpreadsheetTable & XlsxPreview", () => {
  it("computes Excel column labels and right-aligned numeric cell detection", () => {
    expect(excelColumnLabel(0)).toBe("A");
    expect(excelColumnLabel(25)).toBe("Z");
    expect(excelColumnLabel(26)).toBe("AA");
    expect(isNumericCellValue("$1,250.50")).toBe(true);
    expect(isNumericCellValue("-42.8%")).toBe(true);
    expect(isNumericCellValue("2026-03-15")).toBe(false);
  });

  it("coalesces rapid sheet tab switches, evicts oldest cached sheet past 4, and defers RPC while visible=false", async () => {
    const inflight = new Map<number, ReturnType<typeof deferred<SpreadsheetSheetPreviewView>>>();
    const readSheet = vi.fn((sheetIndex: number, _signal?: AbortSignal) => {
      const d = deferred<SpreadsheetSheetPreviewView>();
      inflight.set(sheetIndex, d);
      return d.promise;
    });

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    // Mount hidden first: should queue sheet 0 without firing readSheet until visible=true
    await act(async () => {
      root.render(<XlsxPreview fileKey="wb-1" visible={false} readSheet={readSheet} />);
    });
    expect(readSheet).not.toHaveBeenCalled();

    // Flip visible=true -> fires initial sheet 0
    await act(async () => {
      root.render(<XlsxPreview fileKey="wb-1" visible={true} readSheet={readSheet} />);
    });
    expect(readSheet).toHaveBeenCalledTimes(1);
    expect(readSheet).toHaveBeenLastCalledWith(0, expect.any(AbortSignal));

    await act(async () => {
      inflight.get(0)!.resolve(sheetPayload(0));
    });
    expect(container.textContent).toContain("Sheet-0");

    const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs()).toHaveLength(5);

    // Click Sheet 1 (starts in-flight read for 1), then rapidly click Sheet 2 and Sheet 3 while 1 is still pending
    await act(async () => {
      tabs()[1]!.click();
    });
    expect(readSheet.mock.calls.map((c) => c[0])).toEqual([0, 1]);

    await act(async () => {
      tabs()[2]!.click();
      tabs()[3]!.click();
    });
    // Sheet 2 must be coalesced out while Sheet 1 is in flight!
    expect(readSheet.mock.calls.map((c) => c[0])).toEqual([0, 1]);

    await act(async () => {
      inflight.get(1)!.resolve(sheetPayload(1));
    });
    // Drains only the latest pending sheet (3), skipping 2!
    expect(readSheet.mock.calls.map((c) => c[0])).toEqual([0, 1, 3]);

    await act(async () => {
      inflight.get(3)!.resolve(sheetPayload(3));
    });
    expect(container.textContent).toContain("Sheet-3");

    // Fill cache to XLSX_PREVIEW_MAX_CACHED_SHEETS (currently cached: 0, 1, 3 -> add 2 -> cached: 0, 1, 3, 2; then add 4 -> evicts 0!)
    expect(XLSX_PREVIEW_MAX_CACHED_SHEETS).toBe(4);
    await act(async () => { tabs()[2]!.click(); });
    await act(async () => { inflight.get(2)!.resolve(sheetPayload(2)); });
    await act(async () => { tabs()[4]!.click(); });
    await act(async () => { inflight.get(4)!.resolve(sheetPayload(4)); });

    const callCountAfterFill = readSheet.mock.calls.length;
    // Sheet 1 is still cached (no new RPC)
    await act(async () => { tabs()[1]!.click(); });
    expect(readSheet.mock.calls.length).toBe(callCountAfterFill);
    expect(container.textContent).toContain("Sheet-1");

    // Sheet 0 was oldest and evicted -> clicking Sheet 0 triggers a fresh RPC
    await act(async () => { tabs()[0]!.click(); });
    expect(readSheet.mock.calls.length).toBe(callCountAfterFill + 1);
    expect(readSheet).toHaveBeenLastCalledWith(0, expect.any(AbortSignal));
  });

  it("retains measured multiline row heights and scrollTop across hidden-tab zero-rect toggles when virtualized (>200 rows)", async () => {
    const rows: string[][] = [
      ["ID", "Content"],
      ...Array.from({ length: 240 }, (_, idx) => [`${idx + 1}`, idx === 2 ? "Line 1\nLine 2\nLine 3" : `Row ${idx + 1}`])
    ];

    let currentRowHeight = 30;
    let multilineHeight = 72;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList?.contains("spreadsheet-preview__viewport")) {
        return new DOMRect(0, 0, 640, currentRowHeight === 0 ? 0 : 320);
      }
      if (this.tagName === "TR") {
        const idx = Number(this.getAttribute("data-index"));
        const h = currentRowHeight === 0 ? 0 : (idx === 2 ? multilineHeight : currentRowHeight);
        return new DOMRect(0, 0, 640, h);
      }
      return new DOMRect(0, 0, 640, 30);
    });

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <SpreadsheetTable
          rows={rows}
          totalRows={rows.length}
          totalColumns={2}
          headerMode="first-row"
          visible={true}
        />
      );
    });

    const viewport = container.querySelector<HTMLDivElement>(".spreadsheet-preview__viewport")!;
    expect(container.querySelector('[data-spreadsheet-virtualized="true"]')).not.toBeNull();

    // Scroll while visible
    await act(async () => {
      viewport.scrollTop = 180;
      viewport.dispatchEvent(new Event("scroll"));
    });

    // Hide tab (simulate display:none zero-rect measurements)
    currentRowHeight = 0;
    multilineHeight = 0;
    await act(async () => {
      root.render(
        <SpreadsheetTable
          rows={rows}
          totalRows={rows.length}
          totalColumns={2}
          headerMode="first-row"
          visible={false}
        />
      );
    });
    // Simulate container resetting scrollTop while hidden
    viewport.scrollTop = 0;

    // Show tab again -> restores scrollTop (180) and preserves cached non-zero virtualizer total height
    currentRowHeight = 30;
    multilineHeight = 72;
    await act(async () => {
      root.render(
        <SpreadsheetTable
          rows={rows}
          totalRows={rows.length}
          totalColumns={2}
          headerMode="first-row"
          visible={true}
        />
      );
    });

    expect(viewport.scrollTop).toBe(180);
    rectSpy.mockRestore();
  });
});
