import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readDesktopRemoteDesktopInputPermission as readDesktopInputPermission,
  resolveDesktopRemoteDesktopInputBinary as resolveDesktopInputBinary } from "./remote-desktop-input.js";
import type {
  FoundQr,
  NativeActRequest,
  NativeActResult,
  NativeAxSnapshot,
  NativeWindowList,
  NativeWindowRef,
  PointerRequest,
  WindowCapture,
  WindowCaptureError,
} from "@joko/contracts";
import { captureWindowArea, captureWindowQr, type DetectedQr } from './input-handoff-window-capture.js';

const exec = promisify(execFile);

import type { HandoffDriver } from "@joko/contracts";

/**
 * Runs the authenticated native helper once per request. Requests travel on
 * stdin so owner values never appear in argv, environment or logs; replies
 * never contain them.
 */
async function runHelper(request: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const binary = await resolveDesktopInputBinary();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // All three descriptors must be pipes: the helper authenticates its caller on each of them.
    const child = spawn(binary, ['--handoff'], { stdio: 'pipe' });
    child.stderr.resume();
    let output = '';
    let settled = false;
    let stopReason: string | undefined;
    const stop = (reason: string) => {
      stopReason ??= reason;
      child.kill('SIGKILL');
    };
    const abort = () => stop('INPUT_HANDOFF_RETIRED');
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('INPUT_HANDOFF_HELPER_TIMEOUT'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 8_000_000) child.kill('SIGKILL');
    });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', async (code) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      child.stdin.destroy();
      const pageAccess = /^page_access (\d{1,16})\r?\n/u.exec(output);
      if (pageAccess && (stopReason || code !== 0)) {
        // Only the helper that changed the attribute emits this process identity.
        await runHelper({ op: 'restorePageAccess', pid: request.pid, launchTime: Number(pageAccess[1]) }, 3000).catch(() => undefined);
      }
      if (settled) return;
      settled = true;
      if (stopReason) return reject(new Error(stopReason));
      const line = output.slice(pageAccess?.[0].length ?? 0).trim();
      if (line === 'permission') return resolve({ error: 'permission' });
      if (line === 'locked') return resolve({ error: 'locked' });
      if (code !== 0) return resolve({ error: 'unavailable' });
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve({ error: 'invalid' });
      }
    });
    // Stdin stays open until the helper exits: it checks who launched it on each descriptor,
    // and a closed one fails that check. The request ends at its newline.
    child.stdin.on('error', () => undefined);
    if (signal?.aborted) abort();
    else child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

/**
 * QR codes in one photographed window; null when the helper could not look (not "no code").
 * The picture travels on a pipe only; the reply carries no pixels.
 */
async function detectQr(jpeg: Buffer, signal?: AbortSignal): Promise<DetectedQr[] | null> {
  signal?.throwIfAborted();
  const binary = await resolveDesktopInputBinary();
  const reply = await new Promise<string>((resolve, reject) => {
    const child = spawn(binary, ['--handoff-qr'], { stdio: 'pipe' });
    const abort = () => child.kill('SIGKILL'); signal?.addEventListener('abort', abort, { once: true });
    child.stderr.resume();
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 64_000) child.kill('SIGKILL');
    });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', () => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      child.stdin.destroy();
      resolve(output.trim());
    });
    // Its length first, then the picture; stdin stays open (see runHelper).
    child.stdin.on('error', () => undefined);
    child.stdin.write(`${jpeg.length}\n`);
    child.stdin.write(jpeg);
  });
  let parsed: { codes?: unknown };
  try {
    parsed = JSON.parse(reply) as { codes?: unknown };
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.codes)) return null;
  const codes: DetectedQr[] = [];
  for (const code of parsed.codes) {
    const entry = code as Partial<DetectedQr>;
    // Vision may place a code touching the edge slightly outside the picture.
    if (typeof entry?.text !== 'string' || !Array.isArray(entry.box) || entry.box.length !== 4 ||
      !entry.box.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= -0.05 && n <= 1.05)) continue;
    codes.push({ text: entry.text, box: entry.box.map((n) => Math.min(1, Math.max(0, n))) });
  }
  return codes;
}

/**
 * Whether typing into this app would land in a password field: the element at
 * a screen point, or the focused element. Used to point the agent at 代输入
 * instead of typing a secret. Only a confirmed plain control admits text.
 */
export async function isSecureInputTarget(target: { pid: number; point?: { x: number; y: number } }, signal?: AbortSignal): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const point = target.point && [target.point.x, target.point.y];
  if (!Number.isSafeInteger(target.pid) || target.pid < 1 || target.pid > 0x7fff_ffff || point && !point.every(Number.isFinite))
    throw new Error('INPUT_HANDOFF_SECURE_PROBE_INVALID_TARGET');
  const result = await runHelper({ op: 'secure', pid: target.pid, ...(point ? { point } : {}) }, 3000, signal);
  if (!result || typeof result !== 'object' || 'error' in result || !('secure' in result) || typeof result.secure !== 'boolean')
    throw new Error('INPUT_HANDOFF_SECURE_PROBE_UNAVAILABLE');
  return result.secure;
}

function captureError(error: unknown): WindowCaptureError {
  return error === 'target_gone' || error === 'permission' || error === 'locked' ? error : 'unavailable';
}

/** The window-server id of the window at this frame, left where it is (watching a code already shown). */
async function windowIdAt(target: { pid: number; window: NativeWindowRef }, frame: number[], signal?: AbortSignal): Promise<number | { error: WindowCaptureError }> {
  const found = (await runHelper({ op: 'windowid', pid: target.pid, window: target.window, frame }, 3000, signal)) as { windowId?: unknown; error?: string };
  const id = found.windowId;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff ? id : { error: captureError(found.error) };
}

async function raiseWindow(target: { pid: number; window: NativeWindowRef }, signal?: AbortSignal): Promise<
  { frame: number[]; windowId?: number; activated: boolean } | { error: WindowCaptureError }
> {
  const raised = (await runHelper({ op: 'raise', pid: target.pid, window: target.window }, 6000, signal)) as {
    frame?: unknown;
    windowId?: unknown;
    activated?: unknown;
    error?: string;
  };
  const frame = raised.frame;
  if (!Array.isArray(frame) || frame.length !== 4 || !frame.every((n) => typeof n === 'number' && Number.isFinite(n)))
    return { error: captureError(raised.error) };
  const windowId = raised.windowId;
  return {
    frame: frame as number[], activated: raised.activated === true,
    ...(typeof windowId === 'number' && Number.isSafeInteger(windowId) && windowId > 0 && windowId <= 0xffff_ffff ? { windowId } : {}),
  };
}

export function createMacHandoffDriver(signal?: AbortSignal): HandoffDriver {
  return {
    async permission() {
      const status = await readDesktopInputPermission();
      return status === 'granted' ? 'granted' : status === 'missing' ? 'missing' : 'unknown';
    },
    async requestPermission() {
      const binary = await resolveDesktopInputBinary();
      await exec(binary, ['--request-permission'], { timeout: 5000, maxBuffer: 1024, signal }).catch(() => undefined);
    },
    async windows(target) {
      const result = (await runHelper({ op: 'windows', ...target }, 8000, signal)) as NativeWindowList & { error?: string };
      if (result.error || !Array.isArray(result.apps)) throw new Error(result.error ?? 'unavailable');
      return result;
    },
    async snapshot(pid, window, exposePage) {
      const result = (await runHelper({ op: 'snapshot', pid, window, exposePage }, 10_000, signal)) as
        | NativeAxSnapshot
        | { error: string };
      return result;
    },
    async act(request) {
      return (await runHelper({ op: 'act', ...request }, 15_000, signal)) as NativeActResult;
    },
    async capture(target) {
      const raised = await raiseWindow(target, signal);
      if ('error' in raised) return raised;
      // Only the window's own pixels: without its id there is no picture.
      return raised.windowId ? captureWindowArea(raised.frame, raised.windowId, signal) : { error: 'unavailable' };
    },
    async qr(target, frame) {
      if (frame) {
        const id = await windowIdAt(target, frame, signal);
        return typeof id === 'number' ? captureWindowQr(frame, id, jpeg => detectQr(jpeg, signal), signal) : id;
      }
      const raised = await raiseWindow(target, signal);
      if ('error' in raised) return raised;
      return raised.windowId ? captureWindowQr(raised.frame, raised.windowId, jpeg => detectQr(jpeg, signal), signal) : { error: 'unavailable' };
    },
    async raise(target) {
      const raised = await raiseWindow(target, signal);
      if ('error' in raised) return raised;
      return raised.windowId ? { frame: raised.frame, windowId: raised.windowId, activated: raised.activated } : { error: 'unavailable' };
    },
    async focusedField(pid) {
      const result = (await runHelper({ op: 'focused', pid }, 3000, signal)) as { editable?: unknown; secure?: unknown };
      return { editable: result.editable === true, secure: result.secure === true };
    },
    async pointer(request) {
      return (await runHelper({ op: 'pointer', ...request }, 10_000, signal)) as NativeActResult;
    },
    async commandLine(pid) {
      try {
        const { stdout } = await exec('/bin/ps', ['-o', 'args=', '-p', String(pid)], {
          timeout: 3000,
          maxBuffer: 64 * 1024,
          signal,
        });
        return stdout.trim();
      } catch {
        return '';
      }
    },
  };
}
