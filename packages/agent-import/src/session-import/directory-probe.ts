import { fork, type ChildProcess } from "node:child_process";

import type { ScanContext, SourceListResult } from "./types.js";

export type DirectoryRequest =
  | { kind: "scan"; value: string }
  | { kind: "resolve"; value: string; captureIdentity?: boolean }
  | { kind: "decode"; value: string; platform: NodeJS.Platform };
export interface DirectoryResult {
  readonly exists: boolean | null;
  readonly path?: string;
  /** Private to a live import. Never persisted, displayed or used as a path. */
  readonly identity?: string;
  readonly worktreeRoot?: string;
}

function launch(): ChildProcess {
  const source = import.meta.url.endsWith(".ts");
  const file = new URL(source ? "./directory-worker.ts" : "./directory-worker.js", import.meta.url);
  const options = {
    windowsHide: true,
    execArgv: source ? ["--import", import.meta.resolve("tsx")] : [],
    env: {
      SystemRoot: process.env["SystemRoot"], WINDIR: process.env["WINDIR"],
      PATH: process.env["PATH"], TEMP: process.env["TEMP"], TMP: process.env["TMP"],
      ...(process.versions["electron"] ? { ELECTRON_RUN_AS_NODE: "1" } : {})
    }
  };
  return fork(file, [], { ...options, stdio: ["ignore", "ignore", "ignore", "ipc"] });
}

/** One sequential lane per scan consumer. Never reuse a stalled child's replies. */
export class DirectoryProbe {
  #child?: ChildProcess;
  readonly #signal: AbortSignal | undefined;
  constructor(signal?: AbortSignal) { this.#signal = signal; }

  async inspect(request: DirectoryRequest, force = false): Promise<DirectoryResult> {
    const signal = this.#signal;
    signal?.throwIfAborted();
    if (!request.value || request.value.includes("\0")) return { exists: null };
    let child: ChildProcess;
    try {
      child = this.#child ??= launch();
    } catch { return { exists: null }; }
    const result = await new Promise<DirectoryResult>(resolve => {
      let partial: DirectoryResult | undefined;
      let done = false;
      const finish = (value: DirectoryResult, failed = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        child.off("message", receive);
        child.off("exit", stop);
        child.off("error", stop);
        if (failed) this.close();
        resolve(value);
      };
      const stop = () => finish(partial ?? { exists: null }, true);
      const receive = (message: DirectoryResult & { partial?: boolean }) => {
        if (message.partial) partial = { exists: message.exists };
        else finish(message);
      };
      let timer = setTimeout(() => {
        if (force && partial?.exists == null) timer = setTimeout(stop, 3_000);
        else stop();
      }, 2_000);
      child.on("message", receive);
      child.once("exit", stop);
      child.once("error", stop);
      signal?.addEventListener("abort", stop, { once: true });
      try { child.send(request, error => { if (error) stop(); }); }
      catch { stop(); }
    });
    signal?.throwIfAborted();
    return result;
  }

  close(): void {
    const child = this.#child;
    this.#child = undefined;
    if (!child) return;
    child.on("error", () => {});
    if (child.connected) child.disconnect();
    child.kill("SIGKILL");
    child.unref();
  }
}

export async function resolveImportDirectory(value: string, signal?: AbortSignal): Promise<DirectoryResult> {
  const probe = new DirectoryProbe(signal);
  try {
    return await probe.inspect({ kind: "resolve", value }, true);
  } finally { probe.close(); }
}

export function withProjectDecoder(scan: (
  context: ScanContext,
  decode: (project: string) => Promise<string | null>
) => Promise<SourceListResult>) {
  return async (context: ScanContext): Promise<SourceListResult> => {
    const probe = new DirectoryProbe(context.signal);
    const paths = new Map<string, string | null>();
    const platform = context.platform ?? process.platform;
    try {
      return await scan(context, async value => {
        context.signal?.throwIfAborted();
        if (!paths.has(value)) paths.set(value, (await probe.inspect({ kind: "decode", value, platform })).path ?? null);
        return paths.get(value) ?? null;
      });
    } finally { probe.close(); }
  };
}
