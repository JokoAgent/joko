import { describe, expect, it, vi } from "vitest";
import { DeviceSshSessions, type SessionPorts } from "./device-ssh-sessions.js";

const key = "SHA256:" + "A".repeat(43);
const other = "SHA256:" + "Z".repeat(43);
const stamp = "Mon May 11 11:10:09 2026";
const later = "Mon May 11 11:10:11 2026";
const accepted = (pid: number, fingerprint: string, user = "alice", unix = 1_800_000_000) =>
  unix + ".01023 host sshd-session[" + pid + "]: Accepted publickey for " + user + " from 127.0.0.1 port 3099 ssh2: ED25519 " + fingerprint;
function session(pid: number, user = "alice", uid = 501, start = stamp) {
  return [
    [pid - 1, 1, 0, stamp, "sshd-session", "sshd-session: " + user + " [priv]"].join(" "),
    [pid, pid - 1, uid, start, "sshd-session", "sshd-session: " + user + "@pts/1"].join(" "),
    [pid + 1, pid, uid, stamp, "sh", "sh"].join(" ")
  ].join("\n");
}

function fixture(options: Partial<SessionPorts> = {}) {
  const processes = new Map([
    [10, session(10)], [20, session(20)], [30, session(30)], [40, session(40)], [50, session(50, "bob", 502)],
    [60, session(60, "carol")], [70, session(70).replace("sshd-session sshd-session: alice@", "node sshd-session: alice@")]
  ]);
  const list = vi.fn(async () => ["123 11 501 " + stamp + " node joko", ...processes.values()].join("\n"));
  const signal = vi.fn((pid: number, _name: string) => { processes.delete(pid); });
  const ports: SessionPorts = { username: "alice", pid: 123, uid: 501, platform: "linux", list, signal,
    wait: async () => {}, journal: async () => [accepted(29, key), accepted(39, key, "bob"), accepted(39, key, "alice", 1_000)].join("\n"),
    keyForChild: async pid => pid === 21 ? key : undefined, ...options };
  return { processes, list, signal, ports, sessions: new DeviceSshSessions(ports) };
}

describe("desktop SSH session retirement", () => {
  it("uses only the revoked key, excluding another user, false titles and the current ancestry", async () => {
    const f = fixture();
    const result = await f.sessions.end(new Set([key]), () => {});
    expect(f.signal.mock.calls).toEqual([[20, "SIGTERM"], [30, "SIGTERM"]]);
    expect(result).toEqual({ ended: 2, remaining: 0, unmapped: 1, unavailable: false, allSessions: false });
  });

  it("leaves ambiguous auth, stale monitor records and unmatched keys alone", async () => {
    const f = fixture({ keyForChild: async pid => pid === 21 || pid === 31 ? other : undefined });
    expect(await f.sessions.end(new Set([key]), () => {})).toMatchObject({ ended: 0, unmapped: 2 });
    expect(f.signal).not.toHaveBeenCalled();
  });

  it("rechecks the original monitor and process start time before escalation", async () => {
    const f = fixture();
    f.signal.mockImplementation((pid, name) => {
      if (pid === 20) f.processes.set(20, session(20, "alice", 501, later));
      else if (name === "SIGKILL") f.processes.delete(pid);
    });
    expect(await f.sessions.end(new Set([key]), () => {})).toMatchObject({ ended: 2, remaining: 0 });
    expect(f.signal.mock.calls).toEqual([[20, "SIGTERM"], [30, "SIGTERM"], [30, "SIGKILL"]]);
    expect(f.processes.has(20)).toBe(true);
  });

  it("reports survivors when signaling fails and honors withdrawal of authority", async () => {
    const f = fixture();
    f.signal.mockImplementation(() => { throw new Error("Permission denied"); });
    expect(await f.sessions.end(new Set([key]), () => {})).toMatchObject({ ended: 0, remaining: 2 });
    f.signal.mockClear();
    let live = true;
    f.signal.mockImplementation(() => { live = false; });
    await expect(f.sessions.end("all", () => { if (!live) throw new Error("Retired"); })).rejects.toThrow("Retired");
    expect(f.signal.mock.calls).toEqual([[20, "SIGTERM"]]);
  });

  it("restricts macOS to the explicit all-sessions action and rejects root and unsupported platforms", async () => {
    const f = fixture({ platform: "darwin" });
    expect((await f.sessions.end(new Set([key]), () => {})).unavailable).toBe(true);
    expect(f.list).not.toHaveBeenCalled();
    expect(await f.sessions.end("all", () => {})).toMatchObject({ ended: 3, unmapped: 0, allSessions: true });
    for (const options of [{ platform: "win32" as const }, { uid: 0 }]) {
      const disabled = fixture(options);
      expect((await disabled.sessions.end("all", () => {})).unavailable).toBe(true);
      expect(disabled.list).not.toHaveBeenCalled();
    }
  });
});
