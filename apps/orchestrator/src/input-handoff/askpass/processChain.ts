import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TerminalProgram } from '../terminalPrompt.js';
import { readDarwinProcessArguments, readDarwinProcessExecutable } from './nativeProbe.js';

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
const MAX_PROCESS_ARGUMENT_BYTES = 256 * 1024;
export const ASKPASS_CURL_OPTIONS = ['-q', '-sS', '-f', '--no-buffer', '--max-time', '3700'] as const;
export const ASKPASS_RECOVERY_CURL_OPTIONS = ['-q', '-sf', '--max-time', '8'] as const;
export const ASKPASS_ROUTE_HEADER = 'x-joko-route';
export const ASKPASS_URL = 'http://joko/askpass';
export const ASKPASS_RECOVERY_URL = 'http://joko/auth-recovery';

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

interface AskpassRequestIdentity {
  readonly socketPath: string;
  readonly route: string;
  readonly prompt: string;
}

function isSafeAskpassCurlArgs(process: ProcessFacts, request: AskpassRequestIdentity, options = ASKPASS_CURL_OPTIONS as readonly string[], url = ASKPASS_URL): boolean {
  const argv = process.argv;
  if (!argv || argv[0] !== '/usr/bin/curl') return false;
  const expected = [...options, '--unix-socket', request.socketPath,
    '-H', `${ASKPASS_ROUTE_HEADER}: ${request.route}`, '--data-urlencode', `prompt=${request.prompt}`, url];
  return argv.length === expected.length + 1 && expected.every((value, index) => argv[index + 1] === value);
}

/** Prove the recovery reader is the exact askpass script under Git's HTTPS transport. */
export async function verifyGithubAskpassRecovery(probe: ProcessProbe, curlPid: number, helperPath: string,
  request: AskpassRequestIdentity, userUid: number): Promise<boolean> {
  const curl = await probe.facts(curlPid);
  if (!curl || curl.uid !== userUid || !isSafeAskpassCurlArgs(curl, request, ASKPASS_RECOVERY_CURL_OPTIONS, ASKPASS_RECOVERY_URL)) return false;
  const curlExe = await probe.executable(curl.pid);
  if (!curlExe || !isSystemPath(curlExe) || path.posix.basename(curlExe) !== 'curl') return false;
  const shell = await probe.facts(curl.ppid);
  if (!shell || shell.uid !== userUid || shell.argv?.length !== 3 || argv0Name(shell) !== 'sh'
    || shell.argv[1] !== helperPath || shell.argv[2] !== request.prompt) return false;
  const shellExe = await probe.executable(shell.pid);
  if (!shellExe || !isSystemPath(shellExe) || !['sh', 'bash', 'dash'].includes(path.posix.basename(shellExe))) return false;
  const git = await probe.facts(shell.ppid);
  if (!git || git.uid !== userUid) return false;
  const gitExe = await probe.executable(git.pid);
  if (!gitExe || !isSystemPath(gitExe) || !GIT_TRANSPORTS.has(path.posix.basename(gitExe))) return false;
  const promptUrl = request.prompt.match(/\bhttps:\/\/[^\s'"]+/iu)?.[0];
  try {
    return new URL(git.argv?.at(-1) ?? '').origin === 'https://github.com' && new URL(promptUrl ?? '').origin === 'https://github.com';
  } catch { return false; }
}

/**
 * @param helperPid kernel peer PID of the curl the helper exec'd into
 */
export async function verifyAskpassChain(
  probe: ProcessProbe,
  helperPid: number,
  request: AskpassRequestIdentity,
  userUid: number,
): Promise<ChainVerdict> {
  const helper = await probe.facts(helperPid);
  if (!helper || helper.uid !== userUid || !isSafeAskpassCurlArgs(helper, request))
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

/** Use ps for ownership and command display, and read original argv separately. */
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
        const cmdline = platform === 'linux' ? await readFile(`/proc/${pid}/cmdline`).catch(() => null)
          : platform === 'darwin' ? await readDarwinProcessArguments(pid) : null;
        // A privileged parent can be visible in ps even when its argv is protected.
        // A directly connected helper always needs its original argv.
        if (!cmdline || cmdline.length < 2 || cmdline.length > MAX_PROCESS_ARGUMENT_BYTES || cmdline.at(-1) !== 0) return facts;
        const argv = new TextDecoder('utf-8', { fatal: true }).decode(cmdline.subarray(0, -1)).split('\0');
        return { ...facts, argv };
      } catch {
        return null;
      }
    },
    async executable(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 1) return null;
      if (platform === 'linux') return readlink(`/proc/${pid}/exe`).catch(() => null);
      return platform === 'darwin' ? readDarwinProcessExecutable(pid) : null;
    },
  };
}
