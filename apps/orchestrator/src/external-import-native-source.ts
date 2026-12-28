import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { portableClaudeTranscript } from "@joko/adapter-claude-code";
import { readCodexPortableRollout } from "@joko/adapter-codex";
import type { SourceSession } from "@joko/agent-import";
import type { LocalNativeImportSidecar, NativeSessionBinding, TargetDescriptor } from "@joko/core";
import { isWithin } from "@joko/core/policy";

const MAXIMUM_NATIVE_HISTORY_BYTES = 96 * 1024 * 1024;
const MAXIMUM_CLAUDE_SIDECAR_ENTRIES = 512;
const CLAUDE_SIDECAR_DEPTH = 3;

export interface ExternalNativeImportRequest {
  readonly sessionId: string;
  readonly originalNativeId: string;
  readonly backendGeneration: number;
  readonly generation: number;
  readonly target: TargetDescriptor;
  /** A newly prepared workspace must remain unpublished through staging. */
  readonly targetRevision: bigint | undefined;
  readonly bytes: Uint8Array;
  readonly localSidecars?: readonly LocalNativeImportSidecar[];
  readonly modelSelection?: { readonly providerId: string; readonly modelId: string };
  readonly signal: AbortSignal;
}

export interface StagedExternalNativeImport {
  readonly binding: NativeSessionBinding;
  readonly entryIds: readonly string[];
  readonly assertCurrent: () => void;
  readonly release: (adopted: boolean) => Promise<void>;
}

export async function captureExternalNativeSource(source: SourceSession, signal: AbortSignal) {
  const transcript = source.nativeTranscript;
  if (!transcript) return undefined;
  signal.throwIfAborted();
  const [profile, path, observed] = await Promise.all([
    realpath(transcript.profileRoot), realpath(transcript.path), lstat(transcript.path, { bigint: true })
  ]);
  if (!samePath(profile, resolve(transcript.profileRoot)) || !samePath(path, resolve(transcript.path)) || !isWithin(path, profile)
    || !observed.isFile() || observed.nlink !== 1n || Number(observed.size) !== transcript.size
    || transcript.size < 1 || transcript.size > MAXIMUM_NATIVE_HISTORY_BYTES || !Number.isFinite(transcript.modifiedAt)
    || Math.trunc(observedMtimeMs(observed.mtimeNs)) !== Math.trunc(transcript.modifiedAt)) {
    throw new Error("The discovered native transcript changed or is unavailable.");
  }
  const file = captureFile(path, observed, signal);
  const sidecars = source.source === "claude"
    ? await captureClaudeSidecars(path, source.sourceSessionId, transcript.size, signal) : undefined;
  const assertCurrent = async () => {
    await file.assertCurrent();
    await sidecars?.assertCurrent();
  };
  return { assertCurrent, async read(): Promise<{ bytes: Uint8Array; localSidecars?: readonly LocalNativeImportSidecar[] }> {
    await assertCurrent();
    if (source.source === "codex") {
      const { bytes } = await readCodexPortableRollout(profile, path, source.sourceSessionId, () => signal.throwIfAborted());
      await assertCurrent();
      return { bytes };
    }
    const bytes = await file.read();
    if (source.source === "claude") {
      const localSidecars = await sidecars?.read();
      await assertCurrent();
      return { bytes: portableClaudeTranscript(bytes, source.sourceSessionId).bytes, ...(localSidecars?.length ? { localSidecars } : {}) };
    }
    const firstNewline = bytes.indexOf(0x0a);
    if (source.source !== "pi" || firstNewline < 1 || firstNewline > 64 * 1024) throw new Error("The native transcript header is invalid.");
    const header = JSON.parse(bytes.toString("utf8", 0, firstNewline)) as { type?: string; id?: string } | null;
    if (header?.type !== "session" || header.id !== source.sourceSessionId) throw new Error("The native transcript identity changed.");
    return { bytes };
  } };
}

function samePath(left: string, right: string): boolean { return isWithin(left, right) && isWithin(right, left); }

/** Convert BigInt nanoseconds to the same millisecond scale as fs.Stats.mtimeMs without truncating high-order bits. */
function observedMtimeMs(mtimeNs: bigint): number {
  const seconds = mtimeNs / 1_000_000_000n;
  const nanoseconds = mtimeNs % 1_000_000_000n;
  return Number(seconds) * 1e3 + Number(nanoseconds) / 1e6;
}

function sameFileState(observed: BigIntStats, current: BigIntStats): boolean {
  return current.dev === observed.dev && current.ino === observed.ino && current.size === observed.size
    && current.mtimeNs === observed.mtimeNs && current.ctimeNs === observed.ctimeNs;
}

function changedSource(): Error { return new Error("The discovered native history changed during import."); }

function captureFile(path: string, observed: BigIntStats, signal: AbortSignal) {
  const assertFile = (current: BigIntStats) => {
    if (!current.isFile() || current.nlink !== 1n || !sameFileState(observed, current)) throw changedSource();
  };
  const assertCurrent = async () => {
    signal.throwIfAborted();
    assertFile(await lstat(path, { bigint: true }));
    if (!samePath(await realpath(path), path)) throw changedSource();
  };
  return { assertCurrent, async read(): Promise<Buffer> {
    await assertCurrent();
    const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(path, flags);
    try {
      assertFile(await handle.stat({ bigint: true }));
      const buffer = Buffer.alloc(Number(observed.size));
      let offset = 0;
      while (offset < buffer.byteLength) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
        if (bytesRead === 0) throw new Error("The discovered native transcript became shorter during import.");
        offset += bytesRead;
      }
      assertFile(await handle.stat({ bigint: true }));
      await assertCurrent();
      signal.throwIfAborted();
      return buffer;
    } finally { await handle.close(); }
  } };
}

async function captureClaudeSidecars(transcript: string, sessionId: string, transcriptBytes: number, signal: AbortSignal) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(sessionId)) throw changedSource();
  const root = join(dirname(transcript), sessionId);
  const inspectRoot = () => lstat(root, { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  const rootInfo = await inspectRoot();
  if (!rootInfo) return {
    async assertCurrent() { signal.throwIfAborted(); if (await inspectRoot()) throw changedSource(); },
    async read(): Promise<LocalNativeImportSidecar[]> { return []; }
  };
  const directories = new Map<string, BigIntStats>();
  const files: { path: readonly string[]; capture: ReturnType<typeof captureFile> }[] = [];
  let count = 0;
  let total = transcriptBytes;
  const visit = async (directory: string, parts: readonly string[], observed: BigIntStats) => {
    if (!observed.isDirectory() || !samePath(await realpath(directory), directory)) throw changedSource();
    directories.set(directory, observed);
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      if (++count > MAXIMUM_CLAUDE_SIDECAR_ENTRIES) throw changedSource();
      if (!entry.isFile() && (!entry.isDirectory() || parts.length >= CLAUDE_SIDECAR_DEPTH)) continue;
      const absolute = join(directory, entry.name);
      const relative = [...parts, entry.name];
      const current = await lstat(absolute, { bigint: true });
      if (entry.isDirectory()) await visit(absolute, relative, current);
      else {
        total += Number(current.size);
        if (!current.isFile() || current.nlink !== 1n || total > MAXIMUM_NATIVE_HISTORY_BYTES) throw changedSource();
        files.push({ path: relative, capture: captureFile(absolute, current, signal) });
      }
    }
  };
  await visit(root, [], rootInfo);
  const assertCurrent = async () => {
    for (const [directory, observed] of directories) {
      signal.throwIfAborted();
      const current = await lstat(directory, { bigint: true });
      if (!current.isDirectory() || !sameFileState(observed, current) || !samePath(await realpath(directory), directory)) throw changedSource();
    }
    for (const { capture } of files) await capture.assertCurrent();
    signal.throwIfAborted();
  };
  return { assertCurrent, async read(): Promise<LocalNativeImportSidecar[]> {
    const bytes: LocalNativeImportSidecar[] = [];
    for (const file of files) bytes.push({ path: file.path, bytes: await file.capture.read() });
    return bytes;
  } };
}
