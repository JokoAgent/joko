interface PendingQuery<T> {
  readonly controller: AbortController;
  readonly result: Promise<T>;
  callers: number;
}

/** Callers share one ADB read. It can be cancelled once its final caller leaves. */
export class SharedAndroidQuery<T> {
  #pending: PendingQuery<T> | undefined;

  async settled(): Promise<void> {
    await this.#pending?.result.then(() => undefined, () => undefined);
  }

  run(signal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    let query = this.#pending;
    if (query === undefined || query.controller.signal.aborted) {
      const controller = new AbortController();
      const start = () => {
        controller.signal.throwIfAborted();
        return read(controller.signal);
      };
      const result = query === undefined ? start() : query.result.then(start, start);
      query = { controller, result, callers: 0 };
      this.#pending = query;
      const clear = () => { if (this.#pending?.result === result) this.#pending = undefined; };
      void result.then(clear, clear);
    }

    const pending = query;
    pending.callers++;
    if (signal === undefined) return pending.result;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (--pending.callers === 0 && this.#pending === pending) {
          pending.controller.abort();
        }
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { signal.removeEventListener("abort", onAbort); onAbort(); }
      void pending.result.then(value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      }, error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
    });
  }
}

function abortError(): Error {
  return new DOMException("The Android automation request was cancelled.", "AbortError");
}
