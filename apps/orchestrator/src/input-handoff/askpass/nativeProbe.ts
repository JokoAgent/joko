import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const MAX_PROCESS_ARGUMENT_BYTES = 256 * 1024;
const builtProbe = fileURLToPath(new URL('../../native/askpass-probe', import.meta.url));
const developmentProbe = fileURLToPath(new URL('../../../dist/native/askpass-probe', import.meta.url));

export function askpassNativeProbePath(): string {
  return existsSync(builtProbe) ? builtProbe : developmentProbe;
}

export interface AskpassSocketPeer {
  readonly pid: number;
  readonly uid: number;
}

export function readAskpassSocketPeer(socket: Socket): Promise<AskpassSocketPeer | null> {
  if (socket.destroyed) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const child = spawn(askpassNativeProbePath(), ['peer'], {
        stdio: ['ignore', 'pipe', 'ignore', socket], env: {}, timeout: 3000,
      });
      let output = '';
      child.stdout?.setEncoding('ascii').on('data', (chunk: string) => {
        if (output.length + chunk.length > 64) {
          child.kill();
          resolve(null);
        } else output += chunk;
      });
      child.once('error', () => resolve(null));
      child.once('close', code => {
        const match = code === 0 && !socket.destroyed && /^(\d+) (\d+)\n$/.exec(output);
        const pid = match ? Number(match[1]) : 0;
        const uid = match ? Number(match[2]) : -1;
        resolve(Number.isSafeInteger(pid) && pid > 1 && Number.isSafeInteger(uid) && uid >= 0 ? { pid, uid } : null);
      });
    } catch { resolve(null); }
  });
}

export async function readDarwinProcessArguments(pid: number): Promise<Buffer | null> {
  try {
    return (await exec(askpassNativeProbePath(), ['argv', String(pid)], {
      encoding: 'buffer', timeout: 3000, maxBuffer: MAX_PROCESS_ARGUMENT_BYTES, env: {},
    })).stdout;
  } catch { return null; }
}

export async function readDarwinProcessExecutable(pid: number): Promise<string | null> {
  try {
    const { stdout } = await exec(askpassNativeProbePath(), ['executable', String(pid)], {
      encoding: 'buffer', timeout: 3000, maxBuffer: 4096, env: {},
    });
    const path = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
    return path.startsWith('/') && !path.includes('\0') ? path : null;
  } catch { return null; }
}
