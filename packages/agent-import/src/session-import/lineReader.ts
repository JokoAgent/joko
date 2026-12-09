import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';

import { readZstdFrames } from './zstdFrames.js';

export const MAX_LINE_BYTES = 16 * 1024 * 1024;

export function isZstdPath(file: string): boolean {
  return file.endsWith('.zst') || file.endsWith('.zstd');
}

export interface LineReadOptions {
  signal?: AbortSignal;
  concatenatedZstd?: boolean;
  onBytes?: (bytes: number) => void;
  maxBytes?: number;
  maxLineBytes?: number;
}

function openBinaryStream(file: string, opts: LineReadOptions): { stream: Readable; close: () => void } {
  if (isZstdPath(file) && opts.concatenatedZstd) {
    const closing = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, closing.signal]) : closing.signal;
    const stream = Readable.from(readZstdFrames(file, opts.onBytes, signal));
    return {
      stream,
      close: () => {
        closing.abort();
        stream.destroy();
      },
    };
  }
  const raw = createReadStream(file, isZstdPath(file) || opts.maxBytes === undefined ? {} : { end: Math.max(0, opts.maxBytes - 1) });
  if (opts.onBytes) {
    raw.on('data', (chunk: Buffer | string) => opts.onBytes?.(typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length));
  }
  if (!isZstdPath(file)) {
    return { stream: raw, close: () => raw.destroy() };
  }
  const zstd = createZstdDecompress();
  raw.on('error', (err) => zstd.destroy(err));
  raw.pipe(zstd);
  return {
    stream: zstd,
    close: () => {
      raw.destroy();
      zstd.destroy();
    },
  };
}

function decodeLineParts(parts: Buffer[], totalBytes: number): string {
  if (totalBytes === 0) return '';
  const combined = parts.length === 1 ? parts[0]! : Buffer.concat(parts, totalBytes);
  const trimmed = combined.length > 0 && combined[combined.length - 1] === 0x0d
    ? combined.subarray(0, combined.length - 1)
    : combined;
  return trimmed.toString('utf8');
}

export async function* readLines(file: string, opts: LineReadOptions = {}): AsyncGenerator<string> {
  if (opts.signal?.aborted) return;
  const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
  const { stream, close } = openBinaryStream(file, opts);
  let parts: Buffer[] = [];
  let lineBytes = 0;
  let discardingOversized = false;
  let seen = 0;

  const appendPart = (slice: Buffer): void => {
    if (slice.length === 0 || discardingOversized) return;
    if (lineBytes + slice.length > maxLineBytes) {
      parts = [];
      lineBytes = 0;
      discardingOversized = true;
      return;
    }
    parts.push(Buffer.from(slice));
    lineBytes += slice.length;
  };

  try {
    for await (const rawChunk of stream) {
      if (opts.signal?.aborted) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
      let cursor = 0;
      while (cursor < chunk.length) {
        const nl = chunk.indexOf(0x0a, cursor);
        if (nl < 0) {
          const tail = chunk.subarray(cursor);
          seen += tail.length;
          appendPart(tail);
          break;
        }
        const segment = chunk.subarray(cursor, nl);
        seen += segment.length + 1;
        appendPart(segment);
        cursor = nl + 1;
        if (discardingOversized) {
          discardingOversized = false;
          parts = [];
          lineBytes = 0;
        } else {
          const line = decodeLineParts(parts, lineBytes);
          parts = [];
          lineBytes = 0;
          yield line;
        }
        if (opts.signal?.aborted) return;
        if (opts.maxBytes !== undefined && isZstdPath(file) && seen >= opts.maxBytes) return;
      }
      if (opts.maxBytes !== undefined && isZstdPath(file) && seen >= opts.maxBytes) return;
    }
    if (!opts.signal?.aborted && !discardingOversized && lineBytes > 0) {
      yield decodeLineParts(parts, lineBytes);
    }
  } finally {
    close();
  }
}

export async function readFirstLine(
  file: string,
  maxBytes = 2 * 1024 * 1024,
  opts: Pick<LineReadOptions, 'concatenatedZstd'> = {},
): Promise<string | null> {
  for await (const line of readLines(file, { maxBytes, ...opts })) {
    if (line.trim()) return line;
  }
  return null;
}

export function parseJsonLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function decompressZstdFile(source: string, target: string): Promise<void> {
  await pipeline(createReadStream(source), createZstdDecompress(), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}

export async function statSize(file: string): Promise<number> {
  const stat = await fsp.stat(file).catch(() => null);
  return stat?.size ?? 0;
}
