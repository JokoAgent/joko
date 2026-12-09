import { SPREADSHEET_PREVIEW_MAX_FILE_BYTES } from "@joko/contracts";
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import type { SpreadsheetSheetPreviewView } from "../model.js";
import {
  DEFAULT_SPREADSHEET_TABLE_LABELS,
  SpreadsheetTable,
  type SpreadsheetTableLabels
} from "./SpreadsheetTable.js";
import { Spinner } from "./ui.js";

export const XLSX_PREVIEW_MAX_CACHED_SHEETS = 4;

export interface XlsxPreviewProps {
  readonly fileKey: string;
  readonly byteSize?: number;
  readonly visible?: boolean;
  readonly readSheet: (sheetIndex: number, signal?: AbortSignal) => Promise<SpreadsheetSheetPreviewView>;
  readonly labels?: SpreadsheetTableLabels & {
    readonly loading?: string;
    readonly emptyWorkbook?: string;
    readonly tooLarge?: string;
    readonly unavailable?: string;
  };
  readonly fallbackActions?: ReactNode;
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: SpreadsheetSheetPreviewView; readonly switchingSheet: boolean }
  | { readonly kind: "oversize" }
  | { readonly kind: "error"; readonly message?: string };

export function XlsxPreview({
  fileKey,
  byteSize,
  visible = true,
  readSheet,
  labels,
  fallbackActions
}: XlsxPreviewProps): JSX.Element {
  const oversizeKnown = byteSize !== undefined && byteSize > SPREADSHEET_PREVIEW_MAX_FILE_BYTES;
  const [state, setState] = useState<LoadState>(oversizeKnown ? { kind: "oversize" } : { kind: "loading" });

  const cacheRef = useRef<{
    key: string;
    selectedSheet: number;
    sheets: Map<number, SpreadsheetSheetPreviewView>;
  }>({
    key: fileKey,
    selectedSheet: 0,
    sheets: new Map()
  });

  const readSheetRef = useRef(readSheet);
  readSheetRef.current = readSheet;

  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const requestIdRef = useRef(0);
  const readingRef = useRef(false);
  const pendingSheetRef = useRef<{ readonly key: string; readonly sheetIndex: number; readonly reqId: number } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      pendingSheetRef.current = null;
    };
  }, []);

  const drainReads = useCallback(async (): Promise<void> => {
    if (readingRef.current || !visibleRef.current) return;
    readingRef.current = true;
    try {
      while (pendingSheetRef.current !== null && visibleRef.current && mountedRef.current) {
        const next = pendingSheetRef.current;
        pendingSheetRef.current = null;
        try {
          const data = await readSheetRef.current(next.sheetIndex);
          if (!mountedRef.current || cacheRef.current.key !== next.key) continue;
          const sheets = cacheRef.current.sheets;
          if (!sheets.has(data.sheetIndex) && sheets.size >= XLSX_PREVIEW_MAX_CACHED_SHEETS) {
            const oldest = sheets.keys().next();
            if (!oldest.done) sheets.delete(oldest.value);
          }
          sheets.set(data.sheetIndex, data);
          if (data.sheetIndex !== next.sheetIndex && !sheets.has(next.sheetIndex)) {
            if (sheets.size >= XLSX_PREVIEW_MAX_CACHED_SHEETS) {
              const oldest = sheets.keys().next();
              if (!oldest.done) sheets.delete(oldest.value);
            }
            sheets.set(next.sheetIndex, data);
          }
          if (requestIdRef.current === next.reqId) {
            cacheRef.current.selectedSheet = data.sheetIndex;
            setState({ kind: "ready", data, switchingSheet: false });
          }
        } catch (error) {
          if (!mountedRef.current || requestIdRef.current !== next.reqId) continue;
          const message = error instanceof Error ? error.message : String(error);
          if (/30\s*MB|exceeds.*limit/iu.test(message)) {
            setState({ kind: "oversize" });
          } else {
            setState({ kind: "error", message });
          }
        }
      }
    } finally {
      readingRef.current = false;
    }
  }, []);

  const requestSheet = useCallback(
    (sheetIndex: number, isInitial: boolean): void => {
      if (oversizeKnown) {
        setState({ kind: "oversize" });
        return;
      }
      if (cacheRef.current.key !== fileKey) {
        cacheRef.current = { key: fileKey, selectedSheet: 0, sheets: new Map() };
      }
      cacheRef.current.selectedSheet = sheetIndex;
      const reqId = ++requestIdRef.current;

      const cached = cacheRef.current.sheets.get(sheetIndex);
      if (cached !== undefined) {
        pendingSheetRef.current = null;
        setState({ kind: "ready", data: cached, switchingSheet: false });
        return;
      }

      if (isInitial) {
        setState({ kind: "loading" });
      } else {
        setState((prev) =>
          prev.kind === "ready" ? { ...prev, switchingSheet: true } : { kind: "loading" }
        );
      }

      pendingSheetRef.current = { key: fileKey, sheetIndex, reqId };
      if (visibleRef.current) {
        void drainReads();
      }
    },
    [drainReads, fileKey, oversizeKnown]
  );

  const prevKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const isNewFile = prevKeyRef.current !== fileKey;
    prevKeyRef.current = fileKey;
    if (oversizeKnown) {
      pendingSheetRef.current = null;
      setState({ kind: "oversize" });
      return;
    }
    if (isNewFile) {
      cacheRef.current = { key: fileKey, selectedSheet: 0, sheets: new Map() };
      requestSheet(0, true);
      return;
    }
    if (visible) {
      if (pendingSheetRef.current !== null) {
        void drainReads();
      } else if (!cacheRef.current.sheets.has(cacheRef.current.selectedSheet)) {
        requestSheet(cacheRef.current.selectedSheet, state.kind !== "ready");
      }
    }
  }, [drainReads, fileKey, oversizeKnown, requestSheet, state.kind, visible]);

  const handleSelectSheet = useCallback(
    (nextIndex: number): void => {
      requestSheet(nextIndex, false);
    },
    [requestSheet]
  );

  const mergedLabels: SpreadsheetTableLabels = {
    ...DEFAULT_SPREADSHEET_TABLE_LABELS,
    ...labels
  };

  if (state.kind === "oversize") {
    return (
      <div className="spreadsheet-preview__fallback" role="status">
        <p>{labels?.tooLarge ?? "Spreadsheet exceeds 30 MB preview limit."}</p>
        {fallbackActions ? <div className="spreadsheet-preview__fallback-actions">{fallbackActions}</div> : null}
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className="spreadsheet-preview__fallback" role="alert">
        <p>{labels?.unavailable ?? state.message ?? "Unable to preview this spreadsheet."}</p>
        {fallbackActions ? <div className="spreadsheet-preview__fallback-actions">{fallbackActions}</div> : null}
      </div>
    );
  }

  if (state.kind === "loading") {
    return (
      <div className="spreadsheet-preview__state" role="status">
        <Spinner />
        <span>{labels?.loading ?? "Loading spreadsheet…"}</span>
      </div>
    );
  }

  const emptyWorkbook = state.data.sheetNames.length === 0;

  return (
    <SpreadsheetTable
      rows={state.data.rows}
      totalRows={state.data.totalRows}
      totalColumns={state.data.totalColumns}
      truncatedRows={state.data.truncatedRows}
      truncatedColumns={state.data.truncatedColumns}
      headerMode="first-row"
      visible={visible}
      sheetNames={state.data.sheetNames}
      activeSheetIndex={state.data.sheetIndex}
      onSelectSheet={handleSelectSheet}
      sheetLoading={state.switchingSheet}
      emptyMessage={emptyWorkbook ? (labels?.emptyWorkbook ?? "Workbook has no sheets") : mergedLabels.emptySheet}
      labels={mergedLabels}
    />
  );
}
