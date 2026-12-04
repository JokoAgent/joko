import { LocalRuntimeError } from "./errors.js";

export function runtimeAbortReason(signal: AbortSignal): LocalRuntimeError {
  return signal.reason instanceof LocalRuntimeError
    ? signal.reason
    : new LocalRuntimeError("OPERATION_CANCELLED", "The operation was cancelled.");
}

/** Detach one caller's wait without treating its cancellation as shared completion. */
export function waitForRuntimeOperation<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation;
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(runtimeAbortReason(signal)); };
    signal.addEventListener("abort", abort, { once: true });
    void operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}
