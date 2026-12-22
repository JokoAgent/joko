import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { deviceSshKey } from "./device-ssh-authorized-keys.js";

const execute = promisify(execFile);
const bounded = { encoding: "utf8", timeout: 4_000, maxBuffer: 8 * 1024 * 1024,
  env: { LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } } as const;

export interface SshSessionCleanup {
  readonly ended: number;
  readonly remaining: number;
  readonly unmapped: number;
  readonly unavailable: boolean;
  readonly allSessions: boolean;
}

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly start: string;
  readonly executable: string;
  readonly title: string;
}

export interface SessionPorts {
  readonly username: string;
  readonly uid: number;
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  list(): Promise<string>;
  keyForChild(pid: number): Promise<string | undefined>;
  journal(monitors: readonly number[]): Promise<string>;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  wait(ms: number): Promise<void>;
}

function table(raw: string): Map<number, ProcessRow> {
  const processes = new Map<number, ProcessRow>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    processes.set(pid, { pid, ppid: Number(match[2]), uid: Number(match[3]), start: match[4]!,
      executable: basename(match[5]!), title: match[6]! });
  }
  return processes;
}

const sshd = (name: string) => name === "sshd" || name === "sshd-session";

function candidates(ports: SessionPorts, processes: Map<number, ProcessRow>) {
  const ancestors = new Set<number>();
  for (let pid = ports.pid; pid > 1 && !ancestors.has(pid);) {
    ancestors.add(pid);
    const parent = processes.get(pid);
    if (!parent) throw new Error("Incomplete process ancestry.");
    pid = parent.ppid;
  }
  return [...processes.values()].flatMap(row => {
    const monitor = processes.get(row.ppid);
    if (row.pid <= 1 || row.uid !== ports.uid || ancestors.has(row.pid) || !sshd(row.executable)
      || !monitor || !sshd(monitor.executable) || monitor.uid !== 0 && monitor.uid !== ports.uid
      || !row.title.startsWith(row.executable + ": " + ports.username + "@")) return [];
    return [{ row, monitor, identity: JSON.stringify([row, monitor]) }];
  });
}

function journalKey(log: string, monitor: ProcessRow, user: string): string | undefined {
  const started = Date.parse(monitor.start);
  if (!Number.isFinite(started)) return;
  const keys = new Set<string>();
  for (const line of log.split("\n")) {
    const match = /^(\d+)(?:\.\d+)?\s+\S+\s+sshd(?:-session)?\[(\d+)\]: Accepted publickey for (\S+) from \S+ port \d+ ssh2: ED25519 (SHA256:[A-Za-z0-9+/]{43})(?:\s|$)/u.exec(line);
    if (match && Number(match[1]) * 1000 >= started && Number(match[2]) === monitor.pid && match[3] === user) keys.add(match[4]!);
  }
  return keys.size === 1 ? [...keys][0] : undefined;
}

/** Never target a login shell or an ancestor of this process. Re-read both sshd
 * identities (including start times) before each signal and verify disappearance. */
export class DeviceSshSessions {
  readonly supported: boolean;
  readonly byKey: boolean;

  constructor(private readonly ports: SessionPorts = systemPorts()) {
    this.supported = ports.uid > 0 && (ports.platform === "linux" || ports.platform === "darwin");
    this.byKey = this.supported && ports.platform === "linux";
  }

  async end(keys: ReadonlySet<string> | "all", check: () => void): Promise<SshSessionCleanup> {
    const p = this.ports;
    const allSessions = keys === "all";
    const failed = { ended: 0, remaining: 0, unmapped: 0, unavailable: true, allSessions };
    if (!this.supported || !allSessions && !this.byKey) return failed;
    const snapshot = async () => {
      check();
      const processes = table(await p.list());
      check();
      if (!processes.has(p.pid)) throw new Error("Missing session ancestry.");
      return { processes, sessions: candidates(p, processes) };
    };
    try {
      const { processes, sessions } = await snapshot();
      const targets = new Set<string>();
      let unmapped = 0;
      const log = !allSessions && sessions.length ? await p.journal(sessions.map(s => s.monitor.pid)).catch(() => "") : "";
      for (const { row, identity, monitor } of sessions) {
        if (keys === "all") { targets.add(identity); continue; }
        const fingerprints = new Set<string>();
        const logged = journalKey(log, monitor, p.username);
        if (logged) fingerprints.add(logged);
        for (const child of processes.values()) {
          if (child.ppid !== row.pid || child.uid !== p.uid) continue;
          check();
          const fingerprint = await p.keyForChild(child.pid).catch(() => undefined);
          if (fingerprint) fingerprints.add(fingerprint);
        }
        if (fingerprints.size !== 1) unmapped++;
        else if (keys.has([...fingerprints][0]!)) targets.add(identity);
      }
      const signalled = new Set<string>();
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!targets.size || signal === "SIGKILL" && !signalled.size) break;
        let sent = false;
        for (const { row, identity } of (await snapshot()).sessions) {
          if (!targets.has(identity) || signal === "SIGKILL" && !signalled.has(identity)) continue;
          check();
          try { p.signal(row.pid, signal); signalled.add(identity); sent = true; } catch { /* Report surviving sessions below. */ }
        }
        if (!sent) break;
        await p.wait(signal === "SIGTERM" ? 800 : 100);
      }
      const live = targets.size ? (await snapshot()).sessions : [];
      const remaining = live.filter(item => targets.has(item.identity)).length;
      const ended = [...signalled].filter(id => !live.some(item => item.identity === id)).length;
      return { ended, remaining, unmapped, unavailable: false, allSessions };
    } catch { check(); return failed; }
  }
}

async function childFingerprint(pid: number, uid: number): Promise<string | undefined> {
  const env = await open("/proc/" + pid + "/environ", constants.O_RDONLY | constants.O_NOFOLLOW);
  const buffer = Buffer.alloc(256 * 1024);
  let file: string | undefined;
  try {
    if ((await env.stat()).uid !== uid) return;
    const bytes = await env.read(buffer, 0, buffer.length, 0);
    const marker = Buffer.from("\0SSH_USER_AUTH=");
    const offset = buffer.subarray(0, bytes.bytesRead).indexOf(marker);
    const start = offset === -1 ? buffer.indexOf("SSH_USER_AUTH=") === 0 ? marker.length - 1 : -1 : offset + marker.length;
    const end = buffer.indexOf(0, start);
    if (start < 0 || end < start || end >= bytes.bytesRead) return;
    file = buffer.toString("utf8", start, end);
  } finally { buffer.fill(0); await env.close(); }
  if (!isAbsolute(file) || !/^sshauth\.[A-Za-z0-9]+$/u.test(basename(file)) || await realpath(file) !== file) return;
  const info = await lstat(file);
  if (!info.isFile() || info.uid !== uid || info.size > 64 * 1024 || info.nlink !== 1 || info.mode & 0o022) return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size) return;
    const data = Buffer.alloc(info.size + 1);
    if ((await handle.read(data, 0, data.length, 0)).bytesRead !== info.size) return;
    const lines = data.toString("utf8", 0, info.size).split(/\r?\n/u).filter(line => line.startsWith("publickey "));
    return lines.length === 1 ? deviceSshKey(lines[0]!.slice(10), "").fingerprint : undefined;
  } finally { await handle.close(); }
}

function systemPorts(): SessionPorts {
  let username = "", uid = -1;
  try { ({ username, uid } = userInfo()); } catch { /* No OS account means no session control. */ }
  return {
    username, uid, pid: process.pid, platform: process.platform,
    list: async () => (await execute("/bin/ps", ["-axo", "pid=,ppid=,uid=,lstart=,comm=,args="], bounded)).stdout,
    keyForChild: pid => childFingerprint(pid, uid),
    journal: async monitors => {
      if (monitors.length > 256) return "";
      return (await execute("/usr/bin/journalctl", ["--boot", "--no-pager", "--output=short-unix", "--lines=4096",
        ...monitors.map(pid => "_PID=" + pid)], bounded)).stdout;
    },
    signal: (pid, signal) => process.kill(pid, signal),
    wait: async ms => { await delay(ms); }
  };
}
