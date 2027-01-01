/** Read-only connection probes may ignore cancellation in native transports.
 * Release the serialized connection attempt without detaching any storage write. */
export async function readWhileConnecting<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try { return await Promise.race([read(), cancelled]); }
  finally { signal.removeEventListener("abort", stop); }
}
