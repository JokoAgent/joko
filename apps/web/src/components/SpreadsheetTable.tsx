import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, type JSX, type KeyboardEvent, type ReactNode } from "react";
import { Spinner, cx } from "./ui.js";

export const SPREADSHEET_VIRTUALIZE_ROW_THRESHOLD = 200;
const ESTIMATED_ROW_HEIGHT = 30;
const NUMERIC_CELL_RE = /^[$€£¥₩₹]?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*%?$/u;

export function excelColumnLabel(index: number): string {
  let n = index + 1;
  let label = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

export function isNumericCellValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) return false;
  return NUMERIC_CELL_RE.test(trimmed);
}

export interface SpreadsheetViewModeToggleProps {
  readonly mode: "table" | "raw";
  readonly onChange: (mode: "table" | "raw") => void;
  readonly tableLabel: string;
  readonly rawLabel: string;
  readonly ariaLabel?: string;
}

export function SpreadsheetViewModeToggle({
  mode,
  onChange,
  tableLabel,
  rawLabel,
  ariaLabel
}: SpreadsheetViewModeToggleProps): JSX.Element {
  return (
    <div className="spreadsheet-mode-toggle" role="group" aria-label={ariaLabel ?? "Spreadsheet view mode"}>
      <button
        type="button"
        className={cx("spreadsheet-mode-toggle__btn", mode === "table" && "is-active")}
        aria-pressed={mode === "table"}
        onClick={() => onChange("table")}
      >
        {tableLabel}
      </button>
      <button
        type="button"
        className={cx("spreadsheet-mode-toggle__btn", mode === "raw" && "is-active")}
        aria-pressed={mode === "raw"}
        onClick={() => onChange("raw")}
      >
        {rawLabel}
      </button>
    </div>
  );
}

export interface SpreadsheetTableLabels {
  readonly emptySheet: string;
  readonly emptyFile: string;
  readonly sheetListAria: string;
  readonly dimensions: (rows: number, cols: number) => string;
  readonly truncatedBoth: (shownRows: number, totalRows: number, shownCols: number, totalCols: number) => string;
  readonly truncatedRows: (shownRows: number, totalRows: number) => string;
  readonly truncatedColumns: (shownCols: number, totalCols: number) => string;
}

export const DEFAULT_SPREADSHEET_TABLE_LABELS: SpreadsheetTableLabels = {
  emptySheet: "Empty sheet",
  emptyFile: "Empty table",
  sheetListAria: "Sheets",
  dimensions: (rows, cols) => `${rows.toLocaleString()} rows × ${cols.toLocaleString()} cols`,
  truncatedBoth: (shownRows, totalRows, shownCols, totalCols) =>
    `Showing first ${shownRows.toLocaleString()} of ${totalRows.toLocaleString()} rows and ${shownCols.toLocaleString()} of ${totalCols.toLocaleString()} columns`,
  truncatedRows: (shownRows, totalRows) =>
    `Showing first ${shownRows.toLocaleString()} of ${totalRows.toLocaleString()} rows`,
  truncatedColumns: (shownCols, totalCols) =>
    `Showing first ${shownCols.toLocaleString()} of ${totalCols.toLocaleString()} columns`
};

export interface SpreadsheetTableProps {
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly totalColumns: number;
  readonly truncatedRows?: boolean;
  readonly truncatedColumns?: boolean;
  readonly headerMode: "first-row" | "letters";
  readonly visible?: boolean;
  /** Only for a viewport that remounts when its file or owner changes. */
  readonly retainScrollOnRowRefresh?: boolean;
  readonly toolbarLeft?: ReactNode;
  readonly sheetNames?: readonly string[];
  readonly activeSheetIndex?: number;
  readonly onSelectSheet?: (index: number) => void;
  readonly sheetLoading?: boolean;
  readonly emptyMessage?: string;
  readonly labels?: SpreadsheetTableLabels;
}

export function SpreadsheetTable({
  rows,
  totalRows,
  totalColumns,
  truncatedRows = false,
  truncatedColumns = false,
  headerMode,
  visible = true,
  retainScrollOnRowRefresh = false,
  toolbarLeft,
  sheetNames,
  activeSheetIndex = 0,
  onSelectSheet,
  sheetLoading = false,
  emptyMessage,
  labels = DEFAULT_SPREADSHEET_TABLE_LABELS
}: SpreadsheetTableProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const tabButtonsRef = useRef<Map<number, HTMLButtonElement>>(new Map());
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const measuredHeightsRef = useRef<Map<number, number>>(new Map());
  const lastScrollTopRef = useRef(0);

  useEffect(() => {
    measuredHeightsRef.current.clear();
    if (!retainScrollOnRowRefresh) lastScrollTopRef.current = 0;
    else if (visibleRef.current && scrollRef.current !== null) {
      // The layout restore may have been clamped or fired no scroll event.
      lastScrollTopRef.current = scrollRef.current.scrollTop;
    }
  }, [rows, headerMode, retainScrollOnRowRefresh]);

  useLayoutEffect(() => {
    if (visible && scrollRef.current !== null && lastScrollTopRef.current > 0) {
      scrollRef.current.scrollTop = lastScrollTopRef.current;
    }
  }, [visible]);

  const columnCount = useMemo(() => {
    let max = 0;
    for (const row of rows) {
      if (row.length > max) max = row.length;
    }
    return max;
  }, [rows]);

  const letterHeaders = useMemo(
    () => Array.from({ length: columnCount }, (_, colIndex) => excelColumnLabel(colIndex)),
    [columnCount]
  );

  const firstRowHeaders = useMemo(() => {
    if (columnCount === 0 || headerMode !== "first-row" || rows.length === 0) return null;
    const firstRow = rows[0] ?? [];
    return Array.from({ length: columnCount }, (_, colIndex) => firstRow[colIndex] ?? "");
  }, [columnCount, headerMode, rows]);

  const bodyRows = useMemo(
    () => (headerMode === "first-row" ? rows.slice(1) : rows),
    [headerMode, rows]
  );

  const shouldVirtualize = bodyRows.length > SPREADSHEET_VIRTUALIZE_ROW_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? bodyRows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => measuredHeightsRef.current.get(index) ?? ESTIMATED_ROW_HEIGHT,
    overscan: 20,
    enabled: shouldVirtualize,
    measureElement: (element, entry) => {
      const idx = Number(element.getAttribute("data-index"));
      const cached = Number.isInteger(idx) && idx >= 0 ? measuredHeightsRef.current.get(idx) : undefined;
      if (!visibleRef.current) {
        return cached ?? ESTIMATED_ROW_HEIGHT;
      }
      const height = entry?.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height;
      if (height > 0) {
        if (Number.isInteger(idx) && idx >= 0) {
          measuredHeightsRef.current.set(idx, height);
        }
        return height;
      }
      return cached ?? ESTIMATED_ROW_HEIGHT;
    },
    observeElementRect: (instance, onChange) =>
      observeElementRect(instance, (rect) => {
        if (visibleRef.current && (rect.width > 0 || rect.height > 0)) {
          onChange(rect);
        }
      })
  });

  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : [];
  const topSpacerHeight = shouldVirtualize && virtualItems.length > 0 ? (virtualItems[0]?.start ?? 0) : 0;
  const bottomSpacerHeight = shouldVirtualize && virtualItems.length > 0
    ? Math.max(0, virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]?.end ?? 0))
    : 0;

  const hasSheetBar = Boolean(sheetNames && sheetNames.length > 0);
  const dimensionsText = totalRows > 0 || totalColumns > 0
    ? labels.dimensions(totalRows, totalColumns)
    : null;

  const truncationText = useMemo(() => {
    if (!truncatedRows && !truncatedColumns) return null;
    if (truncatedRows && truncatedColumns) {
      return labels.truncatedBoth(rows.length, totalRows, columnCount, totalColumns);
    }
    if (truncatedRows) {
      return labels.truncatedRows(rows.length, totalRows);
    }
    return labels.truncatedColumns(columnCount, totalColumns);
  }, [columnCount, labels, rows.length, totalColumns, totalRows, truncatedColumns, truncatedRows]);

  const handleSheetKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number): void => {
    if (!sheetNames || sheetNames.length <= 1 || !onSelectSheet) return;
    let nextIndex: number | null = null;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (currentIndex + 1) % sheetNames.length;
        break;
      case "ArrowLeft":
        nextIndex = (currentIndex - 1 + sheetNames.length) % sheetNames.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = sheetNames.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const targetBtn = tabButtonsRef.current.get(nextIndex);
    targetBtn?.focus();
    targetBtn?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (sheetLoading || nextIndex !== activeSheetIndex) onSelectSheet(nextIndex);
  };

  const renderRow = (row: readonly string[], bodyIndex: number, key: number): JSX.Element => {
    const displayRowNumber = headerMode === "first-row" ? bodyIndex + 2 : bodyIndex + 1;
    return (
      <tr
        key={key}
        data-index={shouldVirtualize ? bodyIndex : undefined}
        ref={shouldVirtualize ? virtualizer.measureElement : undefined}
        className="spreadsheet-table__row"
      >
        <th scope="row" className="spreadsheet-table__row-gutter">
          {displayRowNumber}
        </th>
        {Array.from({ length: columnCount }, (_, colIndex) => {
          const value = row[colIndex] ?? "";
          const numeric = isNumericCellValue(value);
          return (
            <td
              key={colIndex}
              className={cx("spreadsheet-table__cell", numeric && "is-numeric")}
            >
              {value}
            </td>
          );
        })}
      </tr>
    );
  };

  const isEmpty = rows.length === 0 || columnCount === 0;

  return (
    <div className="spreadsheet-preview" data-spreadsheet-virtualized={shouldVirtualize ? "true" : "false"}>
      {toolbarLeft ? (
        <div className="spreadsheet-preview__toolbar">
          <div className="spreadsheet-preview__toolbar-left">{toolbarLeft}</div>
          {dimensionsText && !hasSheetBar ? (
            <span className="spreadsheet-preview__dimensions">{dimensionsText}</span>
          ) : null}
        </div>
      ) : null}

      {truncationText ? (
        <div role="status" className="spreadsheet-preview__truncation">
          {truncationText}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className={cx("spreadsheet-preview__viewport", shouldVirtualize && "is-virtualized")}
        onScroll={(event) => {
          if (visibleRef.current) {
            lastScrollTopRef.current = event.currentTarget.scrollTop;
          }
        }}
      >
        {sheetLoading ? (
          <div className="spreadsheet-preview__state">
            <Spinner />
          </div>
        ) : isEmpty ? (
          <div className="spreadsheet-preview__state">
            {emptyMessage ?? (headerMode === "letters" ? labels.emptySheet : labels.emptyFile)}
          </div>
        ) : (
          <table className="spreadsheet-table">
            <thead>
              <tr className="spreadsheet-table__letter-row">
                <th scope="col" className="spreadsheet-table__corner-gutter" aria-hidden="true" />
                {letterHeaders.map((letter, colIndex) => (
                  <th key={colIndex} scope="col" className="spreadsheet-table__col-letter">
                    {letter}
                  </th>
                ))}
              </tr>
              {firstRowHeaders !== null ? (
                <tr className="spreadsheet-table__header-row">
                  <th scope="row" className="spreadsheet-table__header-gutter">1</th>
                  {firstRowHeaders.map((headerText, colIndex) => (
                    <th key={colIndex} scope="col" className="spreadsheet-table__col-header">
                      {headerText}
                    </th>
                  ))}
                </tr>
              ) : null}
            </thead>
            <tbody>
              {shouldVirtualize ? (
                <>
                  {topSpacerHeight > 0 ? (
                    <tr aria-hidden="true" className="spreadsheet-table__spacer">
                      <td colSpan={columnCount + 1} style={{ height: topSpacerHeight, padding: 0, border: 0 }} />
                    </tr>
                  ) : null}
                  {virtualItems.map((item) => {
                    const row = bodyRows[item.index];
                    return row ? renderRow(row, item.index, item.index) : null;
                  })}
                  {bottomSpacerHeight > 0 ? (
                    <tr aria-hidden="true" className="spreadsheet-table__spacer">
                      <td colSpan={columnCount + 1} style={{ height: bottomSpacerHeight, padding: 0, border: 0 }} />
                    </tr>
                  ) : null}
                </>
              ) : (
                bodyRows.map((row, idx) => renderRow(row, idx, idx))
              )}
            </tbody>
          </table>
        )}
      </div>

      {hasSheetBar || (!toolbarLeft && dimensionsText) ? (
        <div className="spreadsheet-preview__footer">
          {hasSheetBar ? (
            <div
              role="tablist"
              aria-label={labels.sheetListAria}
              className="spreadsheet-preview__sheet-tabs"
            >
              {sheetNames!.map((sheetName, index) => {
                const selected = index === activeSheetIndex;
                return (
                  <button
                    key={`${sheetName}-${index}`}
                    ref={(el) => {
                      if (el) tabButtonsRef.current.set(index, el);
                      else tabButtonsRef.current.delete(index);
                    }}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    className={cx("spreadsheet-preview__sheet-tab", selected && "is-active")}
                    onClick={() => {
                      if (sheetLoading || index !== activeSheetIndex) onSelectSheet?.(index);
                    }}
                    onKeyDown={(e) => handleSheetKeyDown(e, index)}
                  >
                    {sheetName}
                  </button>
                );
              })}
            </div>
          ) : <div />}
          {dimensionsText ? (
            <span className="spreadsheet-preview__dimensions">{dimensionsText}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
