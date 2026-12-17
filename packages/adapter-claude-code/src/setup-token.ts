import { TerminalScreen } from "./terminal-screen.js";

export interface ClaudeSetupTokenTerminal {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  kill(signal?: string): void | Promise<void>;
}

export type SpawnClaudeSetupTokenTerminal = (
  binary: string,
  args: string[],
  options: { cols: number; rows: number; env: Record<string, string>; cwd: string; name: string },
  signal?: AbortSignal,
) => ClaudeSetupTokenTerminal | Promise<ClaudeSetupTokenTerminal>;

export type ClaudeSetupTokenFailureReason =
  | "login_cancelled"
  | "timeout"
  | "local_unavailable"
  | "login_failed"
  | "token_not_permitted";

export type ClaudeSetupTokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: ClaudeSetupTokenFailureReason };

export interface ClaudeSetupTokenDiagnostic {
  readonly exitCode: number;
  readonly sawSuccessTitle: boolean;
  readonly sawStorageHint: boolean;
  readonly tokenLineCount: number;
}

const COLS = 2000;
const ROWS = 60;
export const CLAUDE_SETUP_TOKEN_RE = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{80,}$/u;
const CLAUDE_SETUP_TOKEN_GLOBAL_RE = /\bsk-ant-oat\d{2}-[A-Za-z0-9_-]{16,}\b/gu;
const CREATED_PROMPT_RE = /token created successfully|\blong-lived authentication token created$/iu;
const AFTER_TOKEN_HINT_RE = /Store this token securely/iu;
const NOT_PERMITTED_RE = /does not permit/iu;
const DEFAULT_SETTLE_MS = 250;

export function isClaudeSetupToken(value: string): boolean {
  return typeof value === "string" && CLAUDE_SETUP_TOKEN_RE.test(value);
}

/** Mask any Claude OAuth setup tokens before logging or surfacing text. */
export function redactClaudeSetupTokens(text: string): string {
  return text.replace(CLAUDE_SETUP_TOKEN_GLOBAL_RE, "[REDACTED_CLAUDE_TOKEN]");
}

function tokenLines(lines: readonly string[]): string[] {
  return lines.map(line => line.trim()).filter(line => CLAUDE_SETUP_TOKEN_RE.test(line));
}

export function readClaudeSetupTokenScreen(lines: readonly string[]): string | null {
  if (!lines.some(line => CREATED_PROMPT_RE.test(line)) || !lines.some(line => AFTER_TOKEN_HINT_RE.test(line))) {
    return null;
  }
  const tokens = tokenLines(lines);
  return tokens.length === 1 ? tokens[0]! : null;
}

export interface RunClaudeSetupTokenOptions {
  readonly binary: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly settleMs?: number;
  readonly spawn: SpawnClaudeSetupTokenTerminal;
  readonly onDiagnostic?: (diagnostic: ClaudeSetupTokenDiagnostic) => void;
}

export async function runClaudeSetupToken(options: RunClaudeSetupTokenOptions): Promise<ClaudeSetupTokenResult> {
  if (options.signal.aborted) return Promise.resolve({ ok: false, reason: "login_cancelled" });
  const env: Record<string, string> = { TERM: "xterm-256color" };
  for (const [key, value] of Object.entries(options.env)) {
    if (typeof value === "string") env[key] = value;
  }
  let terminal: ClaudeSetupTokenTerminal;
  try {
    const spawned = options.spawn(options.binary, ["setup-token"], {
      cols: COLS,
      rows: ROWS,
      env,
      cwd: options.cwd,
      name: "xterm-256color",
    }, options.signal);
    terminal = "then" in spawned ? await spawned : spawned;
    if (options.signal.aborted) {
      await terminal.kill();
      return { ok: false, reason: "login_cancelled" };
    }
  } catch {
    return { ok: false, reason: options.signal.aborted ? "login_cancelled" : "local_unavailable" };
  }
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  return new Promise(resolve => {
    const screen = new TerminalScreen(COLS, ROWS);
    let settled = false;
    let candidate: string | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: ClaudeSetupTokenResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(settleTimer);
      options.signal.removeEventListener("abort", onAbort);
      void Promise.resolve().then(() => terminal.kill()).then(
        () => resolve(options.signal.aborted ? { ok: false, reason: "login_cancelled" } : result),
        () => resolve({ ok: false, reason: "local_unavailable" })
      );
    };
    const onAbort = () => finish({ ok: false, reason: "login_cancelled" });
    const timeout = setTimeout(() => finish({ ok: false, reason: "timeout" }), options.timeoutMs);
    options.signal.addEventListener("abort", onAbort, { once: true });
    const inspect = () => {
      if (settled) return;
      const lines = screen.lines();
      const token = readClaudeSetupTokenScreen(lines);
      if (!token) {
        candidate = null;
        if (lines.some(line => NOT_PERMITTED_RE.test(line))) finish({ ok: false, reason: "token_not_permitted" });
        return;
      }
      if (candidate === token) finish({ ok: true, token });
      else {
        candidate = token;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(inspect, settleMs);
      }
    };
    terminal.onData(data => {
      if (settled) return;
      screen.write(data);
      const token = readClaudeSetupTokenScreen(screen.lines());
      if (token !== candidate) candidate = null;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(inspect, settleMs);
    });
    terminal.onExit(({ exitCode }) => {
      if (settled) return;
      const lines = screen.lines();
      const token = readClaudeSetupTokenScreen(lines);
      if (token) finish({ ok: true, token });
      else if (lines.some(line => NOT_PERMITTED_RE.test(line))) finish({ ok: false, reason: "token_not_permitted" });
      else {
        // Non-secret diagnostics only: never include raw PTY output or token values.
        options.onDiagnostic?.({
          exitCode,
          sawSuccessTitle: lines.some(line => CREATED_PROMPT_RE.test(line)),
          sawStorageHint: lines.some(line => AFTER_TOKEN_HINT_RE.test(line)),
          tokenLineCount: tokenLines(lines).length,
        });
        finish({ ok: false, reason: "login_failed" });
      }
    });
  });
}
