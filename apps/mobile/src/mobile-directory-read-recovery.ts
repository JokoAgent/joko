import { Code, ConnectError } from "@connectrpc/connect";
import { readMobileWithDeadline } from "./mobile-read-deadline";

export const MOBILE_DIRECTORY_STARTUP_TIMEOUT_MS = 10_000;

export function isRecoverableMobileDirectoryRead(error: unknown): boolean {
  if (error instanceof ConnectError) return error.code === Code.Unavailable || error.code === Code.DeadlineExceeded;
  return error instanceof TypeError || error instanceof Error
    && /network|offline|fetch|unreachable|timed?\s*out|timeout/iu.test(error.message);
}

/** A cold or stalled source must release its directory slot without replaying a mutation. */
export function readMobileDirectory<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  return readMobileWithDeadline(signal, MOBILE_DIRECTORY_STARTUP_TIMEOUT_MS, read);
}

/** Only failed reads retry, within the same foreground page and exact source identity. */
export function createMobileDirectoryReadRecovery(retry: () => void, current: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let disposed = false;
  const cancel = (): void => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  return {
    failed(error: unknown): void {
      if (disposed || !current() || timer !== undefined || !isRecoverableMobileDirectoryRead(error)) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!disposed && current()) retry();
      }, Math.min(900 * 2 ** Math.min(attempt++, 6), 30_000));
    },
    succeeded(): void { cancel(); attempt = 0; },
    dispose(): void { disposed = true; cancel(); }
  };
}
