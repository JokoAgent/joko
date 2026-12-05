import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TerminalProgram } from '../terminalPrompt.js';

const exec = promisify(execFile);

/**
 * Who is asking through Joko's askpass helper. Only a real system `sudo`,
 * `ssh` / `ssh-add` or git's HTTPS transport may receive the owner's answer:
 * those read the helper's output themselves. A direct call by the agent, a
 * script it wrote, or `git credential fill` (which prints the password) is
 * refused, so the answer can never come back to the agent through stdout.
 *
 * Threat boundary (design 4.3): this stops accidental and prompt-induced
 * leaks. It is not a sandbox against an agent that is itself malicious and
 * replaces system tools under a package-manager prefix it can write to.
 */

export interface ProcessFacts {
  pid: number;
  ppid: number;
  /** Effective uid. */
  uid: number;
  args: string;
  argv?: readonly string[];
}

export interface ProcessProbe {
  facts(pid: number): Promise<ProcessFacts | null>;
  /** Real executable path; null when it cannot be read (other users' processes). */
  executable(pid: number): Promise<string | null>;
}

export interface VerifiedAsker {
  program: TerminalProgram;
  /** The command the owner should recognise, e.g. `sudo -A brew install x` or `git push origin main`. */
  command: string;
}

export type ChainVerdict = { ok: true; asker: VerifiedAsker } | { ok: false; reason: string };

/** Install roots that only an administrator or a package manager populates. */
const SYSTEM_ROOTS: RegExp[] = [
  /^\/usr\/bin\//,
  /^\/bin\//,
  /^\/usr\/libexec\//,
  /^\/usr\/lib\/git-core\//,
  /^\/usr\/local\//,
  /^\/opt\/homebrew\//,
  /^\/opt\/local\//,
  /^\/Library\/Developer\/CommandLineTools\//,
  /^\/Applications\/Xcode[^/]*\.app\/Contents\/Developer\//,
  /^\/nix\/store\//,
  /^\/run\/current-system\/sw\//,
];

const SSH_NAMES = new Set(['ssh', 'ssh-add']);
const GIT_TRANSPORTS = new Set(['git-remote-http', 'git-remote-https']);
const COMMAND_MAX = 1000;

function isSystemPath(file: string): boolean {
  const normal = path.posix.normalize(file);
  return normal === file && SYSTEM_ROOTS.some((root) => root.test(normal));
}

function argv0Name(process: ProcessFacts): string {
  return path.posix.basename(process.argv?.[0] ?? process.args.trim().split(/\s+/)[0] ?? '');
}

function shorten(command: string): string {
  const clean = command.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return clean.length > COMMAND_MAX ? `${clean.slice(0, COMMAND_MAX - 1)}…` : clean;
}

function tokenizeSimpleArgs(args: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isSafeAskpassCurlArgs(process: ProcessFacts, expectSocket: string): boolean {
  const tokens = process.argv ?? tokenizeSimpleArgs(process.args.trim());
  if (!tokens || tokens.length < 3) return false;
  if (path.posix.basename(tokens[0] ?? '') !== 'curl') return false;
  let sawSocket = false;
  let sawUrl = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '-sS' || token === '-s' || token === '-S' || token === '-f' || token === '--no-buffer') continue;
    if (token === '--max-time') {
      const value = tokens[++i];
      if (!value || !/^\d{1,5}$/u.test(value)) return false;
      continue;
    }
    if (token === '--unix-socket') {
      const value = tokens[++i];
      if (value !== expectSocket) return false;
      sawSocket = true;
      continue;
    }
    if (token === '-H') {
      const value = tokens[++i];
      if (!value || (!value.toLowerCase().startsWith('x-joko-route:') && !value.toLowerCase().startsWith('x-joko-pid:'))) return false;
      continue;
    }
    if (token === '--data-urlencode') {
      const value = tokens[++i];
      if (value === undefined) return false;
      continue;
    }
    if (token === 'http://joko/askpass') {
      sawUrl = true;
      continue;
    }
    return false;
  }
  return sawSocket && sawUrl;
}

/**
 * @param helperPid pid the helper reported for itself (the curl it exec'd into)
 * @param expectHelperArg text that must appear in that process's arguments (the private socket path)
 */
export async function verifyAskpassChain(
  probe: ProcessProbe,
  helperPid: number,
  expectHelperArg: string,
  userUid: number,
): Promise<ChainVerdict> {
  const helper = await probe.facts(helperPid);
  if (!helper || helper.uid !== userUid || !isSafeAskpassCurlArgs(helper, expectHelperArg))
    return { ok: false, reason: 'helper' };
  const helperExe = await probe.executable(helperPid);
  if (!helperExe || !isSystemPath(helperExe) || path.posix.basename(helperExe) !== 'curl')
    return { ok: false, reason: 'helper' };

  const parent = await probe.facts(helper.ppid);
  if (!parent) return { ok: false, reason: 'parent' };
  const name = argv0Name(parent);

  // sudo is setuid root: an imitation cannot run with an effective uid of 0.
  if (name === 'sudo') {
    if (parent.uid !== 0) return { ok: false, reason: 'sudo' };
    return { ok: true, asker: { program: 'sudo', command: shorten(parent.args) } };
  }

  if (parent.uid !== userUid) return { ok: false, reason: 'parent' };
  const exe = await probe.executable(parent.pid);
  if (!exe || !isSystemPath(exe)) return { ok: false, reason: 'parent' };
  const exeName = path.posix.basename(exe);

  if (SSH_NAMES.has(exeName)) {
    return { ok: true, asker: { program: exeName as 'ssh' | 'ssh-add', command: shorten(parent.args) } };
  }
  // git prompts for HTTPS credentials from its transport helper only. `git`
  // itself asking (e.g. `git credential fill`) would print the answer.
  if (GIT_TRANSPORTS.has(exeName) || GIT_TRANSPORTS.has(name)) {
    if (!GIT_TRANSPORTS.has(exeName)) return { ok: false, reason: 'git' };
    return { ok: true, asker: { program: 'git', command: shorten(await gitCommand(probe, parent)) } };
  }
  return { ok: false, reason: 'parent' };
}

/** The git command the agent ran, skipping git's own `git remote-http` hop. */
async function gitCommand(probe: ProcessProbe, transport: ProcessFacts): Promise<string> {
  let command = transport.args;
  let ppid = transport.ppid;
  for (let depth = 0; depth < 3; depth++) {
    const up = await probe.facts(ppid);
    if (!up || argv0Name(up) !== 'git') break;
    command = up.args;
    if (!/^\S+\s+remote-https?\b/.test(up.args)) break;
    ppid = up.ppid;
  }
  return command;
}

/** `ps` for process facts; `/proc` on Linux and `lsof` on macOS for the executable. */
export function createSystemProcessProbe(platform: NodeJS.Platform = process.platform): ProcessProbe {
  return {
    async facts(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 1) return null;
      try {
        const { stdout } = await exec('/bin/ps', ['-ww', '-o', 'pid=,ppid=,uid=,args=', '-p', String(pid)], {
          timeout: 3000,
          maxBuffer: 256 * 1024,
        });
        const match = stdout.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/s);
        if (!match || Number(match[1]) !== pid) return null;
        const facts = { pid, ppid: Number(match[2]), uid: Number(match[3]), args: match[4]! };
        if (platform !== 'linux') return facts;
        const cmdline = await readFile(`/proc/${pid}/cmdline`);
        if (cmdline.length < 2 || cmdline.length > 256 * 1024 || cmdline.at(-1) !== 0) return null;
        const argv = new TextDecoder('utf-8', { fatal: true }).decode(cmdline.subarray(0, -1)).split('\0');
        return { ...facts, argv };
      } catch {
        return null;
      }
    },
    async executable(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 1) return null;
      if (platform === 'linux') return readlink(`/proc/${pid}/exe`).catch(() => null);
      try {
        const { stdout } = await exec('/usr/sbin/lsof', ['-n', '-P', '-a', '-p', String(pid), '-d', 'txt', '-Fn'], {
          timeout: 3000,
          maxBuffer: 256 * 1024,
        });
        const first = stdout.split('\n').find((line) => line.startsWith('n/'));
        return first ? first.slice(1) : null;
      } catch {
        return null;
      }
    },
  };
}
