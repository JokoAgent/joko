import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import { portableClaudeTranscript } from "@joko/adapter-claude-code";
import { readCodexPortableRollout } from "@joko/adapter-codex";
import type { SourceSession } from "@joko/agent-import";
import type { NativeSessionBinding } from "@joko/core";
import { isWithin } from "@joko/core/policy";
import type { StoredTarget } from "@joko/store";

const MAXIMUM_NATIVE_HISTORY_BYTES = 96 * 1024 * 1024;
export const EXTERNAL_IMPORT_NATIVE_PREFIX = "history.external-native-prefix";

export interface ExternalNativeImportRequest {
  readonly sessionId: string;
  readonly originalNativeId: string;
  readonly backendGeneration: number;
  readonly target: StoredTarget;
  readonly bytes: Uint8Array;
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
  const samePath = (left: string, right: string) => isWithin(left, right) && isWithin(right, left);
  if (!samePath(profile, resolve(transcript.profileRoot)) || !samePath(path, resolve(transcript.path)) || !isWithin(path, profile)
    || !observed.isFile() || observed.nlink !== 1n || Number(observed.size) !== transcript.size
    || transcript.size < 1 || transcript.size > MAXIMUM_NATIVE_HISTORY_BYTES || !Number.isFinite(transcript.modifiedAt)
    || Math.trunc(Number(observed.mtimeNs) / 1e6) !== Math.trunc(transcript.modifiedAt)) {
    throw new Error("The discovered native transcript changed or is unavailable.");
  }
  const assertFile = (current: BigIntStats): void => {
    if (!current.isFile() || current.nlink !== 1n || current.dev !== observed.dev || current.ino !== observed.ino
      || current.size !== observed.size || current.mtimeNs !== observed.mtimeNs || current.ctimeNs !== observed.ctimeNs) {
      throw new Error("The discovered native transcript changed during import.");
    }
  };
  const assertCurrent = async () => {
    signal.throwIfAborted();
    assertFile(await lstat(path, { bigint: true }));
    if (!samePath(await realpath(path), path)) throw new Error("The native transcript location changed during import.");
    signal.throwIfAborted();
  };
  return { assertCurrent, async read(): Promise<Uint8Array> {
    await assertCurrent();
    if (source.source === "codex") {
      const { bytes } = await readCodexPortableRollout(profile, path, source.sourceSessionId, () => signal.throwIfAborted());
      await assertCurrent();
      return bytes;
    }
    const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(path, flags);
    try {
      assertFile(await handle.stat({ bigint: true }));
      const buffer = Buffer.alloc(transcript.size);
      let offset = 0;
      while (offset < buffer.byteLength) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
        if (bytesRead === 0) throw new Error("The discovered native transcript became shorter during import.");
        offset += bytesRead;
      }
      assertFile(await handle.stat({ bigint: true }));
      await assertCurrent();
      if (source.source === "claude") return portableClaudeTranscript(buffer, source.sourceSessionId).bytes;
      const firstNewline = buffer.indexOf(0x0a);
      if (source.source !== "pi" || firstNewline < 1 || firstNewline > 64 * 1024) throw new Error("The native transcript header is invalid.");
      const header = JSON.parse(buffer.toString("utf8", 0, firstNewline)) as { type?: string; id?: string } | null;
      if (header?.type !== "session" || header.id !== source.sourceSessionId) throw new Error("The native transcript identity changed.");
      return buffer;
    } finally { await handle.close(); }
  } };
}
