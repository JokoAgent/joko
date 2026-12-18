import { describe, expect, it } from 'vitest';
import { ASKPASS_CURL_OPTIONS, ASKPASS_RECOVERY_CURL_OPTIONS, ASKPASS_RECOVERY_URL, ASKPASS_ROUTE_HEADER, ASKPASS_URL,
  verifyAskpassChain, verifyGithubAskpassRecovery, type ProcessFacts, type ProcessProbe } from '../processChain.js';

const USER = 501;
const SOCK = '/tmp/joko-ih-x/s';
const REQUEST = { socketPath: SOCK, route: 'test-route', prompt: 'Passphrase for key "working copy"' };
const curlArgv = ['/usr/bin/curl', ...ASKPASS_CURL_OPTIONS, '--unix-socket', SOCK,
  '-H', `${ASKPASS_ROUTE_HEADER}: ${REQUEST.route}`, '--data-urlencode', `prompt=${REQUEST.prompt}`, ASKPASS_URL];
const curl = (ppid: number): ProcessFacts => ({
  pid: 100, ppid, uid: USER, args: curlArgv.join(' '), argv: curlArgv,
});

function probe(processes: Array<ProcessFacts & { exe?: string }>): ProcessProbe {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  return {
    facts: async (pid) => {
      const p = byPid.get(pid);
      return p ?? null;
    },
    executable: async (pid) => byPid.get(pid)?.exe ?? null,
  };
}

const verify = (processes: Array<ProcessFacts & { exe?: string }>) =>
  verifyAskpassChain(probe(processes), 100, REQUEST, USER);

describe('askpass asker check', () => {
  it('accepts the real setuid sudo and shows its command', async () => {
    const verdict = await verify([
      { ...curl(200), exe: '/usr/bin/curl' },
      { pid: 200, ppid: 1, uid: 0, args: 'sudo -A launchctl kickstart system/com.example' },
    ]);
    expect(verdict).toEqual({ ok: true, asker: { program: 'sudo', command: 'sudo -A launchctl kickstart system/com.example' } });
  });

  it('refuses a "sudo" that is not running as root', async () => {
    const verdict = await verify([
      { ...curl(200), exe: '/usr/bin/curl' },
      { pid: 200, ppid: 1, uid: USER, args: 'sudo -A true', exe: '/Users/someone/bin/sudo' },
    ]);
    expect(verdict).toEqual({ ok: false, reason: 'sudo' });
  });

  it('accepts system ssh and refuses ssh built somewhere the agent can write', async () => {
    const ssh = { pid: 200, ppid: 1, uid: USER, args: 'ssh deploy@build.example' };
    expect(await verify([{ ...curl(200), exe: '/usr/bin/curl' }, { ...ssh, exe: '/usr/bin/ssh' }]))
      .toMatchObject({ ok: true, asker: { program: 'ssh' } });
    expect(await verify([{ ...curl(200), exe: '/usr/bin/curl' }, { ...ssh, exe: '/Users/someone/work/ssh' }]))
      .toEqual({ ok: false, reason: 'parent' });
    expect(await verify([{ ...curl(200), exe: '/usr/bin/curl' }, { ...ssh, exe: '/usr/bin/../../tmp/ssh' }]))
      .toEqual({ ok: false, reason: 'parent' });
  });

  it('refuses `git credential fill`, which would print the password', async () => {
    const verdict = await verify([
      { ...curl(200), exe: '/usr/bin/curl' },
      { pid: 200, ppid: 1, uid: USER, args: 'git credential fill', exe: '/Library/Developer/CommandLineTools/usr/bin/git' },
    ]);
    expect(verdict).toEqual({ ok: false, reason: 'parent' });
  });

  it('names the git command the agent ran for an HTTPS prompt', async () => {
    const core = '/Library/Developer/CommandLineTools/usr/libexec/git-core';
    const verdict = await verify([
      { ...curl(300), exe: '/usr/bin/curl' },
      { pid: 300, ppid: 250, uid: USER, args: `${core}/git-remote-https origin https://git.example/r.git`, exe: `${core}/git-remote-http` },
      { pid: 250, ppid: 200, uid: USER, args: `${core}/git remote-https origin https://git.example/r.git` },
      { pid: 200, ppid: 1, uid: USER, args: 'git push origin main' },
    ]);
    expect(verdict).toEqual({ ok: true, asker: { program: 'git', command: 'git push origin main' } });
  });

  it('only reads GitHub recovery for the original system curl, askpass and Git HTTPS chain', async () => {
    const request = { ...REQUEST, prompt: "Username for 'https://github.com': " };
    const helper = '/tmp/joko-ih-x/askpass';
    const argv = ['/usr/bin/curl', ...ASKPASS_RECOVERY_CURL_OPTIONS, '--unix-socket', SOCK,
      '-H', `${ASKPASS_ROUTE_HEADER}: ${request.route}`, '--data-urlencode', `prompt=${request.prompt}`, ASKPASS_RECOVERY_URL];
    const origin = 'https://github.com/workspace/repository.git';
    const curl = { pid: 100, ppid: 200, uid: USER, argv, args: argv.join(' '), exe: '/usr/bin/curl' };
    const shell = { pid: 200, ppid: 300, uid: USER, argv: ['/bin/sh', helper, request.prompt], args: '', exe: '/usr/bin/dash' };
    const git = { pid: 300, ppid: 1, uid: USER, argv: ['git-remote-https', 'origin', origin], args: '', exe: '/usr/lib/git-core/git-remote-https' };
    const check = (entries: Parameters<typeof probe>[0]) => verifyGithubAskpassRecovery(probe(entries), 100, helper, request, USER);
    expect(await check([curl, shell, git])).toBe(true);
    expect(await check([curl, { ...shell, argv: ['/bin/sh', '/tmp/other/askpass', request.prompt] }, git])).toBe(false);
    expect(await check([curl, shell, { ...git, argv: ['git-remote-https', 'origin', 'https://other.example/repo'] }])).toBe(false);
    expect(await check([curl, shell, { ...git, exe: '/tmp/git-remote-https' }])).toBe(false);
    expect(await verifyAskpassChain(probe([curl, shell, git]), 100, request, USER)).toMatchObject({ ok: false });
  });

  it('refuses when the asking process is not the helper', async () => {
    expect(await verify([
      { pid: 100, ppid: 200, uid: USER, args: 'python3 fake.py', exe: '/usr/bin/python3' },
      { pid: 200, ppid: 1, uid: 0, args: 'sudo -A true' },
    ])).toEqual({ ok: false, reason: 'helper' });
    expect(await verify([
      { ...curl(200), exe: '/Users/someone/bin/curl' },
      { pid: 200, ppid: 1, uid: 0, args: 'sudo -A true' },
    ])).toEqual({ ok: false, reason: 'helper' });
    expect(await verify([
      { ...curl(200), argv: curlArgv.slice(0, -1), exe: '/usr/bin/curl' },
      { pid: 200, ppid: 1, uid: USER, args: 'ssh deploy@build.example', exe: '/usr/bin/ssh' },
    ])).toEqual({ ok: false, reason: 'helper' });
    expect(await verify([
      { ...curl(200), argv: [...curlArgv, '-sS'], exe: '/usr/bin/curl' },
      { pid: 200, ppid: 1, uid: USER, args: 'ssh deploy@build.example', exe: '/usr/bin/ssh' },
    ])).toEqual({ ok: false, reason: 'helper' });
  });
});
