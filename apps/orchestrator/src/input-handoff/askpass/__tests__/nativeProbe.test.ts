import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { askpassTemporaryRoot } from '../host.js';
import { askpassNativeProbePath, readAskpassSocketPeer, readDarwinProcessArguments } from '../nativeProbe.js';

const probeBuilt = existsSync(askpassNativeProbePath()) || process.env.CI === 'true';

it.skipIf(!probeBuilt || !['linux', 'darwin'].includes(process.platform))('reads the real UID and PID of a connected Unix peer', async () => {
  const directory = await mkdtemp(join(askpassTemporaryRoot(tmpdir()), 'joko-ih-'));
  const endpoint = join(directory, 's');
  const server = createServer();
  const observed = new Promise<Awaited<ReturnType<typeof readAskpassSocketPeer>>>(resolve => {
    server.once('connection', socket => {
      void readAskpassSocketPeer(socket).then(resolve).finally(() => socket.destroy());
    });
  });
  try {
    const listening = once(server, 'listening');
    server.listen(endpoint);
    await listening;
    const client = createConnection(endpoint);
    try { expect(await observed).toEqual({ pid: process.pid, uid: process.getuid!() }); }
    finally { client.destroy(); }
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rmdir(directory);
  }
});

it.skipIf(!probeBuilt || process.platform !== 'darwin')('preserves spaces, empty arguments, and quotes in macOS argv', async () => {
  const args = ['-e', 'setInterval(() => {}, 1000)', '--', 'two words', '', '"quoted'];
  const child = spawn(process.execPath, args, { stdio: 'ignore' });
  await once(child, 'spawn');
  try {
    await vi.waitFor(async () => {
      const original = await readDarwinProcessArguments(child.pid!);
      expect(original?.subarray(0, -1).toString('utf8').split('\0').slice(1)).toEqual(args);
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
});
