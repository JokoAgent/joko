import { Worker, type WorkerOptions } from "node:worker_threads";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { delimiterForExtension } from "./csv.js";
import { readDocumentInput } from "./input.js";
import type { DocumentPathAuthorizer } from "./document-path.js";

const DEFAULT_MAX_ROWS = 200;
const HARD_MAX_ROWS = 5_000;
const DEFAULT_MAX_COLUMNS = 64;
const HARD_MAX_COLUMNS = 256;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const SHEET_READ_TIMEOUT_MS = 15_000;
const WORKBOOK_WORKER_IDLE_MS = 15_000;
const MAX_WORKBOOK_READS = 4;

const ReadSheetSchema = z.strictObject({
  path: z.string().min(1).max(4_096),
  sheet: z.union([z.string().min(1).max(31), z.number().int().min(1)]).optional(),
  startRow: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - HARD_MAX_ROWS).default(1),
  maxRows: z.number().int().min(1).max(HARD_MAX_ROWS).default(DEFAULT_MAX_ROWS),
  startColumn: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - HARD_MAX_COLUMNS).default(1),
  maxColumns: z.number().int().min(1).max(HARD_MAX_COLUMNS).default(DEFAULT_MAX_COLUMNS)
});

export class SheetReadError extends Error {
  constructor(readonly code: "INVALID_ARGUMENT" | "UNSUPPORTED_FORMAT" | "UNSUPPORTED_ENCODING" | "FILE_TOO_LARGE" | "SHEET_NOT_FOUND" | "READ_TIMEOUT" | "SHEET_READ_FAILED", message: string, readonly available?: readonly string[]) {
    super(message);
    this.name = "SheetReadError";
  }
}

type SheetCell = string | number | boolean | null;
interface SheetWindow {
  readonly rows: SheetCell[][];
  readonly totalRows: number;
  readonly totalColumns: number;
  readonly startColumn: number;
  readonly endColumn: number;
  readonly sheetName?: string;
  readonly sheetNames?: string[];
  readonly formulaWarning?: string;
}

export interface ReadSheetResult extends SheetWindow {
  readonly path: string;
  readonly format: string;
  readonly sheet?: string;
  readonly startRow: number;
  readonly endRow: number;
  readonly returnedRows: number;
  readonly truncated: boolean;
  readonly nextStartRow?: number;
  readonly nextStartColumn?: number;
}

type WorkerMessage = { readonly ok: true; readonly result: SheetWindow }
  | { readonly ok: false; readonly code: string; readonly available?: readonly string[] };

let workbookWorker: Worker | undefined;
let workerIdle: NodeJS.Timeout | undefined;
let workbookReadInFlight = false;
const workbookReads: Array<() => Promise<void>> = [];

function createSheetWorker(options?: WorkerOptions): Worker {
  const ownFile = fileURLToPath(import.meta.url);
  const sourceMode = ownFile.endsWith(".ts");
  const workerFile = fileURLToPath(new URL(sourceMode ? "./readSheet-worker.ts" : "./readSheet-worker.js", import.meta.url));
  const execArgv = sourceMode ? ["--import", import.meta.resolve("tsx")] : [];
  return new Worker(workerFile, {
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
    execArgv,
    ...options
  });
}

function getWorkbookWorker(): Worker {
  if (workbookWorker) return workbookWorker;
  const worker = createSheetWorker();
  const forget = () => { if (workbookWorker === worker) workbookWorker = undefined; };
  worker.on("error", forget);
  worker.once("exit", forget);
  workbookWorker = worker;
  return worker;
}

function pumpWorkbookReads(): void {
  if (workbookReadInFlight) return;
  clearTimeout(workerIdle);
  const next = workbookReads.shift();
  if (!next) {
    const worker = workbookWorker;
    if (!worker) return;
    workerIdle = setTimeout(() => {
      if (workbookWorker !== worker) return;
      workbookWorker = undefined;
      void worker.terminate().catch(() => undefined);
    }, WORKBOOK_WORKER_IDLE_MS);
    workerIdle.unref();
    return;
  }
  workbookReadInFlight = true;
  void next().finally(() => {
    workbookReadInFlight = false;
    pumpWorkbookReads();
  });
}

async function enqueueWorkbookRead(read: (signal: AbortSignal) => Promise<SheetWindow>, signal?: AbortSignal): Promise<SheetWindow> {
  signal?.throwIfAborted();
  if (workbookReads.length + Number(workbookReadInFlight) >= MAX_WORKBOOK_READS) {
    throw new SheetReadError("READ_TIMEOUT", "Too many workbook reads are pending. Try again when another read finishes.");
  }
  return await new Promise<SheetWindow>((resolveResult, reject) => {
    const controller = new AbortController();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const run = async () => {
      try { resolveResult(await read(controller.signal)); }
      catch (error) { reject(error); }
      finally { cleanup(); }
    };
    const cancel = (error: SheetReadError) => {
      const queued = workbookReads.indexOf(run);
      if (queued >= 0) {
        workbookReads.splice(queued, 1);
        cleanup();
      }
      controller.abort(error);
      reject(error);
    };
    const onAbort = () => cancel(new SheetReadError("SHEET_READ_FAILED", "Table read was cancelled."));
    const timer = setTimeout(() => cancel(new SheetReadError("READ_TIMEOUT", "Table read timed out.")), SHEET_READ_TIMEOUT_MS);
    workbookReads.push(run);
    signal?.addEventListener("abort", onAbort, { once: true });
    pumpWorkbookReads();
  });
}

async function readSheetInWorker(bytes: Buffer, input: z.output<typeof ReadSheetSchema>, delimiter: string | undefined,
  signal: AbortSignal | undefined): Promise<SheetWindow> {
  signal?.throwIfAborted();
  const contents = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const workbook = delimiter === undefined;
  const subject = workbook ? "Workbook" : "Delimited table";
  const data = { contents, delimiter, sheetSelector: input.sheet, startRow: input.startRow, maxRows: input.maxRows,
    startColumn: input.startColumn, maxColumns: input.maxColumns };
  const transferList = [bytes.buffer as ArrayBuffer];
  const worker = workbook ? getWorkbookWorker() : createSheetWorker({ workerData: data, transferList });
  let retire = !workbook;
  try {
    return await new Promise<SheetWindow>((resolveResult, reject) => {
      const finish = (result?: SheetWindow, error?: Error): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        if (error) reject(error);
        else resolveResult(result!);
      };
      const fail = (error: SheetReadError): void => {
        retire = true;
        finish(undefined, error);
      };
      const onAbort = (): void => fail(signal?.reason instanceof SheetReadError ? signal.reason
        : new SheetReadError("SHEET_READ_FAILED", "Table read was cancelled."));
      const timer = workbook ? undefined
        : setTimeout(() => fail(new SheetReadError("READ_TIMEOUT", "Table read timed out.")), SHEET_READ_TIMEOUT_MS);
      const onMessage = (message: WorkerMessage): void => {
        if (message?.ok === true) finish(message.result);
        else if (message?.ok === false && message.code === "FILE_TOO_LARGE") finish(undefined, new SheetReadError("FILE_TOO_LARGE", "Workbook archive exceeds the safe parse budget."));
        else if (message?.ok === false && message.code === "SHEET_NOT_FOUND") finish(undefined, new SheetReadError("SHEET_NOT_FOUND", "Worksheet was not found.", message.available));
        else if (message?.ok === false && message.code === "UNSUPPORTED_ENCODING") finish(undefined, new SheetReadError("UNSUPPORTED_ENCODING", "Table text must be valid UTF-8 or BOM-marked UTF-16."));
        else finish(undefined, new SheetReadError("SHEET_READ_FAILED", `${subject} could not be read.`));
      };
      const onError = () => fail(new SheetReadError("SHEET_READ_FAILED", `${subject} parser failed.`));
      const onExit = () => fail(new SheetReadError("SHEET_READ_FAILED", `${subject} parser exited without a result.`));
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      if (workbook) {
        worker.ref();
        try { worker.postMessage(data, transferList); }
        catch { onError(); }
      }
    });
  } finally {
    if (retire) {
      if (workbookWorker === worker) workbookWorker = undefined;
      await worker.terminate().catch(() => undefined);
    } else {
      worker.unref();
    }
  }
}

export async function readSheet(input: unknown, root: string, signal?: AbortSignal, authorizePath?: DocumentPathAuthorizer): Promise<ReadSheetResult> {
  const validated = ReadSheetSchema.safeParse(input);
  if (!validated.success) throw new SheetReadError("INVALID_ARGUMENT", "Table read arguments are invalid.");
  const request = validated.data;
  const extension = extname(request.path).toLowerCase();
  const workbook = extension === ".xlsx" || extension === ".xlsm";
  const text = extension === ".csv" || extension === ".tsv" || extension === ".tab" || extension === ".txt";
  const readInput = (inputSignal?: AbortSignal) => readDocumentInput({ root, inPath: request.path, maxBytes: MAX_INPUT_BYTES,
    ...(inputSignal ? { signal: inputSignal } : {}), ...(authorizePath ? { authorizePath } : {}) });
  let window: SheetWindow;
  if (workbook) {
    window = await enqueueWorkbookRead(async active => readSheetInWorker(await readInput(active), request, undefined, active), signal);
  } else {
    const bytes = await readInput(signal);
    signal?.throwIfAborted();
    if (!text) throw new SheetReadError("UNSUPPORTED_FORMAT", "Table format is unsupported; use XLSX, XLSM, CSV or TSV.");
    if (request.sheet !== undefined) throw new SheetReadError("INVALID_ARGUMENT", "sheet is only valid for workbooks.");
    window = await readSheetInWorker(bytes, request, delimiterForExtension(extension), signal);
  }
  signal?.throwIfAborted();
  const endRow = window.rows.length > 0 ? request.startRow + window.rows.length - 1 : request.startRow - 1;
  const moreRows = endRow < window.totalRows;
  const moreColumns = window.endColumn < window.totalColumns;
  return {
    path: resolve(root, request.path), format: extension.slice(1),
    ...window,
    ...(window.sheetName === undefined ? {} : { sheet: window.sheetName }),
    startRow: request.startRow, endRow, returnedRows: window.rows.length, truncated: moreRows || moreColumns,
    ...(moreRows ? { nextStartRow: endRow + 1 } : {}),
    ...(moreColumns ? { nextStartColumn: window.endColumn + 1 } : {})
  };
}
