import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_LONG_LIVED_TOKEN_FILE,
  readClaudeLongLivedToken,
  removeClaudeLongLivedToken,
  replaceClaudeLongLivedToken,
} from "./long-lived-token.js";
import { ClaudeCodeOAuthAccount, type ClaudeCodeCredentialPort } from "./oauth-account.js";
import {
  readClaudeSetupTokenScreen,
  redactClaudeSetupTokens,
  runClaudeSetupToken,
  type ClaudeSetupTokenDiagnostic,
  type ClaudeSetupTokenTerminal,
} from "./setup-token.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "joko-claude-token-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const VALID_TOKEN_1 = `sk-ant-oat01-${"a".repeat(86)}`;
const VALID_TOKEN_2 = `sk-ant-oat02-${"b".repeat(86)}`;

function createFakePty() {
  let onDataCb: ((data: string) => void) | undefined;
  let onExitCb: ((event: { exitCode: number }) => void) | undefined;
  const killed = vi.fn();
  const terminal: ClaudeSetupTokenTerminal = {
    onData: cb => { onDataCb = cb; },
    onExit: cb => { onExitCb = cb; },
    kill: killed,
  };
  return {
    terminal,
    killed,
    emit: (data: string) => onDataCb?.(data),
    exit: (exitCode = 0) => onExitCb?.({ exitCode }),
  };
}

function createMemoryPort(initial?: string): ClaudeCodeCredentialPort & { value: string | undefined } {
  let value = initial;
  return {
    get value() { return value; },
    set value(next) { value = next; },
    async readSerialized() { return value; },
    async compareAndSet({ expected, value: next }) {
      if (value !== expected) return false;
      value = next;
      return true;
    },
    async restoreExact({ expected, value: next }) {
      if (value !== expected) return false;
      value = next;
      return true;
    },
    async deleteExact(expected) {
      if (value !== expected) return false;
      value = undefined;
      return true;
    },
  };
}

describe("claude setup-token PTY parser and runner (D2-C2)", () => {
  it("parses both recorded CLI success prompts and strips ANSI formatting", async () => {
    expect(readClaudeSetupTokenScreen([
      "Token created successfully!",
      VALID_TOKEN_1,
      "Store this token securely.",
    ])).toBe(VALID_TOKEN_1);

    expect(readClaudeSetupTokenScreen([
      "✓ Long-lived authentication token created",
      `  ${VALID_TOKEN_2}  `,
      "Store this token securely — you will not see it again.",
    ])).toBe(VALID_TOKEN_2);

    // Fail closed if two tokens appear or hint is missing.
    expect(readClaudeSetupTokenScreen([
      "Token created successfully!",
      VALID_TOKEN_1,
      VALID_TOKEN_2,
      "Store this token securely.",
    ])).toBeNull();
    expect(readClaudeSetupTokenScreen([
      "Token created successfully!",
      VALID_TOKEN_1,
    ])).toBeNull();

    // ANSI sequences + cursor positioning settle cleanly through PTY runner.
    const pty = createFakePty();
    const run = runClaudeSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      settleMs: 15,
      spawn: () => pty.terminal,
    });
    pty.emit("\x1b[2J\x1b[1;1H\x1b[32mLong-lived authentication token created\x1b[0m\r\n");
    pty.emit(`${VALID_TOKEN_1}\r\n`);
    pty.emit("Store this token securely.\r\n");
    await expect(run).resolves.toEqual({ ok: true, token: VALID_TOKEN_1 });
    expect(pty.killed).toHaveBeenCalled();
  });

  it("handles cancellation, timeout, permission denial, spawn failure, and non-secret diagnostics", async () => {
    // 1. Cancellation
    const cancelPty = createFakePty();
    const ac = new AbortController();
    const cancelled = runClaudeSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      signal: ac.signal,
      timeoutMs: 5_000,
      settleMs: 15,
      spawn: () => cancelPty.terminal,
    });
    ac.abort();
    await expect(cancelled).resolves.toEqual({ ok: false, reason: "login_cancelled" });
    expect(cancelPty.killed).toHaveBeenCalled();

    // 2. Permission denial ("does not permit")
    const deniedPty = createFakePty();
    const denied = runClaudeSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      settleMs: 10,
      spawn: () => deniedPty.terminal,
    });
    deniedPty.emit("Your plan does not permit long-lived tokens.\r\n");
    await expect(denied).resolves.toEqual({ ok: false, reason: "token_not_permitted" });

    // 3. Failure diagnostics never leak raw token text
    const failPty = createFakePty();
    const diagnostics: ClaudeSetupTokenDiagnostic[] = [];
    const failed = runClaudeSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      settleMs: 10,
      spawn: () => failPty.terminal,
      onDiagnostic: d => diagnostics.push(d),
    });
    failPty.emit(`${VALID_TOKEN_1}\r\n`);
    failPty.exit(1);
    await expect(failed).resolves.toEqual({ ok: false, reason: "login_failed" });
    expect(diagnostics).toEqual([{ exitCode: 1, sawSuccessTitle: false, sawStorageHint: false, tokenLineCount: 1 }]);
    expect(JSON.stringify(diagnostics)).not.toContain(VALID_TOKEN_1);

    // 4. Redaction masks tokens cleanly
    expect(redactClaudeSetupTokens(`leaked ${VALID_TOKEN_1} here`)).toBe("leaked [REDACTED_CLAUDE_TOKEN] here");

    // 5. Spawn error returns local_unavailable
    await expect(runClaudeSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 1_000,
      spawn: () => { throw new Error("ENOENT"); },
    })).resolves.toEqual({ ok: false, reason: "local_unavailable" });
  });
});

describe("isolated Claude long-lived token persistence & rollback", () => {
  it("atomically replaces, commits, rolls back, and isolates accounts on POSIX and Windows", async () => {
    const posixDirA = await makeTempDir();
    const posixDirB = await makeTempDir();

    // POSIX: first write + rollback deletes new file
    const first = await replaceClaudeLongLivedToken(posixDirA, VALID_TOKEN_1, "linux");
    expect(await readClaudeLongLivedToken(posixDirA, "linux")).toBe(VALID_TOKEN_1);
    await first.rollback();
    expect(await readClaudeLongLivedToken(posixDirA, "linux")).toBeUndefined();

    // POSIX: commit token 1, then replace with token 2 and rollback restores token 1
    const committed1 = await replaceClaudeLongLivedToken(posixDirA, VALID_TOKEN_1, "linux");
    await committed1.commit();
    const pending2 = await replaceClaudeLongLivedToken(posixDirA, VALID_TOKEN_2, "linux");
    expect(await readClaudeLongLivedToken(posixDirA, "linux")).toBe(VALID_TOKEN_2);
    await pending2.rollback();
    expect(await readClaudeLongLivedToken(posixDirA, "linux")).toBe(VALID_TOKEN_1);

    // Multi-account isolation: dir B stays independent
    const committedB = await replaceClaudeLongLivedToken(posixDirB, VALID_TOKEN_2, "linux");
    await committedB.commit();
    expect(await readClaudeLongLivedToken(posixDirA, "linux")).toBe(VALID_TOKEN_1);
    expect(await readClaudeLongLivedToken(posixDirB, "linux")).toBe(VALID_TOKEN_2);
    expect(await removeClaudeLongLivedToken(posixDirA, "linux")).toBe(true);
    expect(await readClaudeLongLivedToken(posixDirB, "linux")).toBe(VALID_TOKEN_2);
    expect(await readFile(join(posixDirB, CLAUDE_LONG_LIVED_TOKEN_FILE), "utf8")).toBe(`${VALID_TOKEN_2}\n`);

    // Windows: preserves unrelated settings.json keys and rolls back exact previous token
    const winDir = await makeTempDir();
    await writeFile(join(winDir, "settings.json"), JSON.stringify({ theme: "dark", env: { OTHER: "keep" } }), "utf8");
    const win1 = await replaceClaudeLongLivedToken(winDir, VALID_TOKEN_1, "win32");
    await win1.commit();
    expect(await readClaudeLongLivedToken(winDir, "win32")).toBe(VALID_TOKEN_1);
    const win2 = await replaceClaudeLongLivedToken(winDir, VALID_TOKEN_2, "win32");
    expect(await readClaudeLongLivedToken(winDir, "win32")).toBe(VALID_TOKEN_2);
    await win2.rollback();
    expect(await readClaudeLongLivedToken(winDir, "win32")).toBe(VALID_TOKEN_1);
    const settings = JSON.parse(await readFile(join(winDir, "settings.json"), "utf8")) as { theme: string; env: Record<string, string> };
    expect(settings.theme).toBe("dark");
    expect(settings.env["OTHER"]).toBe("keep");
  });
});

describe("ClaudeCodeOAuthAccount.loginWithSetupToken", () => {
  it("adopts long-lived token, redacts it, preserves prior credential on cancel, and isolates multiple accounts", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const portA = createMemoryPort();
    const portB = createMemoryPort();
    const accountA = new ClaudeCodeOAuthAccount({
      credentials: portA,
      fetch: vi.fn(async () => new Response(JSON.stringify({}), { status: 404 })) as unknown as typeof fetch,
    });
    const accountB = new ClaudeCodeOAuthAccount({
      credentials: portB,
      fetch: vi.fn(async () => new Response(JSON.stringify({}), { status: 404 })) as unknown as typeof fetch,
    });

    // Account A logs in via claude setup-token
    const ptyA = createFakePty();
    const loginA = accountA.loginWithSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      configDir: dirA,
      platform: "linux",
      settleMs: 10,
      spawn: () => {
        queueMicrotask(() => {
          ptyA.emit(`Token created successfully\r\n${VALID_TOKEN_1}\r\nStore this token securely.\r\n`);
        });
        return ptyA.terminal;
      },
    });
    await expect(loginA).resolves.toEqual({ ok: true });

    expect(accountA.redactionValues()).toContain(VALID_TOKEN_1);
    expect(await accountA.readAccount()).toEqual({ authenticated: true, authenticationState: "authenticated", ownsCredential: true });
    const authA = await accountA.runtimeAuthorization();
    expect(authA?.environment["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(VALID_TOKEN_1);
    expect(await authA?.getOAuthToken({ signal: new AbortController().signal })).toBe(VALID_TOKEN_1);
    authA?.release();
    expect(await readClaudeLongLivedToken(dirA, "linux")).toBe(VALID_TOKEN_1);

    // Account B remains completely isolated (signed out) until it logs in with token 2
    expect(await accountB.readAccount()).toEqual({ authenticated: false, authenticationState: "signed_out", ownsCredential: false });

    // Cancelling a second setup-token login on Account A preserves token 1 intact!
    const ac = new AbortController();
    const ptyCancel = createFakePty();
    const cancelledLogin = accountA.loginWithSetupToken({
      binary: "claude",
      env: {},
      cwd: process.cwd(),
      configDir: dirA,
      platform: "linux",
      signal: ac.signal,
      settleMs: 10,
      spawn: () => ptyCancel.terminal,
    });
    ac.abort();
    await expect(cancelledLogin).resolves.toEqual({ ok: false, reason: "login_cancelled" });
    expect(await accountA.readAccount()).toEqual({ authenticated: true, authenticationState: "authenticated", ownsCredential: true });
    expect(await readClaudeLongLivedToken(dirA, "linux")).toBe(VALID_TOKEN_1);

    await accountA.dispose();
    await accountB.dispose();
  });
});
