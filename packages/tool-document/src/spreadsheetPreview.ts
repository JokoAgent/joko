import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

export const SPREADSHEET_PREVIEW_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const SPREADSHEET_PREVIEW_MAX_ROWS = 2000;
export const SPREADSHEET_PREVIEW_HARD_MAX_ROWS = 5000;
export const SPREADSHEET_PREVIEW_MAX_COLUMNS = 100;
export const SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS = 256;

const MAX_SHEET_INDEX = 10_000;
const XLSX_READ_TIMEOUT_MS = 15_000;
const WORKER_IDLE_TIMEOUT_MS = 15_000;
const MAX_QUEUED_TASKS = 4;

export interface SpreadsheetSheetPreview {
  readonly sheetNames: readonly string[];
  readonly sheetIndex: number;
  readonly sheetName: string;
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly totalColumns: number;
  readonly truncatedRows: boolean;
  readonly truncatedColumns: boolean;
}

export type SpreadsheetPreviewErrorCode =
  | "BUSY"
  | "TIMEOUT"
  | "ABORTED"
  | "FILE_TOO_LARGE"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_XLSX";

export class SpreadsheetPreviewError extends Error {
  readonly code: SpreadsheetPreviewErrorCode;

  constructor(code: SpreadsheetPreviewErrorCode, message: string) {
    super(message);
    this.name = "SpreadsheetPreviewError";
    this.code = code;
  }
}

export interface ReadSpreadsheetPreviewOptions {
  readonly sheetIndex?: number | undefined;
  readonly maxRows?: number | undefined;
  readonly maxColumns?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SpreadsheetPreviewWorkerTask {
  readonly id: number;
  readonly buffer: Uint8Array;
  readonly sheetIndex: number;
  readonly maxRows: number;
  readonly maxColumns: number;
}

export type SpreadsheetPreviewWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly data: SpreadsheetSheetPreview;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: "FILE_TOO_LARGE" | "PAYLOAD_TOO_LARGE" | "INVALID_XLSX";
      readonly message: string;
    };

interface QueuedTask {
  buffer: Uint8Array | null;
  readonly sheetIndex: number;
  readonly maxRows: number;
  readonly maxColumns: number;
  readonly signal: AbortSignal | undefined;
  onQueueAbort: (() => void) | undefined;
  readonly resolve: (value: SpreadsheetSheetPreview) => void;
  readonly reject: (reason: Error) => void;
}

let activeWorker: Worker | null = null;
let workerIdleTimer: NodeJS.Timeout | undefined;
let nextTaskId = 0;
let inFlight = false;
let disposeInFlight: (() => void) | null = null;
const pendingQueue: QueuedTask[] = [];
const pendingTerminations = new Set<Promise<void>>();

function clampBoundedInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (Number.isNaN(n)) return fallback;
  if (n === Number.POSITIVE_INFINITY) return max;
  if (n === Number.NEGATIVE_INFINITY) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function clearWorkerIdleTimer(): void {
  if (workerIdleTimer !== undefined) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = undefined;
  }
}

function terminateActiveWorker(): Promise<void> {
  clearWorkerIdleTimer();
  const worker = activeWorker;
  activeWorker = null;
  if (!worker) {
    return Promise.resolve();
  }
  const termination = worker.terminate().then(
    () => undefined,
    () => undefined,
  );
  pendingTerminations.add(termination);
  void termination.finally(() => {
    pendingTerminations.delete(termination);
  });
  return termination;
}

function getActiveWorker(): Worker {
  if (!activeWorker) {
    const ownFile = fileURLToPath(import.meta.url);
    const sourceMode = ownFile.endsWith(".ts");
    const workerFile = fileURLToPath(
      new URL(sourceMode ? "./spreadsheetPreview-worker.ts" : "./spreadsheetPreview-worker.js", import.meta.url),
    );
    const execArgv = sourceMode ? ["--import", import.meta.resolve("tsx")] : [];
    const created = new Worker(workerFile, {
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
      execArgv,
    });
    created.on("error", () => {
      if (activeWorker === created && !inFlight) {
        void terminateActiveWorker();
      }
    });
    created.on("exit", () => {
      if (activeWorker === created && !inFlight) {
        clearWorkerIdleTimer();
        activeWorker = null;
      }
    });
    created.unref();
    activeWorker = created;
  }
  return activeWorker;
}

function pumpQueue(): void {
  while (!inFlight && pendingQueue.length > 0) {
    const task = pendingQueue.shift()!;
    if (task.onQueueAbort) {
      task.signal?.removeEventListener("abort", task.onQueueAbort);
      task.onQueueAbort = undefined;
    }
    if (task.signal?.aborted) {
      task.buffer = null;
      task.reject(new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview was aborted."));
      continue;
    }
    const owned = task.buffer;
    task.buffer = null;
    if (!owned) {
      task.reject(new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview was aborted."));
      continue;
    }

    inFlight = true;
    clearWorkerIdleTimer();
    const taskId = ++nextTaskId;
    let worker: Worker;
    try {
      worker = getActiveWorker();
    } catch {
      inFlight = false;
      task.reject(new SpreadsheetPreviewError("INVALID_XLSX", "Spreadsheet preview worker failed to start."));
      continue;
    }
    worker.ref();

    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      task.signal?.removeEventListener("abort", onAbort);
      disposeInFlight = null;
    };

    const finish = (result: SpreadsheetSheetPreview | undefined, error: SpreadsheetPreviewError | undefined, terminate: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (terminate) {
        void terminateActiveWorker();
      } else if (activeWorker === worker) {
        worker.unref();
        if (pendingQueue.length === 0) {
          clearWorkerIdleTimer();
          workerIdleTimer = setTimeout(() => {
            void terminateActiveWorker();
          }, WORKER_IDLE_TIMEOUT_MS);
          workerIdleTimer.unref();
        }
      }
      inFlight = false;
      if (error) {
        task.reject(error);
      } else {
        task.resolve(result!);
      }
      pumpQueue();
    };

    const onAbort = (): void => {
      finish(undefined, new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview was aborted."), true);
    };

    const timer = setTimeout(() => {
      finish(undefined, new SpreadsheetPreviewError("TIMEOUT", "Spreadsheet preview timed out."), true);
    }, XLSX_READ_TIMEOUT_MS);

    const onMessage = (message: SpreadsheetPreviewWorkerResponse): void => {
      if (!message || message.id !== taskId) return;
      if (message.ok === true) {
        finish(message.data, undefined, false);
        return;
      }
      const code =
        message.code === "FILE_TOO_LARGE" ||
        message.code === "PAYLOAD_TOO_LARGE" ||
        message.code === "INVALID_XLSX"
          ? message.code
          : "INVALID_XLSX";
      finish(undefined, new SpreadsheetPreviewError(code, message.message || "Failed to parse spreadsheet."), true);
    };

    const onError = (): void => {
      finish(undefined, new SpreadsheetPreviewError("INVALID_XLSX", "Spreadsheet preview worker failed."), true);
    };

    const onExit = (): void => {
      finish(
        undefined,
        new SpreadsheetPreviewError("INVALID_XLSX", "Spreadsheet preview worker exited unexpectedly."),
        true,
      );
    };

    disposeInFlight = (): void => {
      finish(undefined, new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview worker was disposed."), true);
    };

    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
    task.signal?.addEventListener("abort", onAbort, { once: true });
    if (task.signal?.aborted) {
      onAbort();
      return;
    }

    try {
      const payload: SpreadsheetPreviewWorkerTask = {
        id: taskId,
        buffer: owned,
        sheetIndex: task.sheetIndex,
        maxRows: task.maxRows,
        maxColumns: task.maxColumns,
      };
      worker.postMessage(payload, [owned.buffer as ArrayBuffer]);
    } catch {
      finish(undefined, new SpreadsheetPreviewError("INVALID_XLSX", "Failed to dispatch spreadsheet preview."), true);
      return;
    }
    return;
  }
}

export async function readSpreadsheetPreviewFromBuffer(
  buffer: Uint8Array,
  options?: ReadSpreadsheetPreviewOptions,
): Promise<SpreadsheetSheetPreview> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview was aborted.");
  }
  if (!(buffer instanceof Uint8Array)) {
    throw new SpreadsheetPreviewError("INVALID_XLSX", "Spreadsheet preview input must be a Uint8Array.");
  }
  if (buffer.byteLength > SPREADSHEET_PREVIEW_MAX_FILE_BYTES) {
    throw new SpreadsheetPreviewError("FILE_TOO_LARGE", "Spreadsheet exceeds 30 MB preview limit.");
  }

  const activeTasks = (inFlight ? 1 : 0) + pendingQueue.length;
  if (activeTasks >= MAX_QUEUED_TASKS) {
    throw new SpreadsheetPreviewError("BUSY", "Too many concurrent spreadsheet previews.");
  }

  const sheetIndex = clampBoundedInt(options?.sheetIndex, 0, 0, MAX_SHEET_INDEX);
  const maxRows = clampBoundedInt(
    options?.maxRows,
    SPREADSHEET_PREVIEW_MAX_ROWS,
    1,
    SPREADSHEET_PREVIEW_HARD_MAX_ROWS,
  );
  const maxColumns = clampBoundedInt(
    options?.maxColumns,
    SPREADSHEET_PREVIEW_MAX_COLUMNS,
    1,
    SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS,
  );
  const owned = new Uint8Array(buffer);

  return await new Promise<SpreadsheetSheetPreview>((resolve, reject) => {
    const task: QueuedTask = {
      buffer: owned,
      sheetIndex,
      maxRows,
      maxColumns,
      signal,
      onQueueAbort: undefined,
      resolve,
      reject,
    };

    if (signal) {
      const onQueueAbort = (): void => {
        const index = pendingQueue.indexOf(task);
        if (index >= 0) {
          pendingQueue.splice(index, 1);
          task.buffer = null;
          task.onQueueAbort = undefined;
          reject(new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview was aborted."));
        }
      };
      task.onQueueAbort = onQueueAbort;
      signal.addEventListener("abort", onQueueAbort, { once: true });
      if (signal.aborted) {
        signal.removeEventListener("abort", onQueueAbort);
        task.buffer = null;
        reject(new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview was aborted."));
        return;
      }
    }

    pendingQueue.push(task);
    pumpQueue();
  });
}

export async function disposeSpreadsheetPreviewWorker(): Promise<void> {
  while (pendingQueue.length > 0) {
    const task = pendingQueue.shift()!;
    if (task.onQueueAbort) {
      task.signal?.removeEventListener("abort", task.onQueueAbort);
      task.onQueueAbort = undefined;
    }
    task.buffer = null;
    task.reject(new SpreadsheetPreviewError("ABORTED", "Spreadsheet preview worker was disposed."));
  }
  if (disposeInFlight) {
    disposeInFlight();
  } else {
    void terminateActiveWorker();
  }
  if (pendingTerminations.size > 0) {
    await Promise.all([...pendingTerminations]);
  }
}
