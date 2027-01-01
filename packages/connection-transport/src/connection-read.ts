/** Stop waiting on a retired transport. Use only for reads or requests whose
 * operation ID is already durable and can be reconciled on the same connection.
 * Local writes must finish before the next owner can read them. */
export async function waitForConnectionResponse<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try { return await Promise.race([request(), cancelled]); }
  finally { signal.removeEventListener("abort", stop); }
}
