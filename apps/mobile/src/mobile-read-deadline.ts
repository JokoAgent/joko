import { Code, ConnectError } from "@connectrpc/connect";

/** Settle a read even if the native transport ignores cancellation. Never replay a write. */
export function readMobileWithDeadline<T>(
  owner: AbortSignal,
  timeoutMs: number,
  read: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    owner.throwIfAborted();
    const deadline = new AbortController();
    const signal = AbortSignal.any([owner, deadline.signal]);
    const timer = setTimeout(() => {
      fail(new ConnectError("The mobile read timed out.", Code.DeadlineExceeded));
      deadline.abort();
    }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", cancel); };
    const fail = (error: unknown) => { cleanup(); reject(error); };
    const cancel = () => fail(signal.reason ?? new Error("The mobile read was cancelled."));
    signal.addEventListener("abort", cancel, { once: true });
    void Promise.resolve().then(() => { signal.throwIfAborted(); return read(signal); })
      .then(value => { cleanup(); resolve(value); }, fail);
  });
}
