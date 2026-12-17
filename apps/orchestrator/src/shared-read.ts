/**
 * Shares one in-flight async operation across multiple concurrent callers.
 * Individual callers can abort their own wait immediately without cancelling
 * the shared work until the final waiter aborts.
 */
export class SharedRead {
  readonly #controller = new AbortController();
  #waiters = 0;

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    this.#waiters += 1;
    let done = false;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const cleanup = () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        this.#waiters -= 1;
      };
      const onAbort = () => {
        cleanup();
        if (this.#waiters === 0 && !this.#controller.signal.aborted) {
          this.#controller.abort(signal?.reason);
        }
        rejectPromise(signal?.reason ?? new Error("Aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolvePromise(value);
        },
        (error) => {
          cleanup();
          rejectPromise(error);
        }
      );
    });
  }
}
