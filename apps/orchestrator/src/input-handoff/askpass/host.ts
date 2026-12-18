import { createHmac, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TerminalPromptRequest } from '../service.js';
import { ASKPASS_CURL_OPTIONS, ASKPASS_RECOVERY_CURL_OPTIONS, ASKPASS_RECOVERY_URL, ASKPASS_ROUTE_HEADER, ASKPASS_URL, createSystemProcessProbe,
  verifyAskpassChain, verifyGithubAskpassRecovery, type ProcessProbe } from './processChain.js';
import { readAskpassSocketPeer } from './nativeProbe.js';

/**
 * Terminal password prompts for 代输入. Each local task's shell gets
 * `SUDO_ASKPASS` / `SSH_ASKPASS` / `GIT_ASKPASS` pointing at a tiny helper.
 * When `sudo -A`, `ssh` or git over HTTPS needs a password, the helper asks
 * Joko over a private Unix socket; Joko verifies the asking program, shows
 * the owner a one-step card, and returns the answer to that program only.
 *
 * Nothing here logs prompts, commands or answers.
 */

export const INPUT_HANDOFF_ROUTE_ENV = 'JOKO_INPUT_HANDOFF_ROUTE';
export const INPUT_HANDOFF_PREFER_TERMINAL_ENV = 'JOKO_INPUT_HANDOFF_PREFER_TERMINAL';
const PROMPT_MAX_BYTES = 4096;

/** Leave room for mkdtemp's six bytes and the socket name in Darwin's 104-byte sun_path. */
export function askpassTemporaryRoot(root: string): string {
  return Buffer.byteLength(path.posix.join(root, 'joko-ih-XXXXXX', 's')) < 104 ? root : '/tmp';
}

export interface AskpassHostDeps {
  startTerminalPrompt(request: TerminalPromptRequest): { ok: true; abandon?(): void } | { ok: false };
  /** Teammate owner switch, current policy. Resolves true when 代输入 is off for the task. */
  isDisabledForSession(sessionId: string): Promise<boolean>;
  /** Read an already authorized tool's availability, without placing an account secret in the terminal. */
  readonly githubRecovery?: (sessionId: string, assertCurrent: () => void) => string | undefined | Promise<string | undefined>;
  probe?: ProcessProbe;
  uid?: number;
  tmpRoot?: string;
  platform?: NodeJS.Platform;
  /** Values already set by the user win; ours fill only what is absent. */
  baseEnv?: NodeJS.ProcessEnv;
  logger?: { warn(message: string, context?: Record<string, unknown>): void };
}

/** POSIX sh helper. It holds no secret; the route value comes from the task env. */
export function askpassHelperScript(socketPath: string, githubRecovery = false): string {
  const quoted = `'${socketPath.replace(/'/g, `'\\''`)}'`;
  return [
    '#!/bin/sh',
    '# Joko input handoff: asks the owner for the password this program needs.',
    `sock=${quoted}`,
    `route="\${${INPUT_HANDOFF_ROUTE_ENV}:-}"`,
    '[ -n "$route" ] && [ -S "$sock" ] || exit 1',
    'curl=/usr/bin/curl',
    '[ -x "$curl" ] || exit 1',
    ...(githubRecovery ? [
      'case "$1" in',
      '  *https://*github.com*)',
      `    if [ "\${${INPUT_HANDOFF_PREFER_TERMINAL_ENV}:-}" != 1 ]; then`,
      `      recovery=$(exec "$curl" ${ASKPASS_RECOVERY_CURL_OPTIONS.join(' ')} --unix-socket "$sock" \\`,
      `        -H "${ASKPASS_ROUTE_HEADER}: $route" --data-urlencode "prompt=$1" ${ASKPASS_RECOVERY_URL}) || recovery=`,
      '      if [ -n "$recovery" ]; then printf "%s\\n" "$recovery" >&2; exit 1; fi',
      '    fi ;;',
      'esac',
    ] : []),
    // exec keeps this pid, so Joko can check that the asker is this process's parent.
    `exec "$curl" ${ASKPASS_CURL_OPTIONS.join(' ')} --unix-socket "$sock" \\`,
    `  -H "${ASKPASS_ROUTE_HEADER}: $route" \\`,
    `  --data-urlencode "prompt=$1" ${ASKPASS_URL}`,
    '',
  ].join('\n');
}

interface AskpassDirectory {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export class AskpassHost {
  private directory: AskpassDirectory | null = null;
  private server: http.Server | null = null;
  private preparing: Promise<void> | null = null;
  private closed = false;
  private readonly key = randomBytes(32);
  private readonly routes = new Map<string, { sessionId: string; assertCurrent?: () => void }>();
  private readonly activePids = new Set<number>();
  private readonly probe: ProcessProbe;
  private readonly uid: number;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly deps: AskpassHostDeps) {
    this.platform = deps.platform ?? process.platform;
    this.probe = deps.probe ?? createSystemProcessProbe(this.platform);
    this.uid = deps.uid ?? (process.getuid?.() ?? -1);
  }

  get supported(): boolean {
    return !this.closed && (this.platform === 'darwin' || this.platform === 'linux') && this.uid >= 0;
  }

  get socketPath(): string | null {
    return this.directory ? path.join(this.directory.path, 's') : null;
  }

  get helperPath(): string | null {
    return this.directory ? path.join(this.directory.path, 'askpass') : null;
  }

  /** Creates the private directory, helper and socket once; recreates them if the OS cleaned tmp. */
  prepare(): Promise<void> {
    if (!this.supported) return Promise.resolve();
    this.preparing ??= this.doPrepare().finally(() => { this.preparing = null; });
    return this.preparing;
  }

  /**
   * Variables for the commands of one local task. Deterministic for a task in
   * this app run, so a respawned agent process gets byte-identical env.
   */
  envFor(sessionId: string, routeIdentity = sessionId, assertCurrent?: () => void): Record<string, string> {
    const helper = this.helperPath;
    if (!this.supported || !helper || !sessionId) return {};
    void this.prepare().catch(() => this.deps.logger?.warn('input handoff askpass could not reopen'));
    // Native agents can be created before their Session row. The exact task
    // binding is checked when a real askpass process arrives, then again at delivery.
    const route = createHmac('sha256', this.key).update(routeIdentity).digest('base64url').slice(0, 32);
    const binding = this.routes.get(route);
    if (binding?.sessionId === sessionId) binding.assertCurrent = assertCurrent;
    else this.routes.set(route, { sessionId, assertCurrent });
    const base = this.deps.baseEnv ?? process.env;
    const wanted: Record<string, string> = {
      [INPUT_HANDOFF_ROUTE_ENV]: route,
      SUDO_ASKPASS: helper,
      SSH_ASKPASS: helper,
      SSH_ASKPASS_REQUIRE: 'force',
      GIT_ASKPASS: helper,
    };
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(wanted)) {
      if (name === INPUT_HANDOFF_ROUTE_ENV || !base[name]) out[name] = value;
    }
    // Without our askpass, forcing it would break the user's own setup.
    if (!out.SSH_ASKPASS) delete out.SSH_ASKPASS_REQUIRE;
    return out;
  }

  removeSession(sessionId: string): void {
    for (const [route, binding] of this.routes) {
      if (binding.sessionId === sessionId) this.routes.delete(route);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.preparing?.catch(() => undefined);
    const server = this.server;
    const directory = this.directory;
    this.server = null;
    this.directory = null;
    this.routes.clear();
    this.activePids.clear();
    if (server) await closeListener(server);
    if (directory && await ownsDirectory(directory)) await rm(directory.path, { recursive: true, force: true }).catch(() => undefined);
  }

  private async doPrepare(): Promise<void> {
    const previousDirectory = this.directory;
    if (previousDirectory && this.server?.listening && await ownsDirectory(previousDirectory)
      && await lstat(this.socketPath!).then(s => s.isSocket() && (s.mode & 0o777) === 0o600, () => false)
      && await lstat(this.helperPath!).then(s => s.isFile() && (s.mode & 0o777) === 0o700, () => false)) return;
    if (this.server) {
      const previous = this.server;
      this.server = null;
      await closeListener(previous);
    }
    if (this.closed) return;

    let dir = previousDirectory?.path;
    if (previousDirectory && await ownsDirectory(previousDirectory)) {
      await rm(path.join(previousDirectory.path, 's'), { force: true });
      await rm(path.join(previousDirectory.path, 'askpass'), { force: true });
    } else if (dir) {
      // Shells already have the helper name. Re-create it after a temporary-directory sweep.
      const previousPath = dir;
      dir = await mkdir(previousPath, { mode: 0o700 }).then(() => previousPath, error => {
        if (error?.code === 'EEXIST') return undefined;
        throw error;
      });
    }
    dir ??= await mkdtemp(path.join(askpassTemporaryRoot(this.deps.tmpRoot ?? os.tmpdir()), 'joko-ih-'));
    const info = await lstat(dir);
    const directory = { path: dir, dev: info.dev, ino: info.ino };
    if (!(await ownsDirectory(directory))) throw new Error('The Askpass directory is unavailable.');
    this.directory = directory;
    let server: http.Server | undefined;
    try {
      const socket = path.join(dir, 's');
      const helper = path.join(dir, 'askpass');
      await writeFile(helper, askpassHelperScript(socket, this.deps.githubRecovery !== undefined), { flag: 'wx', mode: 0o700 });
      await chmod(helper, 0o700);
      const listener = http.createServer((req, res) => void this.handle(req, res, socket));
      server = listener;
      // Owners may take minutes to answer; the helper bounds its own wait.
      listener.requestTimeout = 0;
      listener.headersTimeout = 10_000;
      listener.timeout = 0;
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(socket, () => {
          listener.off('error', reject);
          resolve();
        });
      });
      await chmod(socket, 0o600);
      this.server = listener;
    } catch (error) {
      if (server?.listening) await closeListener(server);
      if (await ownsDirectory(directory)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, socket: string): Promise<void> {
    const refuse = (reason: string) => {
      if (reason) this.deps.logger?.warn('input handoff askpass refused', { reason });
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end();
    };
    const recovery = req.url === '/auth-recovery' ? this.deps.githubRecovery : undefined;
    if (req.method !== 'POST' || req.url !== '/askpass' && !recovery) return refuse('request');
    const route = req.headers[ASKPASS_ROUTE_HEADER];
    const binding = typeof route === 'string' ? this.routes.get(route) : undefined;
    if (!binding || typeof route !== 'string') return refuse('request');
    const { sessionId } = binding;
    const prompt = await readPrompt(req).catch(() => null);
    if (prompt === null) return refuse('request');
    const peer = await readAskpassSocketPeer(req.socket);
    if (!peer || peer.uid !== this.uid) return refuse('peer');
    const { pid } = peer;
    if (this.activePids.has(pid)) return refuse('duplicate');
    this.activePids.add(pid);
    let released = false;
    const releasePid = () => {
      if (released) return;
      released = true;
      this.activePids.delete(pid);
    };
    const assertCurrent = () => {
      if (this.closed || this.routes.get(route) !== binding || req.socket.destroyed) throw new Error('The Askpass request has ended.');
      binding.assertCurrent?.();
    };
    const request = { socketPath: socket, route, prompt };
    const verify = () => verifyAskpassChain(this.probe, pid, request, this.uid).catch(() => ({ ok: false, reason: 'process' }) as const);
    try { assertCurrent(); } catch { releasePid(); return refuse('retired'); }
    if (recovery) {
      try {
        const helper = this.helperPath;
        const verifyRecovery = () => helper === null ? Promise.resolve(false)
          : verifyGithubAskpassRecovery(this.probe, pid, helper, request, this.uid);
        if (!await verifyRecovery() || await this.deps.isDisabledForSession(sessionId)) return refuse('');
        assertCurrent();
        const guidance = await recovery(sessionId, assertCurrent);
        if (!guidance || guidance.length > 4096) { res.writeHead(204).end(); return; }
        if (!await verifyRecovery() || await this.deps.isDisabledForSession(sessionId)) return refuse('');
        assertCurrent();
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(guidance);
      } catch { refuse(''); }
      finally { releasePid(); }
      return;
    }
    const verdict = await verify();
    if (!verdict.ok) { releasePid(); return refuse(verdict.reason); }
    if (await this.deps.isDisabledForSession(sessionId).catch(() => true)) { releasePid(); return refuse('disabled'); }
    try { assertCurrent(); } catch { releasePid(); return refuse('retired'); }

    let settled = false;
    const started = this.deps.startTerminalPrompt({
      sessionId,
      prompt,
      program: verdict.asker.program,
      command: verdict.asker.command,
      answer: (value) => {
        if (settled) return;
        settled = true;
        if (value === null || res.destroyed) { releasePid(); return refuse(''); }
        void verify().then(async current => {
          if (!current.ok || current.asker.program !== verdict.asker.program || current.asker.command !== verdict.asker.command
            || await this.deps.isDisabledForSession(sessionId).catch(() => true)) return refuse('');
          assertCurrent();
          const body = Buffer.from(`${value}\n`, 'utf8');
          res.writeHead(200, { 'content-type': 'text/plain', 'content-length': body.length, connection: 'close' });
          res.end(body, () => body.fill(0));
        }).catch(() => refuse('')).finally(releasePid);
      },
    });
    if (!started.ok) {
      settled = true;
      releasePid();
      return refuse('');
    }
    res.on('close', () => {
      releasePid();
      if (!settled) {
        settled = true;
        started.abandon?.();
      }
    });
  }
}

async function ownsDirectory(directory: AskpassDirectory): Promise<boolean> {
  const info = await lstat(directory.path).catch(() => null);
  return !!info?.isDirectory() && info.dev === directory.dev && info.ino === directory.ino
    && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
}

function closeListener(server: http.Server): Promise<void> {
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function readPrompt(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > PROMPT_MAX_BYTES) throw new Error('too large');
    chunks.push(chunk as Buffer);
  }
  const prompt = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('prompt');
  if (prompt === null) throw new Error('missing');
  return prompt;
}
