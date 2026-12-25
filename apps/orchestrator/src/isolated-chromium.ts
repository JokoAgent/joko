import { chromium, type Browser, type BrowserServer } from "playwright-core";

/** Bound the entire launch, render and cancellation lifetime, including a stalled page or a late launch. */
export async function withIsolatedChromium<T>(
  input: { executablePath: string; timeoutMs: number; signal: AbortSignal | undefined; timeoutError: () => Error },
  render: (browser: Browser, remaining: () => number) => Promise<T>
): Promise<T> {
  input.signal?.throwIfAborted();
  let server: BrowserServer | undefined;
  let expired = false;
  const deadline = Date.now() + input.timeoutMs;
  const remaining = (): number => Math.max(1, deadline - Date.now());
  const work = (async (): Promise<T> => {
    server = await chromium.launchServer({
      executablePath: input.executablePath,
      host: "127.0.0.1",
      headless: true,
      chromiumSandbox: true,
      timeout: remaining(),
      args: ["--disable-extensions", "--no-first-run", "--disable-background-networking",
        "--disable-component-update", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--host-resolver-rules=MAP * ~NOTFOUND"]
    });
    if (expired) throw input.timeoutError();
    const browser = await chromium.connect(server.wsEndpoint(), { timeout: remaining() });
    return render(browser, remaining);
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { expired = true; reject(input.timeoutError()); }, input.timeoutMs);
    if (input.signal) {
      abort = () => { expired = true; reject(input.signal?.reason ?? new Error("Rendering cancelled.")); };
      input.signal.addEventListener("abort", abort, { once: true });
    }
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    expired = true;
    if (timer) clearTimeout(timer);
    if (abort && input.signal) input.signal.removeEventListener("abort", abort);
    if (server) {
      const closing = server.close().catch(() => undefined);
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      const closure = new Promise<void>(resolve => { closeTimer = setTimeout(resolve, 2_000); });
      try { await Promise.race([closing, closure]); }
      finally { clearTimeout(closeTimer); }
      if (server.process().exitCode === null) await server.kill().catch(() => undefined);
    } else {
      void work.finally(() => {
        if (server) void server.kill().catch(() => undefined);
      }).catch(() => undefined);
    }
  }
}
