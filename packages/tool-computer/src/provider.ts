import { randomUUID } from "node:crypto";
import { constants as fileConstants, promises as fileSystem, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  COMPUTER_PUBLIC_TOOLS,
  COMPUTER_POSTCHECK_ACTIONS,
  RUN_STEPS_ALLOWED_TOOLS,
  ComputerToolArgumentError,
  computerPointerTargetError,
  isComputerPublicToolName,
  isDesktopComputerTarget,
  normalizeComputerToolArguments,
  computerPublicTool,
  type ComputerPublicToolName,
  type RunStepsAllowedToolName
} from "./catalog.js";
import { batchClicks, selectBatchElement, selectBatchWindow, splitLocator, type ElementLocator } from "./run-steps.js";
import { desktopOverview, driverProperty, driverRequest, recordedRequest, usesDesktopMetadata } from "./driver-requests.js";
import { ComputerWindowZooms, zoomCrop, type ComputerZoomCrop, type ComputerZoomImage } from "./window-zoom.js";
import { safeComputerEnvironment } from "./process-runner.js";
import { adviseAction, adviseAttachedRead, compactWindowTree, isSelectionOnlyClick } from "./result-advice.js";
import { hasInputProgress, textInputError, textInputFailure } from "./text-input.js";
import { LINUX_X11_EWMH_FALLBACK_SOURCE } from "./linux-x11-fallback.js";
import { ComputerOutputSchemaError, validateComputerDriverOutput } from "./output-validation.js";
import {
  APP_CONTROL_DENIED_HINT,
  SCREEN_LOCKED_HINT,
  canLocateRunningApp,
  classifyUnavailableObservation,
  compactWindowDiscovery,
  isAppNameResolutionFailure,
  isAppControlDenied,
  isWindowIdentityFailure,
  matchRediscoveryCandidates,
  matchingAppWindows,
  uniqueInstalledBundle,
  type ComputerWindowRediscovery
} from "./recovery.js";
import { ComputerRuntime } from "./runtime.js";
import { windowsFocusRefusals } from "./windows-focus.js";
import {
  ComputerWindowSnapshotTracker,
  DesktopCaptureTracker,
  isReusablePostcheckState,
  type ComputerScreenPoint,
  type ComputerWindowObservationScope,
  type DesktopCaptureRecord
} from "./snapshot-tracker.js";

export const TEMP_SCREENSHOT_DIR_PREFIX = "joko-computer-observation-";
export const STALE_WINDOW_SCREENSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const STALE_WINDOW_SCREENSHOT_SWEEP_LIMIT = 256;
export const MAX_MANAGED_SCREENSHOTS_PER_SESSION = 8;
export const USER_INPUT_ACTIVE_WINDOW_MS = 3_000;

export type ComputerToolErrorCode =
  | "UNKNOWN_TOOL"
  | "INVALID_ARGS"
  | "STALE_SNAPSHOT"
  | "APP_NOT_INSTALLED"
  | "STALE_DESKTOP_CAPTURE"
  | "COORDINATE_OUT_OF_CAPTURE"
  | "SECURE_FIELD"
  | "SECURE_FIELD_CHECK_UNAVAILABLE"
  | "HOTKEY_BLOCKED"
  | "USER_INPUT_ACTIVE"
  | "PID_NOT_ALLOWED"
  | "OBSERVATION_UNAVAILABLE"
  | "POSTCHECK_UNAVAILABLE"
  | "POSTCONDITION_NOT_SATISFIED"
  | "POSTCONDITION_UNVERIFIABLE"
  | "ACTION_OUTCOME_UNKNOWN"
  | "COMPUTER_DRIVER_INCOMPATIBLE"
  | "DRIVER_OUTPUT_SCHEMA_MISMATCH"
  | "COMPUTER_DRIVER_ERROR"
  | "TRAJECTORY_VALIDATION_FAILED"
  | "REPLAY_BUDGET_EXCEEDED"
  | "REQUEST_CANCELLED";

export interface ComputerSessionFence {
  readonly sessionId: string;
  readonly generation: number;
  readonly token: string;
}

export interface ComputerToolDescriptor {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: Readonly<Record<string, unknown>>;
}

export interface ComputerToolCallResult {
  readonly content?: readonly unknown[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
  readonly observationImage?: Uint8Array;
  readonly toolResult?: unknown;
  readonly [key: string]: unknown;
}

export interface ComputerToolCallContext {
  readonly workspaceRoot?: string;
  /** Exact canonical recording directory separately approved for reading. */
  readonly approvedReplayDirectory?: string;
  /** Revalidate every recorded output with the same task policy as a directly requested action. */
  readonly prepareReplayActionPaths?: (tool: ComputerPublicToolName, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{
    readonly arguments: Record<string, unknown>;
    assertPathsCurrent(): void;
  }>;
  /** Product-owned admission for every physical primitive, including text
   * chunks and replay steps. Never supplied by native tool arguments. */
  readonly assertInputCurrent?: () => void;
  /** Prepare the exact captured PNG for the current tool result before its snapshot is published. */
  readonly prepareObservationImage?: (png: Uint8Array, assertCurrent: () => void) => Promise<void>;
  /** Render and stage only the selected region. Native zoom images have already been cropped. */
  readonly prepareWindowZoom?: (
    image: Uint8Array, crop: ComputerZoomCrop | undefined, assertCurrent: () => void
  ) => Promise<ComputerZoomImage>;
}

export interface ComputerMcpToolPage {
  readonly tools: readonly ComputerToolDescriptor[];
  readonly nextCursor?: string;
}

export interface ComputerMcpConnection {
  /** Transport lifetime, independent of any single cancelled request. */
  readonly disconnected?: AbortSignal;
  connect(signal?: AbortSignal): Promise<void>;
  listTools(cursor: string | undefined, signal?: AbortSignal): Promise<ComputerMcpToolPage>;
  callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<ComputerToolCallResult>;
  close(): Promise<void>;
}

export interface ComputerMcpConnectionFactoryInput {
  readonly sessionId: string;
  readonly command: string;
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly startupTimeoutMs: number;
  readonly requestTimeoutMs: number;
}

export type ComputerMcpConnectionFactory = (
  input: ComputerMcpConnectionFactoryInput
) => ComputerMcpConnection;

export interface ComputerSecureInputTarget {
  readonly pid: number;
  readonly point?: ComputerScreenPoint;
}

export interface ComputerToolProviderOptions {
  readonly runtime?: ComputerRuntime;
  readonly executablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly connectionFactory?: ComputerMcpConnectionFactory;
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maximumArgumentBytes?: number;
  readonly idFactory?: () => string;
  readonly catalogMode?: "public" | "dynamic";
  readonly decorateCursor?: boolean;
  readonly checkSecureInputTarget?: (
    target: ComputerSecureInputTarget,
    signal: AbortSignal,
    assertCurrent: () => void
  ) => Promise<boolean>;
  readonly getSystemIdleTimeMs?: (signal: AbortSignal, assertCurrent: () => void) => Promise<number | undefined>;
  readonly desktopHostPid?: () => number | undefined;
  readonly isPhysicalInputShielded?: () => boolean;
  readonly isScreenLocked?: () => boolean | Promise<boolean>;
  readonly allowedPids?: Iterable<number>;
  readonly tempDirectory?: string;
  readonly now?: () => number;
}

export class ComputerToolProviderError extends Error {
  constructor(
    readonly code:
      | "invalid_session"
      | "stale_session"
      | "connect_failed"
      | "transport_failed"
      | "unknown_tool"
      | "invalid_arguments"
      | "catalog_too_large"
      | "driver_incompatible"
      | "stale_snapshot"
      | "action_outcome_unknown",
    readonly toolName?: string,
    readonly underlying?: unknown
  ) {
    super(providerErrorMessage(code, toolName));
    this.name = "ComputerToolProviderError";
  }
}

interface SessionObservationsState {
  readonly windows: Set<string>;
  requiresObservation: boolean;
}

interface SessionEntry {
  readonly fence: ComputerSessionFence;
  connection: ComputerMcpConnection;
  readonly abort: AbortController;
  tail: Promise<void>;
  closed: boolean;
  transportEpoch: number;
  readonly snapshots: ComputerWindowSnapshotTracker;
  readonly desktopCaptures: DesktopCaptureTracker;
  readonly zooms: ComputerWindowZooms;
  readonly activeScreenshots: Set<ManagedWindowScreenshot>;
  readonly observations: SessionObservationsState;
  readonly allowedPids: Set<number>;
  enforceAllowedPids: boolean;
  readonly knownOffScreenWindows: Set<string>;
  cursorMotion: "pending" | "applied" | "unavailable";
  cursorStyle: "pending" | "applied" | "unavailable";
  runtimeHeld: boolean;
  goalClaimed?: boolean;
  goalName?: string;
  driverTools?: readonly ComputerToolDescriptor[];
}

type ComputerRecoveryDecision<T> =
  | { readonly handled: true; readonly value: T }
  | { readonly handled: false };

interface ComputerReconnectOptions<T> {
  readonly mutation?: boolean;
  readonly retryTimeout?: boolean;
  readonly retainOnUnknownAction?: boolean;
  readonly singleRead?: boolean;
  readonly beforeReconnect?: (error: unknown) => Promise<ComputerRecoveryDecision<T>>;
}

interface ManagedWindowScreenshot {
  readonly directory: string;
  readonly directoryInfo: Stats;
  readonly path: string;
}

interface CallExecutionOptions {
  readonly suppressAutoPostcheck?: boolean;
  readonly retainWindowElements?: boolean;
}

type FollowupObservation = "automatic" | { readonly screenshot?: ManagedWindowScreenshot };
type WindowObservationArguments = Record<string, unknown> & { readonly pid: number; readonly window_id: number };

const MAXIMUM_TOOL_PAGES = 16;
const MAXIMUM_TOOLS = 2_048;
const PUBLIC_POSIX_INSTALL_URL = "https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh";
const PUBLIC_WINDOWS_INSTALL_URL = "https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.ps1";
const END_SESSION_TIMEOUT_MS = 5_000;
const LIGHTWEIGHT_REQUEST_TIMEOUT_MS = 10_000;
const LIGHTWEIGHT_TIMEOUT_RETRY_TOOLS = new Set<ComputerPublicToolName>([
  "get_screen_size",
  "get_cursor_position",
  "get_agent_cursor_state",
  "move_cursor"
]);

const RUN_STEPS_ALLOWED_SET: ReadonlySet<string> = new Set<string>(RUN_STEPS_ALLOWED_TOOLS);

const HOTKEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  command: "cmd",
  meta: "cmd",
  super: "win",
  windows: "win",
  control: "ctrl",
  ctl: "ctrl",
  option: "alt",
  opt: "alt",
  del: "delete",
  escape: "esc"
});

const EXACT_BLOCKED_HOTKEY_CHORDS: ReadonlySet<string> = new Set(
  [
    ["cmd", "ctrl", "q"],
    ["cmd", "shift", "q"],
    ["alt", "cmd", "shift", "q"],
    ["win", "l"],
    ["ctrl", "alt", "delete"]
  ].map((keys) => canonicalHotkeyTokens(keys).join("+"))
);

function canonicalHotkeyTokens(keys: readonly string[]): readonly string[] {
  const tokens = new Set(
    keys
      .flatMap((key) => key.split("+"))
      .map((key) => key.trim().toLowerCase())
      .filter((key) => key.length > 0)
      .map((key) => HOTKEY_ALIASES[key] ?? key)
  );
  return [...tokens].sort();
}

function shortcutKeys(name: string, arguments_: Readonly<Record<string, unknown>>): readonly string[] {
  const rawKeys = name === "hotkey"
    ? arguments_["keys"]
    : name === "press_key" && typeof arguments_["key"] === "string"
      ? [...(Array.isArray(arguments_["modifiers"]) ? arguments_["modifiers"] : []), arguments_["key"]]
      : undefined;
  if (!Array.isArray(rawKeys) || rawKeys.length === 0 || !rawKeys.every((key): key is string => typeof key === "string")) {
    return [];
  }
  return canonicalHotkeyTokens(rawKeys);
}

export function blockedSessionHotkey(
  name: string,
  arguments_: Readonly<Record<string, unknown>>
): string | undefined {
  const tokens = shortcutKeys(name, arguments_);
  if (tokens.length < 2) return undefined;
  const chord = tokens.join("+");
  if (EXACT_BLOCKED_HOTKEY_CHORDS.has(chord)) return chord;
  const hasPowerOrEject = tokens.includes("power") || tokens.includes("eject");
  const hasSessionModifier = tokens.includes("ctrl")
    || tokens.includes("cmd")
    || tokens.includes("alt")
    || tokens.includes("win");
  if (hasPowerOrEject && hasSessionModifier) return chord;
  return undefined;
}

export class ComputerToolProvider {
  readonly #runtime: ComputerRuntime;
  readonly #executablePath: string | undefined;
  readonly #environment: Record<string, string>;
  readonly #connectionFactory: ComputerMcpConnectionFactory;
  readonly #startupTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #maximumArgumentBytes: number;
  readonly #idFactory: () => string;
  readonly #catalogMode: "public" | "dynamic";
  readonly #decorateCursor: boolean;
  readonly #checkSecureInputTarget: ComputerToolProviderOptions["checkSecureInputTarget"];
  readonly #desktopHostPid: ComputerToolProviderOptions["desktopHostPid"];
  readonly #getSystemIdleTimeMs: ComputerToolProviderOptions["getSystemIdleTimeMs"];
  readonly #isPhysicalInputShielded: ComputerToolProviderOptions["isPhysicalInputShielded"];
  readonly #isScreenLocked: ComputerToolProviderOptions["isScreenLocked"];
  readonly #initialAllowedPids: readonly number[] | undefined;
  readonly #tempDirectory: string;
  readonly #now: () => number;
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #openings = new Map<string, Promise<SessionEntry>>();
  readonly #waitingForInstall = new Map<string, AbortController>();
  readonly #closings = new Map<string, Promise<void>>();
  readonly #generations = new Map<string, number>();
  #closingAll: Promise<void> | undefined;
  #namedRunSequence = 0;
  #staleScreenshotsSwept = false;
  readonly #sessionGoals = new Map<string, string | undefined>();

  constructor(options: ComputerToolProviderOptions = {}) {
    this.#runtime = options.runtime ?? new ComputerRuntime({
      platform: options.platform,
      executablePath: options.executablePath,
      environment: options.environment
    });
    this.#executablePath = options.executablePath;
    this.#environment = safeComputerEnvironment(options.environment ?? process.env, options.platform ?? process.platform);
    this.#startupTimeoutMs = providerTimeout(options.startupTimeoutMs ?? 10_000, "MCP startup timeout");
    this.#requestTimeoutMs = providerTimeout(options.requestTimeoutMs ?? 45_000, "MCP request timeout");
    this.#maximumArgumentBytes = argumentLimit(options.maximumArgumentBytes ?? 1024 * 1024);
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#catalogMode = options.catalogMode ?? "public";
    this.#decorateCursor = options.decorateCursor ?? true;
    this.#checkSecureInputTarget = (options.platform ?? process.platform) === "darwin"
      ? options.checkSecureInputTarget
      : undefined;
    this.#desktopHostPid = options.desktopHostPid;
    this.#getSystemIdleTimeMs = options.getSystemIdleTimeMs;
    this.#isPhysicalInputShielded = options.isPhysicalInputShielded;
    this.#isScreenLocked = options.isScreenLocked;
    this.#initialAllowedPids = options.allowedPids === undefined ? undefined : [...options.allowedPids];
    this.#tempDirectory = options.tempDirectory ?? tmpdir();
    this.#now = options.now ?? Date.now;
    this.#connectionFactory = options.connectionFactory ?? ((input) => new SdkComputerMcpConnection(input));
  }

  get activeSessionCount(): number {
    return this.#sessions.size;
  }

  async openSession(sessionId: string, signal?: AbortSignal): Promise<ComputerSessionFence> {
    validateSessionId(sessionId);
    if (signal?.aborted === true) throw abortError();
    const closingAll = this.#closingAll;
    if (closingAll !== undefined) {
      await withSignal(closingAll, signal);
      return this.openSession(sessionId, signal);
    }
    const closing = this.#closings.get(sessionId);
    if (closing !== undefined) {
      await withSignal(closing, signal);
      return this.openSession(sessionId, signal);
    }
    const existing = this.#sessions.get(sessionId);
    if (existing !== undefined && !existing.closed) {
      if (!existing.connection.disconnected?.aborted) return existing.fence;
      await withSignal(existing.tail, signal);
      if (existing.connection.disconnected?.aborted && this.#sessions.get(sessionId) === existing) {
        this.#retireSessionEntry(existing);
      }
      return this.openSession(sessionId, signal);
    }
    const opening = this.#openings.get(sessionId);
    if (opening !== undefined) return (await withSignal(opening, signal)).fence;

    const generation = (this.#generations.get(sessionId) ?? 0) + 1;
    const fence: ComputerSessionFence = Object.freeze({
      sessionId,
      generation,
      token: boundedToken(this.#idFactory())
    });
    const create = this.#createSession(fence, signal);
    this.#openings.set(sessionId, create);
    try {
      const entry = await create;
      this.#generations.set(sessionId, generation);
      this.#sessions.set(sessionId, entry);
      this.#watchDriverExit(entry);
      return entry.fence;
    } finally {
      if (this.#openings.get(sessionId) === create) this.#openings.delete(sessionId);
    }
  }

  listTools(fence: ComputerSessionFence, signal?: AbortSignal): Promise<readonly ComputerToolDescriptor[]> {
    const entry = this.#requireSession(fence);
    if (this.#catalogMode === "public") {
      if (signal?.aborted === true) return Promise.reject(abortError());
      return Promise.resolve(COMPUTER_PUBLIC_TOOLS.map(copyToolDescriptor));
    }
    return enqueue(entry, async () => this.#withReconnect(entry, signal, async (connection, operationSignal) =>
      this.#readToolCatalog(connection, operationSignal)));
  }

  callTool(
    fence: ComputerSessionFence,
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    context: ComputerToolCallContext = {}
  ): Promise<ComputerToolCallResult> {
    validateToolName(name);
    const safeArguments = cloneToolArguments(arguments_, this.#maximumArgumentBytes);
    const entry = this.#requireSession(fence);
    if (this.#catalogMode === "public") {
      if (!isComputerPublicToolName(name)) throw new ComputerToolProviderError("unknown_tool", name);
      let normalized: Record<string, unknown>;
      try {
        normalized = normalizeComputerToolArguments(name, safeArguments);
      } catch (error) {
        if (error instanceof ComputerToolArgumentError) {
          throw new ComputerToolProviderError("invalid_arguments", name);
        }
        throw error;
      }
      if (!["status", "check_permissions", "replay_trajectory"].includes(name) && !this.#sessionGoals.has(fence.sessionId)) {
        entry.goalClaimed = true;
        const goal = typeof normalized["session_goal"] === "string"
          ? Array.from(normalized["session_goal"].replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 40).join("")
          : "";
        if (goal) entry.goalName = `${goal}-${++this.#namedRunSequence}`;
        this.#sessionGoals.set(fence.sessionId, entry.goalName);
      }
      const claimedGoal = this.#sessionGoals.get(fence.sessionId);
      if (claimedGoal === undefined) delete entry.goalName;
      else entry.goalName = claimedGoal;
      return enqueue(entry, async () => this.#callPublicTool(
        entry,
        name,
        normalized,
        signal,
        context
      ));
    }
    return enqueue(entry, async () => this.#withReconnect(entry, signal, async (connection, operationSignal) => {
      const catalog = await this.#readToolCatalog(connection, operationSignal);
      if (!catalog.some((tool) => tool.name === name)) {
        throw new ComputerToolProviderError("unknown_tool", name);
      }
      context.assertInputCurrent?.();
      const result = await connection.callTool(name, safeArguments, operationSignal);
      const stale = staleToolResult(result);
      if (stale !== undefined) throw new StaleTransportError(stale);
      return result;
    }));
  }

  async closeSession(fence: ComputerSessionFence): Promise<void> {
    const entry = this.#requireSession(fence, "close");
    this.#sessionGoals.delete(fence.sessionId);
    this.#sessions.delete(fence.sessionId);
    entry.closed = true;
    entry.abort.abort();
    entry.desktopCaptures.reset();
    const immediateCleanup = cleanupSessionScreenshots(entry);
    const closing = entry.tail.catch(() => undefined).then(async () => {
      await immediateCleanup;
      await cleanupSessionScreenshots(entry);
      await endDriverSessionQuietly(entry);
      await closeQuietly(entry.connection);
      releaseRuntimeSession(entry, this.#runtime);
    });
    this.#closings.set(fence.sessionId, closing);
    try {
      await closing;
    } finally {
      if (this.#closings.get(fence.sessionId) === closing) this.#closings.delete(fence.sessionId);
    }
  }

  async closeAll(): Promise<void> {
    this.#sessionGoals.clear();
    const existing = this.#closingAll;
    if (existing !== undefined) return existing;
    const closing = this.#closeAllNow();
    this.#closingAll = closing;
    try {
      await closing;
    } finally {
      if (this.#closingAll === closing) this.#closingAll = undefined;
    }
  }

  async closeProductSession(sessionId: string): Promise<void> {
    this.#sessionGoals.delete(sessionId);
    const closing = this.#closings.get(sessionId);
    if (closing !== undefined) return closing;
    const entry = this.#sessions.get(sessionId);
    if (entry !== undefined) return this.closeSession(entry.fence);
    const opening = this.#openings.get(sessionId);
    if (opening === undefined) return;
    this.#waitingForInstall.get(sessionId)?.abort();
    const retirement = opening.then(async (opened) => {
      if (this.#sessions.get(sessionId) === opened) await this.closeSession(opened.fence);
    }, () => undefined);
    this.#closings.set(sessionId, retirement);
    try {
      await retirement;
    } finally {
      if (this.#closings.get(sessionId) === retirement) this.#closings.delete(sessionId);
    }
  }

  async #closeAllNow(): Promise<void> {
    for (const waiting of this.#waitingForInstall.values()) waiting.abort();
    await Promise.all([...this.#openings.values()].map((opening) => opening.catch(() => undefined)));
    const entries = [...this.#sessions.values()];
    this.#sessions.clear();
    const immediateCleanups: Promise<void>[] = [];
    for (const entry of entries) {
      entry.closed = true;
      entry.abort.abort();
      entry.desktopCaptures.reset();
      immediateCleanups.push(cleanupSessionScreenshots(entry));
    }
    await Promise.all(entries.map(async (entry, index) => {
      await immediateCleanups[index];
      await entry.tail.catch(() => undefined);
      await cleanupSessionScreenshots(entry);
      await endDriverSessionQuietly(entry);
      await closeQuietly(entry.connection);
      releaseRuntimeSession(entry, this.#runtime);
    }));
    await Promise.all([...this.#closings.values()].map((closing) => closing.catch(() => undefined)));
  }

  async #createSession(fence: ComputerSessionFence, signal: AbortSignal | undefined): Promise<SessionEntry> {
    const installing = this.#runtime.backgroundInstallation;
    if (installing !== undefined) {
      const waiting = new AbortController();
      this.#waitingForInstall.set(fence.sessionId, waiting);
      try {
        const ready = anySignal(waiting.signal, signal);
        await withSignal(installing, ready);
        ready.throwIfAborted();
      } finally {
        this.#waitingForInstall.delete(fence.sessionId);
      }
    }
    const connection = this.#newConnection(fence.sessionId);
    this.#runtime.retainDriverSession();
    try {
      await controlledPromise(connection.connect(signal), this.#startupTimeoutMs, signal);
      signal?.throwIfAborted();
      if (connection.disconnected?.aborted) throw new Error("Driver disconnected during initialization.");
    } catch (error) {
      await closeQuietly(connection);
      this.#runtime.releaseDriverSession();
      if (isAbortError(error)) throw error;
      throw new ComputerToolProviderError("connect_failed", undefined, error instanceof ComputerDeadlineError ? error : undefined);
    }
    return {
      fence,
      connection,
      abort: new AbortController(),
      tail: Promise.resolve(),
      closed: false,
      transportEpoch: 1,
      snapshots: new ComputerWindowSnapshotTracker(this.#idFactory, this.#now),
      desktopCaptures: new DesktopCaptureTracker({ idFactory: this.#idFactory, now: this.#now }),
      zooms: new ComputerWindowZooms(),
      activeScreenshots: new Set(),
      observations: { windows: new Set(), requiresObservation: false },
      allowedPids: new Set(this.#initialAllowedPids),
      enforceAllowedPids: this.#initialAllowedPids !== undefined,
      knownOffScreenWindows: new Set(),
      cursorMotion: "pending",
      cursorStyle: "pending",
      runtimeHeld: true,
      ...(this.#sessionGoals.get(fence.sessionId) === undefined ? {} : { goalName: this.#sessionGoals.get(fence.sessionId)! })
    };
  }

  #newConnection(sessionId: string): ComputerMcpConnection {
    return this.#connectionFactory({
      sessionId,
      command: this.#executablePath ?? this.#runtime.executablePath(),
      arguments: ["mcp"],
      environment: this.#environment,
      startupTimeoutMs: this.#startupTimeoutMs,
      requestTimeoutMs: this.#requestTimeoutMs
    });
  }

  #requireSession(fence: ComputerSessionFence, purpose: "request" | "close" = "request"): SessionEntry {
    validateFence(fence);
    const entry = this.#sessions.get(fence.sessionId);
    if (
      entry === undefined
      || entry.closed
      || (purpose === "request" && entry.connection.disconnected?.aborted)
      || entry.fence.generation !== fence.generation
      || entry.fence.token !== fence.token
    ) throw new ComputerToolProviderError("stale_session");
    return entry;
  }

  #assertCurrent(entry: SessionEntry): void {
    if (entry.closed || this.#sessions.get(entry.fence.sessionId) !== entry) {
      throw new ComputerToolProviderError("stale_session");
    }
  }

  async #withReconnect<T>(
    entry: SessionEntry,
    signal: AbortSignal | undefined,
    operation: (connection: ComputerMcpConnection, signal: AbortSignal) => Promise<T>,
    options: ComputerReconnectOptions<T> = {}
  ): Promise<T> {
    this.#assertCurrent(entry);
    const operationSignal = anySignal(entry.abort.signal, signal);
    try {
      return await operation(entry.connection, operationSignal);
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof ComputerToolProviderError || error instanceof ComputerOutputSchemaError) throw error;
      const stale = isStaleComputerTransportError(error);
      const timedOut = isComputerTimeoutError(error);
      if (options.mutation === true) {
        const axAmbiguous = isAmbiguousAxError(error) && !stale;
        if (!stale && !timedOut && !axAmbiguous && isKnownSynchronousRefusalError(error)) throw error;
        if (!axAmbiguous && options.retainOnUnknownAction !== true) this.#retireSessionEntry(entry);
        throw new ComputerToolProviderError("action_outcome_unknown", undefined, error);
      }
      if (options.singleRead === true) {
        throw new ComputerToolProviderError("transport_failed", undefined, error);
      }
      if (stale || timedOut) {
        const decision = await options.beforeReconnect?.(error);
        if (decision?.handled === true) {
          this.#retireSessionEntry(entry);
          return decision.value;
        }
      }
      if (!stale && !timedOut) {
        throw new ComputerToolProviderError("transport_failed", undefined, error);
      }
      if (timedOut && options.retryTimeout !== true) {
        this.#retireSessionEntry(entry);
        throw new ComputerToolProviderError("transport_failed", undefined, error);
      }
    }

    const replacement = await this.#replaceDriverConnection(entry, operationSignal);
    try {
      return await operation(replacement, operationSignal);
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof ComputerToolProviderError || error instanceof ComputerOutputSchemaError) throw error;
      throw new ComputerToolProviderError("transport_failed", undefined, error);
    }
  }

  async #replaceDriverConnection(entry: SessionEntry, signal: AbortSignal): Promise<ComputerMcpConnection> {
    this.#assertCurrent(entry);
    await endDriverSessionQuietly(entry, signal);
    await closeQuietly(entry.connection);
    this.#assertCurrent(entry);
    signal.throwIfAborted();
    let replacement: ComputerMcpConnection | undefined;
    try {
      replacement = this.#newConnection(entry.fence.sessionId);
      await controlledPromise(replacement.connect(signal), this.#startupTimeoutMs, signal);
      this.#assertCurrent(entry);
      signal.throwIfAborted();
      if (replacement.disconnected?.aborted) throw new Error("Driver disconnected during initialization.");
    } catch (error) {
      if (replacement !== undefined) await closeQuietly(replacement);
      if (isAbortError(error) || error instanceof ComputerToolProviderError) throw error;
      throw new ComputerToolProviderError("connect_failed", undefined, error);
    }
    entry.connection = replacement;
    this.#watchDriverExit(entry);
    entry.transportEpoch += 1;
    entry.snapshots.resetTransportReferences();
    entry.desktopCaptures.reset();
    entry.zooms.reset();
    entry.driverTools = undefined;
    entry.cursorMotion = "pending";
    entry.cursorStyle = "pending";
    return replacement;
  }

  #watchDriverExit(entry: SessionEntry): void {
    const connection = entry.connection;
    const exited = () => {
      // The SDK announces close before it rejects pending requests. Let the
      // operation record uncertain delivery or replace a read connection first.
      void entry.tail.then(() => {
        if (!entry.closed && entry.connection === connection && this.#sessions.get(entry.fence.sessionId) === entry) {
          this.#retireSessionEntry(entry);
        }
      });
    };
    if (connection.disconnected?.aborted) exited();
    else connection.disconnected?.addEventListener("abort", exited, { once: true });
  }

  #retireSessionEntry(entry: SessionEntry): void {
    if (entry.closed) return;
    if (this.#sessions.get(entry.fence.sessionId) === entry) {
      this.#sessions.delete(entry.fence.sessionId);
    }
    entry.closed = true;
    entry.abort.abort();
    entry.desktopCaptures.reset();
    void cleanupSessionScreenshots(entry);
    void endDriverSessionQuietly(entry)
      .finally(() => closeQuietly(entry.connection))
      .finally(() => releaseRuntimeSession(entry, this.#runtime));
  }

  async #createSessionScreenshot(
    entry: SessionEntry,
    fileName: "window.png" | "desktop.png" = "window.png"
  ): Promise<ManagedWindowScreenshot> {
    if (!this.#staleScreenshotsSwept) {
      this.#staleScreenshotsSwept = true;
      const liveDirectories = new Set<string>();
      for (const session of this.#sessions.values()) {
        for (const active of session.activeScreenshots) liveDirectories.add(active.directory);
      }
      await sweepStaleManagedScreenshots(this.#tempDirectory, this.#now(), liveDirectories);
    }
    while (entry.activeScreenshots.size >= MAX_MANAGED_SCREENSHOTS_PER_SESSION) {
      const oldest = entry.activeScreenshots.values().next().value as ManagedWindowScreenshot | undefined;
      if (oldest === undefined) break;
      entry.activeScreenshots.delete(oldest);
      await removeManagedWindowScreenshot(oldest);
    }
    const screenshot = await createManagedScreenshot(this.#tempDirectory, fileName);
    if (entry.closed || entry.abort.signal.aborted) {
      await removeManagedWindowScreenshot(screenshot);
      throw entry.abort.signal.aborted ? abortError() : new ComputerToolProviderError("stale_session");
    }
    entry.activeScreenshots.add(screenshot);
    return screenshot;
  }

  async #releaseSessionScreenshot(entry: SessionEntry, screenshot: ManagedWindowScreenshot): Promise<void> {
    entry.activeScreenshots.delete(screenshot);
    await removeManagedWindowScreenshot(screenshot);
  }

  async #checkUserInputActive(
    entry: SessionEntry,
    name: ComputerPublicToolName,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    assertInputCurrent?: () => void,
    validatedDesktopRecord?: DesktopCaptureRecord
  ): Promise<ComputerToolCallResult | undefined> {
    const readOnly = computerPublicTool(name)?.annotations?.["readOnlyHint"] === true;
    if (
      readOnly
      || (name !== "bring_to_front" && arguments_["delivery_mode"] !== "foreground" && !isDesktopComputerTarget(arguments_))
    ) {
      return undefined;
    }
    if (this.#getSystemIdleTimeMs === undefined) return undefined;
    if (this.#isPhysicalInputShielded?.() === true) return undefined;

    const operationSignal = anySignal(entry.abort.signal, signal);
    const assertCurrent = () => {
      if (operationSignal.aborted) throw abortError();
      this.#assertCurrent(entry);
      assertInputCurrent?.();
    };
    assertCurrent();
    let idleMs: number | undefined;
    try {
      idleMs = await this.#getSystemIdleTimeMs(operationSignal, assertCurrent);
    } catch (error) {
      if (operationSignal.aborted || isAbortError(error)) throw abortError();
      if (error instanceof ComputerToolProviderError) throw error;
    }
    assertCurrent();
    if (idleMs === undefined) {
      return errorToolResult("USER_INPUT_ACTIVE", {
        tool: name,
        action: name,
        idle_ms: null,
        required_idle_ms: USER_INPUT_ACTIVE_WINDOW_MS,
        message: "Could not verify that the keyboard and pointer are idle. Foreground input was blocked.",
        hint: "Reconnect the desktop host or use background window-targeted actions."
      });
    }
    if (!Number.isFinite(idleMs) || idleMs < USER_INPUT_ACTIVE_WINDOW_MS) {
      return errorToolResult("USER_INPUT_ACTIVE", {
        tool: name,
        action: name,
        idle_ms: Number.isFinite(idleMs) ? idleMs : null,
        required_idle_ms: USER_INPUT_ACTIVE_WINDOW_MS,
        message: "Physical keyboard or pointer input was active within the last 3 seconds; foreground input was not sent.",
        hint: "Physical keyboard or pointer input was active within the last 3 seconds. Wait for the user to finish or use background window-targeted actions."
      });
    }
    if (isDesktopComputerTarget(arguments_) && validatedDesktopRecord !== undefined) {
      const captureStartedAt = validatedDesktopRecord.captureStartedAt ?? validatedDesktopRecord.capturedAt;
      const now = this.#now();
      const inputOccurredSinceCapture = !(idleMs >= 0 && now >= captureStartedAt && (now - idleMs) < captureStartedAt);
      if (inputOccurredSinceCapture) {
        entry.desktopCaptures.invalidate("primary");
        return errorToolResult("STALE_DESKTOP_CAPTURE", {
          tool: name,
          action: name,
          reason: "physical_input_since_capture",
          idle_ms: idleMs,
          message: "System input may have occurred since this desktop capture. Call get_desktop_state again after input settles; no pointer input was sent.",
          hint: "Call get_desktop_state for a fresh capture_id after physical input settles."
        });
      }
    }
    return undefined;
  }

  async #uniqueWindowsTarget(entry: SessionEntry, pid: number, signal?: AbortSignal): Promise<number | "ambiguous" | undefined> {
    try {
      return await this.#withReconnect(entry, signal, async (connection, operationSignal) => {
        entry.driverTools ??= await this.#readToolCatalog(connection, operationSignal);
        const result = await callDriverTool(
          connection, "list_windows", prepareDriverArguments(entry, "list_windows", { pid }), operationSignal,
          entry.driverTools.find(tool => tool.name === "list_windows")?.outputSchema
        );
        const windows = driverResultPayload(result)?.["windows"];
        if (driverResultFailed(result) || !Array.isArray(windows)) return undefined;
        const matching = windows.filter((value): value is Record<string, unknown> => isRecord(value) && value["pid"] === pid);
        if (matching.length > 1) return "ambiguous" as const;
        const window = matching[0]?.["window_id"];
        return typeof window === "number" ? window : undefined;
      }, { singleRead: true });
    } catch (error) {
      if (isAbortError(error)) throw error;
      return undefined;
    }
  }

  async #callPublicTool(
    entry: SessionEntry,
    name: ComputerPublicToolName,
    arguments_: Record<string, unknown>,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext = {},
    followup?: FollowupObservation,
    executionOptions?: CallExecutionOptions
  ): Promise<ComputerToolCallResult> {
    const { workspaceRoot, assertInputCurrent } = context;
    if (name === "status" || name === "check_permissions") {
      const status = await this.#runtime.status({ signal });
      const payload = name === "status"
        ? publicRuntimeStatus(status)
        : {
            ok: true,
            permissionState: publicPermissionState(status),
            permissions: status.permissions,
            daemonRunning: status.daemon.state === "running"
          };
      return jsonToolResult(payload);
    }
    if (name === "replay_trajectory") {
      return this.#replayTrajectory(entry, arguments_, signal, context);
    }
    if (name === "run_steps") {
      return this.#runSteps(entry, arguments_, signal, context);
    }

    let zoomEpoch: number | undefined;
    if ((name === "click" || name === "drag") && arguments_["from_zoom"] === true &&
      !entry.driverTools?.some(tool => tool.name === "zoom")) {
      const mapped = entry.zooms.resolve(arguments_, name === "drag");
      if (typeof mapped === "string") {
        return errorToolResult(mapped, { tool: name, sent: false, hint: "Use a point inside the latest zoom of this window." });
      }
      zoomEpoch = entry.transportEpoch;
      arguments_ = mapped;
    }

    const pointerError = computerPointerTargetError(name, arguments_);
    if (pointerError !== undefined) {
      return errorToolResult("INVALID_ARGS", { tool: name, message: pointerError });
    }
    const scrollError = scrollCoordinateError(name, arguments_);
    if (scrollError !== undefined) {
      return errorToolResult("INVALID_ARGS", { tool: name, message: scrollError });
    }
    const blockedChord = blockedSessionHotkey(name, arguments_);
    if (blockedChord !== undefined) {
      const keys = name === "hotkey"
        ? arguments_["keys"]
        : [...(Array.isArray(arguments_["modifiers"]) ? arguments_["modifiers"] : []), arguments_["key"]];
      return errorToolResult("HOTKEY_BLOCKED", {
        tool: name,
        chord: blockedChord,
        keys,
        reason: "session_hotkey_blocked",
        message: `The shortcut ${blockedChord} locks, logs out, or powers down this computer. Joko does not dispatch session-level shortcuts.`,
        hint: "Act on the target window instead (close it, quit the app via its menu, or ask the user to perform the session action)."
      });
    }

    const isDesktop = isDesktopComputerTarget(arguments_);
    const readOnly = computerPublicTool(name)?.annotations?.["readOnlyHint"] === true;
    let validatedDesktopRecord: DesktopCaptureRecord | undefined;

    if (isDesktop) {
      const captureId = typeof arguments_["capture_id"] === "string" ? arguments_["capture_id"] : undefined;
      if (name === "click") {
        const resolved = entry.desktopCaptures.resolvePoint(
          captureId,
          arguments_["x"] as number,
          arguments_["y"] as number,
          "primary"
        );
        if (!resolved.ok) {
          return errorToolResult(resolved.errorCode, {
            tool: name,
            reason: resolved.reason,
            ...(resolved.latestCaptureId === undefined ? {} : { latest_capture_id: resolved.latestCaptureId }),
            hint: resolved.errorCode === "COORDINATE_OUT_OF_CAPTURE"
              ? "Pass screenshot pixel coordinates within the bounds of the latest get_desktop_state capture."
              : "Call get_desktop_state for a fresh capture_id before sending desktop pointer input."
          });
        }
        validatedDesktopRecord = resolved.record;
        arguments_ = { ...arguments_, x: resolved.point.x, y: resolved.point.y };
      } else if (name === "drag") {
        const fromResolved = entry.desktopCaptures.resolvePoint(
          captureId,
          arguments_["from_x"] as number,
          arguments_["from_y"] as number,
          "primary"
        );
        if (!fromResolved.ok) {
          return errorToolResult(fromResolved.errorCode, {
            tool: name,
            reason: fromResolved.reason,
            ...(fromResolved.latestCaptureId === undefined ? {} : { latest_capture_id: fromResolved.latestCaptureId }),
            hint: fromResolved.errorCode === "COORDINATE_OUT_OF_CAPTURE"
              ? "Pass screenshot pixel coordinates within the bounds of the latest get_desktop_state capture."
              : "Call get_desktop_state for a fresh capture_id before sending desktop pointer input."
          });
        }
        const toResolved = entry.desktopCaptures.resolvePoint(
          captureId,
          arguments_["to_x"] as number,
          arguments_["to_y"] as number,
          "primary"
        );
        if (!toResolved.ok) {
          return errorToolResult(toResolved.errorCode, {
            tool: name,
            reason: toResolved.reason,
            ...(toResolved.latestCaptureId === undefined ? {} : { latest_capture_id: toResolved.latestCaptureId }),
            hint: toResolved.errorCode === "COORDINATE_OUT_OF_CAPTURE"
              ? "Pass screenshot pixel coordinates within the bounds of the latest get_desktop_state capture."
              : "Call get_desktop_state for a fresh capture_id before sending desktop pointer input."
          });
        }
        validatedDesktopRecord = fromResolved.record;
        arguments_ = {
          ...arguments_,
          from_x: fromResolved.point.x,
          from_y: fromResolved.point.y,
          to_x: toResolved.point.x,
          to_y: toResolved.point.y
        };
      }
    }

    if (!isDesktop && !readOnly && typeof arguments_["pid"] === "number") {
      if (entry.enforceAllowedPids && !entry.allowedPids.has(arguments_["pid"])) {
        return errorToolResult("PID_NOT_ALLOWED", {
          tool: name,
          pid: arguments_["pid"],
          hint: "Discover target processes with list_windows, list_apps, or launch_app before acting on them."
        });
      }
    }

    // The authenticated Electron Main owns the window, not this service.
    // Recheck after asynchronous admission in case Main registered meanwhile.
    const hostDrag = () => name === "drag" && this.#runtime.platformSummary().platform === "darwin"
      && typeof arguments_["pid"] === "number" && arguments_["pid"] === this.#desktopHostPid?.();
    const refuseDrag = () => errorToolResult("background_unavailable", {
      tool: name, sent: false, message: "A background drag can close the desktop host. No input was sent.",
      hint: "Ask the user to perform this gesture manually."
    });
    const wasHostDrag = hostDrag();
    if (wasHostDrag && arguments_["delivery_mode"] !== "foreground") return refuseDrag();

    const stale = staleSnapshotResult(entry, name, arguments_);
    if (stale !== undefined) return stale;
    const expected = arguments_["postcondition"];
    const observe = arguments_["observe"];
    arguments_ = { ...arguments_ };
    delete arguments_["postcondition"];
    delete arguments_["observe"];
    delete arguments_["session_goal"];
    const element = typeof arguments_["element_token"] === "string" ? entry.snapshots.element(arguments_["element_token"]) : undefined;
    const snapshot = arguments_["snapshot_id"] ?? element?.snapshotId;
    if (typeof snapshot === "string") arguments_["window_id"] ??= entry.snapshots.reference(snapshot)?.windowId;

    const windows = this.#runtime.platformSummary().platform === "win32";
    const isTextInput = isTextEntryStep(name, arguments_, windows);
    let focus: { pid: number; windowId: number } | undefined;
    if (windows && isTextInput && name !== "set_value" && element === undefined && arguments_["element_index"] === undefined) {
      const pid = arguments_["pid"];
      const unavailable = () => errorToolResult("SECURE_FIELD_CHECK_UNAVAILABLE", {
        tool: name, message: "Cannot verify the focused field. Identify the exact window or ask the user to enter the text manually."
      });
      if (typeof pid !== "number" || isDesktop || arguments_["x"] !== undefined || arguments_["y"] !== undefined) return unavailable();
      assertInputCurrent?.();
      const windowId = arguments_["window_id"] ?? await this.#uniqueWindowsTarget(entry, pid, signal);
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      assertInputCurrent?.();
      if (windowId === "ambiguous") {
        return errorToolResult("ambiguous_window_target", {
          tool: name, pid, message: "Multiple windows match this process. Specify window_id before typing."
        });
      }
      if (typeof windowId !== "number") return unavailable();
      arguments_["window_id"] = windowId;
      focus = { pid, windowId };
    }
    if (
      isTextInput
      && (arguments_["element_index"] !== undefined || arguments_["element_token"] !== undefined)
      && typeof snapshot === "string"
      && entry.snapshots.isCarried(snapshot)
    ) {
      return errorToolResult("STALE_SNAPSHOT", {
        tool: name,
        snapshot_id: snapshot,
        reason: "carried_postcheck_snapshot_for_text",
        hint: "Call get_window_state and use a fresh element token before sending text to this element."
      });
    }

    if (
      !isDesktop
      && !readOnly
      && name !== "bring_to_front"
      && typeof arguments_["pid"] === "number"
      && entry.observations.requiresObservation
    ) {
      const targetPid = arguments_["pid"];
      const targetWindowId = typeof arguments_["window_id"] === "number" ? arguments_["window_id"] : undefined;
      const windowKey = `${targetPid}:${String(targetWindowId)}`;
      if (!entry.observations.windows.has(windowKey)) {
        return errorToolResult("STALE_SNAPSHOT", {
          tool: name,
          reason: "window_not_observed",
          pid: targetPid,
          ...(targetWindowId === undefined ? {} : { window_id: targetWindowId }),
          hint: "Get fresh state for this window with get_window_state before acting, or call bring_to_front if the window is off-screen."
        });
      }
    }

    if (expected !== undefined && typeof arguments_["window_id"] !== "number") {
      return errorToolResult("INVALID_ARGS", { message: "Postcondition requires an exact window." });
    }
    let observationArgs: WindowObservationArguments | undefined;
    if (isRecord(observe)) {
      const pid = arguments_["pid"];
      const windowId = arguments_["window_id"];
      if (typeof pid !== "number" || typeof windowId !== "number") {
        return errorToolResult("INVALID_ARGS", { message: "Observe requires an exact window or a fresh element snapshot identifying it." });
      }
      observationArgs = {
        ...entry.snapshots.observationScope(pid, windowId),
        ...observe,
        pid,
        window_id: windowId,
        include_screenshot: observe["include_screenshot"] === true
      };
    }

    const userInputActive = await this.#checkUserInputActive(
      entry,
      name,
      arguments_,
      signal,
      assertInputCurrent,
      validatedDesktopRecord
    );
    if (userInputActive !== undefined) return userInputActive;

    if (name === "verify_state") invalidateWindowObservation(entry, arguments_);

    if (isTextInput) {
      const index = typeof arguments_["element_index"] === "number" ? arguments_["element_index"] : element?.index;
      if (typeof snapshot === "string" && index !== undefined && !entry.snapshots.hasElementIndex(snapshot, index)) {
        return errorToolResult("STALE_SNAPSHOT", {
          tool: name, reason: "missing_element_index",
          hint: "This element was absent from the latest tree. Read the exact window again before sending text."
        });
      }
      const observedSecure = element?.secure === true
        || (typeof snapshot === "string" && typeof index === "number" && entry.snapshots.isSecureElement(snapshot, index))
        || (index === undefined && typeof arguments_["pid"] === "number" && entry.snapshots.hasSecureFocus(
          arguments_["pid"], typeof arguments_["window_id"] === "number" ? arguments_["window_id"] : undefined,
          focus === undefined && this.#checkSecureInputTarget === undefined
        ));
      if (observedSecure) {
        return errorToolResult("SECURE_FIELD", {
          tool: name,
          message: "The target is a password field.",
          hint: "Use request_input_handoff with this process and window so the owner can fill it. Leave the window alone until the handoff ends."
        });
      }
    }
    const checkSecureInputTarget = isTextInput ? this.#checkSecureInputTarget : undefined;
    let secureTarget: ComputerSecureInputTarget | undefined;
    const pid = arguments_["pid"];
    if (checkSecureInputTarget !== undefined && typeof pid === "number") {
      const index = arguments_["element_index"];
      if (element === undefined && typeof index !== "number") secureTarget = { pid };
      else {
        const point = element?.point ?? (typeof snapshot === "string" && typeof index === "number"
          ? entry.snapshots.elementPoint(snapshot, index)
          : undefined);
        if (point !== undefined) secureTarget = { pid, point };
      }
    }

    const preActionSnapshotId = !isTextInput
      && typeof arguments_["pid"] === "number"
      && typeof arguments_["window_id"] === "number"
      ? entry.snapshots.latestSnapshotId(arguments_["pid"], arguments_["window_id"])
      : undefined;

    const onlyImage = name === "get_window_state" && arguments_["include_accessibility_tree"] === false;
    if (name === "get_window_state" && typeof arguments_["window_id"] === "number") entry.zooms.forget(arguments_["window_id"]);
    if (name === "get_window_state" && followup === undefined) {
      entry.observations.requiresObservation = true;
      if (onlyImage) invalidateWindowObservation(entry, arguments_);
    }

    const chunks = name === "type_text" && typeof arguments_["text"] === "string"
      ? splitTextChunks(arguments_["text"])
      : undefined;
    const requested = chunks === undefined ? 0 : Array.from(arguments_["text"] as string).length;
    let attempted = 0;
    let inserted = 0;
    let refusedSecureInput = false;
    let dispatched = false;
    const wantsScreenshot = wantsWindowScreenshot(arguments_);
    const managedScreenshot = name === "get_window_state"
      && wantsScreenshot
      && typeof arguments_["screenshot_out_file"] !== "string";
    const managedDesktopScreenshot = name === "get_desktop_state"
      && typeof arguments_["screenshot_out_file"] !== "string";
    const desktopCaptureStartedAt = name === "get_desktop_state" ? this.#now() : undefined;

    let result: ComputerToolCallResult;
    try {
      result = await this.#withReconnect<ComputerToolCallResult>(entry, signal, async (connection, operationSignal) => {
        entry.driverTools ??= await this.#readToolCatalog(connection, operationSignal);
        if (zoomEpoch !== undefined && entry.transportEpoch !== zoomEpoch) {
          return errorToolResult("zoom_context_missing", { tool: name, sent: false });
        }
        if (name === "zoom" && !entry.driverTools.some(tool => tool.name === "zoom")) {
          return this.#zoomWindow(entry, connection, arguments_, operationSignal, context);
        }
        if (name === "get_accessibility_tree" && !entry.driverTools.some(tool => tool.name === name)) {
          const overview: Record<string, unknown> = {};
          for (const source of ["list_windows", "list_apps"] as const) {
            const args = source === "list_windows" && driverProperty(entry.driverTools, source, "on_screen_only")
              ? { on_screen_only: true } : {};
            operationSignal.throwIfAborted();
            this.#assertCurrent(entry);
            assertInputCurrent?.();
            const original = await callDriverTool(
              connection, source, prepareDriverArguments(entry, source, args), operationSignal,
              entry.driverTools.find(tool => tool.name === source)?.outputSchema
            );
            const stale = staleToolResult(original);
            if (stale !== undefined) throw new StaleTransportError(stale);
            if (driverResultFailed(original)) return original;
            const key = source === "list_apps" ? "apps" : "windows";
            overview[key] = driverResultPayload(original)?.[key];
          }
          operationSignal.throwIfAborted();
          this.#assertCurrent(entry);
          assertInputCurrent?.();
          const result = desktopOverview(overview["apps"], overview["windows"]);
          return result ? jsonToolResult(result) : errorToolResult("OBSERVATION_UNAVAILABLE", { tool: name });
        }
        if (managedScreenshot) {
          if (this.#decorateCursor) await initializeCursorDecoration(entry, connection, name, operationSignal);
          return this.#callManagedWindowScreenshot(entry, connection, arguments_, operationSignal, context);
        }
        if (managedDesktopScreenshot) {
          if (this.#decorateCursor) await initializeCursorDecoration(entry, connection, name, operationSignal);
          return this.#callManagedDesktopScreenshot(entry, connection, arguments_, operationSignal, context);
        }
        const dispatch = async (prepared: Record<string, unknown>, primitive: ComputerPublicToolName = name): Promise<ComputerToolCallResult> => {
          if (observationArgs !== undefined || (followup !== undefined && followup !== "automatic")) {
            operationSignal.throwIfAborted();
            this.#assertCurrent(entry);
          }
          assertInputCurrent?.();
          if (this.#decorateCursor) await initializeCursorDecoration(entry, connection, name, operationSignal);
          const assertCurrent = () => {
            operationSignal.throwIfAborted();
            this.#assertCurrent(entry);
            assertInputCurrent?.();
          };
          assertCurrent();
          if (focus !== undefined || (secureTarget !== undefined && checkSecureInputTarget !== undefined)) {
            let secure: boolean;
            let refusal: keyof typeof windowsFocusRefusals = "unavailable";
            try {
              if (focus) {
                const verdict = await this.#runtime.windowsFocus(focus.pid, focus.windowId, operationSignal);
                if (verdict !== "ordinary" && verdict !== "password") {
                  if (Object.hasOwn(windowsFocusRefusals, verdict)) refusal = verdict;
                  throw new Error(windowsFocusRefusals[refusal]);
                }
                secure = verdict === "password";
              } else {
                secure = await checkSecureInputTarget!(secureTarget!, operationSignal, assertCurrent);
                if (typeof secure !== "boolean") throw new Error("The focused field check returned no verdict.");
              }
            } catch (error) {
              assertCurrent();
              if (isAbortError(error)) throw error;
              refusedSecureInput = true;
              return errorToolResult("SECURE_FIELD_CHECK_UNAVAILABLE", {
                tool: name,
                action: name,
                message: "Joko could not verify whether the target is a password field, so text input was not sent.",
                ...(focus ? { reason: refusal, detail: windowsFocusRefusals[refusal] }
                  : { detail: error instanceof Error ? error.message : String(error) }),
                hint: "Check computer automation status and permissions before retrying text input.",
                ...(chunks !== undefined && inserted > 0
                  ? { inserted_chars: inserted, remaining_chars: Array.from(arguments_["text"] as string).length - inserted }
                  : {})
              });
            }
            assertCurrent();
            if (secure) {
              refusedSecureInput = true;
              return errorToolResult("SECURE_FIELD", {
                tool: name,
                message: "The target is a password field.",
                hint: windows ? "Ask the user to enter the text manually. Leave this window alone."
                  : "Use request_input_handoff with this process and window so the owner can fill it. Leave the window alone until the handoff ends.",
                ...(chunks !== undefined && inserted > 0
                  ? { inserted_chars: inserted, remaining_chars: Array.from(arguments_["text"] as string).length - inserted }
                  : {})
              });
            }
          }
          if (wasHostDrag || hostDrag()) {
            if (arguments_["delivery_mode"] !== "foreground") return refuseDrag();
            const properties = entry.driverTools?.find(tool => tool.name === name)?.inputSchema["properties"];
            if (!isRecord(properties) || !Object.hasOwn(properties, "delivery_mode") || prepared["delivery_mode"] !== "foreground") {
              throw new ComputerToolProviderError("driver_incompatible", name);
            }
          }
          dispatched = true;
          const outputSchema = entry.driverTools?.find((tool) => tool.name === primitive)?.outputSchema;
          return callDriverTool(connection, primitive, prepared, operationSignal, outputSchema, readOnly, name);
        };
        const platform = this.#runtime.platformSummary().platform;
        if (chunks === undefined) {
          const request = driverRequest(entry.driverTools, name, arguments_);
          if (!request) return errorToolResult("INVALID_ARGS", {
            tool: name, sent: false, message: "A shortcut must specify one key in addition to its modifiers."
          });
          const prepared = prepareDriverArguments(entry, request.name, request.args, validatedDesktopRecord, platform);
          const response = await dispatch(prepared, request.name);
          const stale = staleToolResult(response);
          if (stale !== undefined) throw new StaleTransportError(stale);
          return response;
        }
        // Per-chunk acknowledgements do not prove the combined field value.
        let confirmed = chunks.length === 1;
        for (const chunk of chunks) {
          const prepared = prepareDriverArguments(entry, name, { ...arguments_, text: chunk }, validatedDesktopRecord, platform);
          attempted = Array.from(chunk).length;
          const response = await dispatch(prepared);
          const stale = staleToolResult(response);
          if (stale !== undefined) throw new StaleTransportError(stale);
          const payload = driverResultPayload(response);
          if (driverResultFailed(response, payload)) return response;
          const effect = payload?.["effect"];
          const count = readInsertedCharacters(response);
          // Never send the suffix when the preceding chunk may already have
          // changed the target in a way that the driver cannot account for.
          if (outcomeUnknown(payload) || (typeof effect === "string" && effect !== "confirmed" && chunks.length > 1)
            || (count !== undefined && count !== attempted)
            || (typeof payload?.["remaining_chars"] === "number" && payload["remaining_chars"] > 0)) {
            return jsonToolResult({ ok: false, code: "type_text_incomplete", inserted: count });
          }
          inserted += attempted;
          confirmed &&= effect === "confirmed";
        }
        return aggregateTypeTextResult(inserted, chunks.length, confirmed);
      }, {
        mutation: !readOnly,
        retryTimeout: LIGHTWEIGHT_TIMEOUT_RETRY_TOOLS.has(name),
        retainOnUnknownAction: observationArgs !== undefined || executionOptions?.suppressAutoPostcheck === true,
        singleRead: followup !== undefined && followup !== "automatic",
        beforeReconnect: async (error) => {
          const fallback = await this.#fallbackAfterFailure(name, arguments_, error, signal, entry.driverTools);
          return fallback === undefined
            ? { handled: false }
            : { handled: true, value: fallback };
        }
      });
      if (managedScreenshot || managedDesktopScreenshot) {
        signal?.throwIfAborted();
        this.#assertCurrent(entry);
        assertInputCurrent?.();
      }
    } catch (error) {
      if (isDesktop && dispatched) entry.desktopCaptures.invalidate("primary");
      if (name === "get_window_state" && followup === undefined) {
        markWindowObservationFailed(entry, arguments_);
      }
      if (dispatched || name === "get_window_state" || name === "verify_state") invalidateWindowObservation(entry, arguments_);
      if (observationArgs !== undefined && dispatched) invalidateWindowObservation(entry, observationArgs);
      if (error instanceof ComputerToolProviderError && error.code === "stale_snapshot") {
        return errorToolResult("STALE_SNAPSHOT", {
          tool: name,
          reason: "missing_driver_snapshot",
          hint: "Element actions require a fresh snapshot_id or element_token. Call get_window_state first."
        });
      }
      if (error instanceof ComputerOutputSchemaError) {
        if (!error.outcomeUnknown) {
          return errorToolResult("DRIVER_OUTPUT_SCHEMA_MISMATCH", {
            tool: name,
            message: error.message
          });
        }
        const unknown = errorToolResult("DRIVER_OUTPUT_SCHEMA_MISMATCH", {
          tool: name,
          message: error.message,
          outcome: { status: "unknown", next_step: "fresh_state" }
        });
        if (executionOptions?.suppressAutoPostcheck === true) return unknown;
        if (observationArgs !== undefined && dispatched) {
          return this.#observeAfterAction(entry, observationArgs, unknown, signal, context, false);
        }
        return this.#postcheck(entry, name, arguments_, expected, unknown, signal);
      }
      if (error instanceof ComputerToolProviderError && error.code === "driver_incompatible") {
        return errorToolResult("COMPUTER_DRIVER_INCOMPATIBLE", {
          tool: name,
          message: error.message
        });
      }
      if (!isAbortError(error) && isAppControlDenied(error)) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", {
          tool: name,
          reason: "app_control_not_allowed",
          next_step: "check_permissions",
          hint: APP_CONTROL_DENIED_HINT,
          message: error instanceof Error ? error.message : String(error)
        });
      }
      if (!isAbortError(error) && isWindowIdentityFailure(error) && followup === undefined) {
        entry.observations.requiresObservation = true;
        markWindowObservationFailed(entry, arguments_);
        const screenLocked = await this.#readScreenLocked();
        const recovery = screenLocked
          ? undefined
          : await this.#rediscoverWindow(entry, arguments_, signal);
        const classified = classifyUnavailableObservation({
          data: undefined,
          recovery,
          screenLocked,
          appControlDenied: false
        });
        return errorToolResult("OBSERVATION_UNAVAILABLE", {
          tool: name,
          reason: classified.reason,
          next_step: name === "get_window_state" ? "get_window_state" : "list_windows",
          hint: classified.hint,
          message: error instanceof Error ? error.message : String(error),
          ...(recovery === undefined ? {} : { recovery }),
          ...(classified.reason === "window_not_on_screen" && typeof arguments_["pid"] === "number"
            ? {
                next_call: {
                  tool: "bring_to_front",
                  args: {
                    pid: arguments_["pid"],
                    ...(typeof arguments_["window_id"] === "number" ? { window_id: arguments_["window_id"] } : {})
                  }
                }
              }
            : {})
        });
      }
      if (!(error instanceof ComputerToolProviderError) && !isAbortError(error) && isKnownSynchronousRefusalError(error)) {
        return buildThrownRefusalResult(name, arguments_, error);
      }
      if (error instanceof ComputerToolProviderError && error.code === "action_outcome_unknown") {
        if (error.underlying instanceof DisconnectedBeforeSend && inserted === 0) {
          if (!entry.closed) this.#retireSessionEntry(entry);
          return errorToolResult("STALE_SNAPSHOT", {
            tool: name, sent: false, reason: "driver_disconnected",
            message: "The driver disconnected before this action. It was not sent. Read fresh state before acting again."
          });
        }
        if (error.underlying instanceof DisconnectedBeforeSend) attempted = 0;
        const axAmbiguous = isAmbiguousAxError(error.underlying);
        const nextStep = axAmbiguous ? "verify_state" : "fresh_state";
        const unknown = {
          ...jsonToolResult(chunks === undefined ? {
            ok: false,
            errorCode: "ACTION_OUTCOME_UNKNOWN",
            outcome: { status: "unknown", next_step: nextStep }
          } : textInputFailure(error.underlying, inserted, attempted, requested, true, nextStep)),
          isError: true
        };
        if (executionOptions?.suppressAutoPostcheck === true) return unknown;
        if (observationArgs !== undefined) {
          if (dispatched) return this.#observeAfterAction(entry, observationArgs, unknown, signal, context, !axAmbiguous);
          if (!axAmbiguous && !entry.closed) this.#retireSessionEntry(entry);
          return unknown;
        }
        return this.#postcheck(entry, name, arguments_, expected, unknown, signal);
      }
      const fallback = await this.#fallbackAfterFailure(name, arguments_, error, signal, entry.driverTools);
      if (fallback !== undefined) {
        recordDiscoveredPids(entry, name, driverResultPayload(fallback));
        return fallback;
      }
      throw error;
    }

    if (isDesktop && dispatched) {
      entry.desktopCaptures.invalidate("primary");
    }
    if (onlyImage) {
      result = windowImageOnly(result);
      const path = arguments_["screenshot_out_file"];
      if (followup === undefined && typeof path === "string" && !driverResultFailed(result)) {
        const reported = result.structuredContent?.["screenshot_file_path"];
        if (typeof reported !== "string" || resolve(reported) !== resolve(path)) {
          result = errorToolResult("OBSERVATION_UNAVAILABLE", { tool: name, reason: "missing_screenshot" });
        }
      }
    }

    if (driverResultFailed(result)) {
      const failedPayload = driverResultPayload(result) ?? driverTextFailure(result);
      const refusal = nativeRefusal(name, failedPayload);
      const inputCode = chunks === undefined ? undefined : textInputError(failedPayload);
      const uncertain = !readOnly && !refusedSecureInput && (isAmbiguousActionFailure(result) || inserted > 0
        || outcomeUnknown(failedPayload) || (inputCode !== undefined && hasInputProgress(failedPayload)));
      if (name === "get_window_state" || name === "verify_state" || uncertain || inserted > 0
        || refusal?.structuredContent?.["errorCode"] === "STALE_SNAPSHOT" || isWindowIdentityFailure(failedPayload)) {
        invalidateWindowObservation(entry, arguments_);
      }
      if (name === "get_window_state" && followup === undefined) {
        markWindowObservationFailed(entry, arguments_);
      }
      // A reported partial effect takes precedence over any accompanying refusal.
      if (uncertain) {
        const unknown = {
          ...jsonToolResult(chunks === undefined ? {
            ok: false,
            errorCode: "ACTION_OUTCOME_UNKNOWN",
            outcome: { status: "unknown", next_step: "verify_state" }
          } : textInputFailure(failedPayload, inserted, attempted, requested, true, "verify_state")),
          isError: true
        };
        if (executionOptions?.suppressAutoPostcheck === true) return unknown;
        if (observationArgs !== undefined) {
          return this.#observeAfterAction(entry, observationArgs, unknown, signal, context);
        }
        return this.#postcheck(entry, name, arguments_, expected, unknown, signal);
      }
      if (inputCode !== undefined) {
        return { ...jsonToolResult(textInputFailure(failedPayload, inserted, attempted, requested, false, "fresh_state")), isError: true };
      }
      if (isAppControlDenied(failedPayload)) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", {
          tool: name,
          reason: "app_control_not_allowed",
          next_step: "check_permissions",
          hint: APP_CONTROL_DENIED_HINT,
          ...(failedPayload === undefined ? {} : { data: failedPayload })
        });
      }
      if (refusal !== undefined) {
        if (name === "launch_app" && isAppNameResolutionFailure(arguments_, failedPayload)) {
          return this.#recoverLaunch(entry, arguments_, refusal, signal, context);
        }
        return refusal;
      }
      if (followup === undefined && (name === "get_window_state" || isWindowIdentityFailure(failedPayload))) {
        const screenLocked = await this.#readScreenLocked();
        if (screenLocked) {
          return errorToolResult("OBSERVATION_UNAVAILABLE", {
            tool: name,
            reason: "screen_locked",
            hint: SCREEN_LOCKED_HINT,
            ...(failedPayload === undefined ? {} : { data: failedPayload })
          });
        }
        if (isWindowIdentityFailure(failedPayload)) {
          entry.observations.requiresObservation = true;
          markWindowObservationFailed(entry, arguments_);
          const recovery = await this.#rediscoverWindow(entry, arguments_, signal);
          const classified = classifyUnavailableObservation({
            data: failedPayload,
            recovery,
            screenLocked: false,
            appControlDenied: false
          });
          return errorToolResult("OBSERVATION_UNAVAILABLE", {
            tool: name,
            reason: classified.reason,
            next_step: name === "get_window_state" ? "get_window_state" : "list_windows",
            hint: classified.hint,
            ...(failedPayload === undefined ? {} : { data: failedPayload }),
            recovery,
            ...(classified.reason === "window_not_on_screen" && typeof arguments_["pid"] === "number"
              ? {
                  next_call: {
                    tool: "bring_to_front",
                    args: {
                      pid: arguments_["pid"],
                      ...(typeof arguments_["window_id"] === "number" ? { window_id: arguments_["window_id"] } : {})
                    }
                  }
                }
              : {})
          });
        }
      }
      return withReturnedFailureHints(entry, name, arguments_, { ...result, isError: true });
    }

    if (name === "bring_to_front" && typeof arguments_["pid"] === "number") {
      clearKnownOffScreenWindows(
        entry,
        arguments_["pid"],
        typeof arguments_["window_id"] === "number" ? arguments_["window_id"] : undefined
      );
    }

    const raw = driverResultPayload(result);
    if (raw !== undefined) {
      const advised = adviseAction(name, raw, arguments_, executionOptions?.suppressAutoPostcheck === true);
      if (advised !== raw) result = replaceJsonResultPayload(result, advised);
    }
    if (observationArgs !== undefined) {
      return this.#observeAfterAction(entry, observationArgs, result, signal, context);
    }
    if (name === "verify_state") {
      const payload = driverResultPayload(result);
      const outcome = computerOutcome(name, payload);
      const confirmed = outcome.status === "confirmed";
      return replaceJsonResultPayload({ ...result, isError: !confirmed }, {
        ...payload, ok: confirmed, outcome, ...verificationFailure(outcome.status)
      });
    }
    if (name === "zoom" && context.prepareWindowZoom && entry.driverTools?.some(tool => tool.name === "zoom")) {
      const image = result.content?.find(item => isRecord(item) && item["type"] === "image" &&
        (item["mimeType"] === "image/jpeg" || item["mimeType"] === "image/png"));
      if (!isRecord(image) || typeof image["data"] !== "string" || image["data"].length > 45 * 1024 * 1024) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", { tool: name });
      }
      const assertCurrent = () => { signal?.throwIfAborted(); this.#assertCurrent(entry); assertInputCurrent?.(); };
      assertCurrent();
      const zoom = await context.prepareWindowZoom(Buffer.from(image["data"], "base64"), undefined, assertCurrent);
      assertCurrent();
      return jsonToolResult({ width: zoom.width, height: zoom.height, mime_type: zoom.mimeType, format: "jpeg" });
    }
    if (name === "list_windows") {
      const payload = driverResultPayload(result);
      if (payload === undefined) return result;
      const isDegradedFallback = payload["source"] === "win32_fallback"
        || payload["source"] === LINUX_X11_EWMH_FALLBACK_SOURCE;
      const finalPayload = isDegradedFallback
        ? payload
        : await this.#runtime.enrichWindows(payload, arguments_, { signal });
      recordDiscoveredPids(entry, "list_windows", finalPayload);
      return isDegradedFallback ? result : replaceJsonResultPayload(result, finalPayload);
    }
    if (name === "list_apps" || name === "get_accessibility_tree" || name === "launch_app") {
      recordDiscoveredPids(entry, name, driverResultPayload(result));
    }
    if (name === "get_desktop_state") {
      return this.#finalizeDesktopObservation(entry, result, desktopCaptureStartedAt);
    }
    if (name !== "get_window_state") {
      if (executionOptions?.suppressAutoPostcheck === true) return result;
      const payload = driverResultPayload(result);
      const declaredUnknown = (typeof payload?.["effect"] === "string" && payload["effect"] !== "confirmed")
        || isSelectionOnlyClick(name, payload)
        || (isRecord(payload?.["outcome"]) && payload["outcome"]["status"] === "unknown");
      return COMPUTER_POSTCHECK_ACTIONS.has(name) && (expected !== undefined || declaredUnknown)
        ? this.#postcheck(entry, name, arguments_, expected, result, signal, {
            preActionSnapshotId,
            isTextAction: isTextInput
          })
        : result;
    }

    const processId = arguments_["pid"];
    const windowId = arguments_["window_id"];
    if (typeof processId !== "number" || typeof windowId !== "number") return result;
    const payload = driverResultPayload(result);
    if (followup !== undefined && followup !== "automatic") {
      const screenshot = followup.screenshot;
      if (payload === undefined || failedActionObservation(payload, processId, windowId, screenshot !== undefined)) {
        markWindowObservationFailed(entry, { pid: processId, window_id: windowId });
        entry.snapshots.invalidate(processId, windowId);
        return errorToolResult("OBSERVATION_UNAVAILABLE", {});
      }
      markWindowObservationSucceeded(entry, processId, windowId);
      return this.#attachWindowScreenshot(entry, result, screenshot, signal, context);
    }
    if (payload === undefined || windowObservationMismatch(payload, processId, windowId)) {
      if (followup === undefined) markWindowObservationFailed(entry, { pid: processId, window_id: windowId });
      entry.snapshots.invalidate(processId, windowId);
      if (followup !== undefined) return errorToolResult("OBSERVATION_UNAVAILABLE", {});
      const screenLocked = await this.#readScreenLocked();
      const appControlDenied = isAppControlDenied(payload);
      const recovery = !screenLocked && !appControlDenied
        ? await this.#rediscoverWindow(entry, arguments_, signal)
        : undefined;
      const classified = classifyUnavailableObservation({
        data: payload,
        recovery,
        screenLocked,
        appControlDenied
      });
      return errorToolResult("OBSERVATION_UNAVAILABLE", {
        tool: name,
        reason: classified.reason,
        hint: classified.hint,
        ...(payload === undefined ? {} : { data: payload }),
        ...(recovery === undefined ? {} : { recovery }),
        ...(classified.reason === "window_not_on_screen"
          ? { next_call: { tool: "bring_to_front", args: { pid: processId, window_id: windowId } } }
          : {})
      });
    }
    if (
      payload["degraded"] === true
      || payload["frame_valid"] === false
      || failedScreenshotObservation(payload, wantsScreenshot)
      || isOffScreenWindowPayload(payload)
    ) {
      if (followup === undefined) markWindowObservationFailed(entry, { pid: processId, window_id: windowId });
      entry.snapshots.invalidate(processId, windowId);
      const screenLocked = followup === undefined ? await this.#readScreenLocked() : false;
      const appControlDenied = isAppControlDenied(payload);
      if (screenLocked) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", {
          tool: name,
          reason: "screen_locked",
          hint: SCREEN_LOCKED_HINT,
          data: payload
        });
      }
      if (appControlDenied) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", {
          tool: name,
          reason: "app_control_not_allowed",
          next_step: "check_permissions",
          hint: APP_CONTROL_DENIED_HINT,
          data: payload
        });
      }
      if (followup === undefined && isWindowIdentityFailure(payload)) {
        const recovery = await this.#rediscoverWindow(entry, arguments_, signal);
        const classified = classifyUnavailableObservation({
          data: payload,
          recovery,
          screenLocked: false,
          appControlDenied: false
        });
        return errorToolResult("OBSERVATION_UNAVAILABLE", {
          tool: name,
          reason: classified.reason,
          hint: classified.hint,
          data: payload,
          recovery,
          ...(classified.reason === "window_not_on_screen"
            ? { next_call: { tool: "bring_to_front", args: { pid: processId, window_id: windowId } } }
            : {})
        });
      }
      return withReturnedFailureHints(entry, name, arguments_, { ...result, isError: true });
    }
    if (followup === "automatic") {
      entry.snapshots.invalidate(processId, windowId);
      return result;
    }
    markWindowObservationSucceeded(entry, processId, windowId);
    return this.#registerWindowObservation(
      entry, result, { ...arguments_, pid: processId, window_id: windowId }, executionOptions?.retainWindowElements
    );
  }

  async #zoomWindow(
    entry: SessionEntry,
    connection: ComputerMcpConnection,
    args: Record<string, unknown>,
    signal: AbortSignal,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    const tools = entry.driverTools ?? [];
    if (!context.prepareWindowZoom || !driverProperty(tools, "get_window_state", "display_only")
      || !driverProperty(tools, "get_window_state", "max_image_dimension")) {
      return errorToolResult("COMPUTER_DRIVER_INCOMPATIBLE", { tool: "zoom" });
    }
    const source = entry.zooms.begin(args["window_id"] as number, args["pid"]);
    const missing = () => errorToolResult("screenshot_context_missing", {
      tool: "zoom", hint: "Read this exact window with include_screenshot:true before zooming."
    });
    if (!source) return missing();
    const assertCurrent = () => { signal.throwIfAborted(); this.#assertCurrent(entry); context.assertInputCurrent?.(); };
    assertCurrent();
    // Keep the full resolution PNG in the bounded managed capture path. The
    // task receives only a validated crop and no other window's tree.
    const captured = await this.#callManagedWindowScreenshot(entry, connection, {
      pid: source.pid, window_id: source.windowId, include_screenshot: true, include_accessibility_tree: false,
      display_only: true, max_image_dimension: 0
    }, signal, { assertInputCurrent: assertCurrent });
    assertCurrent();
    const png = captured.observationImage;
    const native = png && readPngDimensions(png);
    if (!png || !native || driverResultFailed(captured) || driverResultPayload(captured)?.["screenshot_frame_valid"] === false) {
      entry.zooms.forget(source.windowId);
      return errorToolResult("OBSERVATION_UNAVAILABLE", { tool: "zoom" });
    }
    const crop = zoomCrop(source, native, args);
    if (typeof crop === "string") {
      if (crop === "screenshot_context_missing") {
        entry.zooms.forget(source.windowId);
        return missing();
      }
      return errorToolResult(crop, { tool: "zoom", message: "Choose a nonempty region within the window screenshot." });
    }
    const image = await context.prepareWindowZoom(png, crop, assertCurrent);
    assertCurrent();
    if (!entry.zooms.finish(source, native, crop, image)) return missing();
    return jsonToolResult({ width: image.width, height: image.height, mime_type: image.mimeType, format: "jpeg" });
  }

  async #callManagedWindowScreenshot(
    entry: SessionEntry,
    connection: ComputerMcpConnection,
    arguments_: Record<string, unknown>,
    signal: AbortSignal,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    const screenshot = await this.#createSessionScreenshot(entry, "window.png");
    try {
      const prepared = prepareDriverArguments(entry, "get_window_state", {
        ...arguments_,
        screenshot_out_file: screenshot.path
      });
      signal.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      const original = await callDriverTool(
        connection,
        "get_window_state",
        prepared,
        signal,
        entry.driverTools?.find((tool) => tool.name === "get_window_state")?.outputSchema,
        true
      );
      const stale = staleToolResult(original);
      if (stale !== undefined) throw new StaleTransportError(stale);
      const payload = driverResultPayload(original);
      if (payload === undefined) return original;
      const { screenshot_file_path: reportedScreenshot, ...safePayload } = payload;
      const result = Object.hasOwn(payload, "screenshot_file_path")
        ? replaceJsonResultPayload(original, safePayload)
        : original;
      if (
        driverResultFailed(result)
        || payload["degraded"] === true
        || payload["frame_valid"] === false
        || failedScreenshotObservation(payload, true)
        || isOffScreenWindowPayload(payload)
      ) {
        return result;
      }
      const { pid, window_id: windowId } = arguments_;
      if (typeof pid === "number" && typeof windowId === "number" && windowObservationMismatch(payload, pid, windowId)) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", {});
      }
      return await this.#attachWindowScreenshot(
        entry,
        result,
        screenshot,
        signal,
        context,
        typeof reportedScreenshot !== "string",
        arguments_["include_accessibility_tree"] === false
      );
    } finally {
      await this.#releaseSessionScreenshot(entry, screenshot);
    }
  }

  async #callManagedDesktopScreenshot(
    entry: SessionEntry,
    connection: ComputerMcpConnection,
    arguments_: Record<string, unknown>,
    signal: AbortSignal,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    const schema = entry.driverTools?.find((tool) => tool.name === "get_desktop_state")?.inputSchema;
    const properties = isRecord(schema?.["properties"]) ? schema["properties"] : undefined;
    if (properties === undefined) {
      throw new ComputerToolProviderError("driver_incompatible", "get_desktop_state");
    }
    const supportsScreenshotOutFile = Object.hasOwn(properties, "screenshot_out_file")
      || schema?.["additionalProperties"] !== false;
    const screenshot = supportsScreenshotOutFile
      ? await this.#createSessionScreenshot(entry, "desktop.png")
      : undefined;
    try {
      const prepared = prepareDriverArguments(entry, "get_desktop_state", {
        ...arguments_,
        ...(screenshot === undefined ? {} : { screenshot_out_file: screenshot.path })
      });
      signal.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      const original = await callDriverTool(
        connection,
        "get_desktop_state",
        prepared,
        signal,
        entry.driverTools?.find((tool) => tool.name === "get_desktop_state")?.outputSchema,
        true
      );
      const stale = staleToolResult(original);
      if (stale !== undefined) throw new StaleTransportError(stale);
      const payload = driverResultPayload(original);
      if (payload === undefined) return original;
      const { screenshot_file_path: reportedScreenshot, ...safePayload } = payload;
      const result = Object.hasOwn(payload, "screenshot_file_path")
        ? replaceJsonResultPayload(original, safePayload)
        : original;
      if (
        driverResultFailed(result)
        || payload["degraded"] === true
        || payload["frame_valid"] === false
        || failedScreenshotObservation(payload, true)
      ) {
        return result;
      }
      return await this.#attachWindowScreenshot(
        entry,
        result,
        screenshot,
        signal,
        context,
        typeof reportedScreenshot !== "string"
      );
    } finally {
      if (screenshot !== undefined) await this.#releaseSessionScreenshot(entry, screenshot);
    }
  }

  #finalizeDesktopObservation(
    entry: SessionEntry,
    result: ComputerToolCallResult,
    captureStartedAt?: number
  ): ComputerToolCallResult {
    const payload = driverResultPayload(result);
    if (
      payload === undefined
      || driverResultFailed(result)
      || payload["degraded"] === true
      || payload["frame_valid"] === false
      || failedScreenshotObservation(payload, true)
      || (Object.hasOwn(payload, "capture_id") && (typeof payload["capture_id"] !== "string" || payload["capture_id"].trim() === ""))
    ) {
      entry.desktopCaptures.invalidate("primary");
      return errorToolResult("OBSERVATION_UNAVAILABLE", { tool: "get_desktop_state" });
    }
    const pngDimensions = result.observationImage === undefined ? undefined : readPngDimensions(result.observationImage);
    const dimensions = resolveDesktopCaptureDimensions(payload, pngDimensions);
    const driverCaptureId = typeof payload["capture_id"] === "string" && payload["capture_id"].trim() !== ""
      ? payload["capture_id"].trim()
      : undefined;
    const record = entry.desktopCaptures.record({
      driverCaptureId,
      displayId: "primary",
      ...(captureStartedAt === undefined ? {} : { captureStartedAt }),
      frameWidth: dimensions.frameWidth,
      frameHeight: dimensions.frameHeight,
      coordinateWidth: dimensions.coordinateWidth,
      coordinateHeight: dimensions.coordinateHeight,
      ...(dimensions.scaleFactor === undefined ? {} : { scaleFactor: dimensions.scaleFactor })
    });
    const stampedPayload: Record<string, unknown> = {
      ...payload,
      capture_id: record.captureId,
      display_id: "primary"
    };
    const updated = replaceJsonResultPayload(result, stampedPayload);
    return result.observationImage === undefined
      ? updated
      : { ...updated, observationImage: result.observationImage };
  }

  async #attachWindowScreenshot(
    entry: SessionEntry,
    result: ComputerToolCallResult,
    screenshot: ManagedWindowScreenshot | undefined,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext,
    allowMissing = false,
    requireImage = false
  ): Promise<ComputerToolCallResult> {
    const assertCurrent = () => {
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
    };
    assertCurrent();
    if (screenshot === undefined) return result;
    const png = await readManagedWindowScreenshot(screenshot, allowMissing).catch(error => {
      if (!requireImage) throw error;
      return undefined;
    });
    assertCurrent();
    if (png === undefined) {
      return requireImage ? errorToolResult("OBSERVATION_UNAVAILABLE", { reason: "missing_screenshot" }) : result;
    }
    if (context.prepareObservationImage === undefined) return { ...result, observationImage: png };
    await context.prepareObservationImage(png, assertCurrent);
    assertCurrent();
    return result;
  }

  #registerWindowObservation(
    entry: SessionEntry,
    result: ComputerToolCallResult,
    args: WindowObservationArguments,
    retainElements = false
  ): ComputerToolCallResult {
    if (!entry.driverTools?.some(tool => tool.name === "zoom") && wantsWindowScreenshot(args)) {
      entry.zooms.remember(args.pid, args.window_id, driverResultPayload(result) ?? {});
    }
    if (args["include_accessibility_tree"] === false) {
      entry.snapshots.invalidate(args.pid, args.window_id);
      return result;
    }
    const driverSnapshotId = readDriverSnapshotId(result);
    const snapshotId = entry.snapshots.record(args.pid, args.window_id, driverSnapshotId, windowObservationScope(args));
    if (driverSnapshotId !== undefined) entry.snapshots.registerAlias(snapshotId, driverSnapshotId);
    return stampSnapshotId(result, snapshotId, entry.snapshots, this.#checkSecureInputTarget !== undefined, retainElements);
  }

  async #observeWindowOnce(
    entry: SessionEntry,
    arguments_: WindowObservationArguments,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext,
    reconnect = false
  ): Promise<{
    readonly observation: Record<string, unknown>;
    readonly observationImage?: Uint8Array;
  }> {
    invalidateWindowObservation(entry, arguments_);
    const readSignal = AbortSignal.any([anySignal(entry.abort.signal, signal), AbortSignal.timeout(this.#requestTimeoutMs)]);
    let screenshot: ManagedWindowScreenshot | undefined;
    let observed: ComputerToolCallResult | undefined;
    let needsReconnect = reconnect;
    try {
      readSignal.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      if (needsReconnect) {
        await this.#replaceDriverConnection(entry, readSignal);
        needsReconnect = false;
      }
      if (arguments_["include_screenshot"] === true) {
        screenshot = await this.#createSessionScreenshot(entry, "window.png");
      }
      const readArgs = { ...arguments_, ...(screenshot === undefined ? {} : { screenshot_out_file: screenshot.path }) };
      observed = await this.#callPublicTool(
        entry,
        "get_window_state",
        readArgs,
        readSignal,
        context,
        screenshot === undefined ? {} : { screenshot }
      );
    } catch {
      if (needsReconnect && !entry.closed) this.#retireSessionEntry(entry);
      if (signal?.aborted === true) throw abortError();
    } finally {
      if (screenshot !== undefined) await this.#releaseSessionScreenshot(entry, screenshot);
    }
    try {
      readSignal.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
    } catch {
      observed = undefined;
    }
    if (signal?.aborted === true) throw abortError();
    const state = observed === undefined || observed.isError === true
      ? undefined
      : driverResultPayload(this.#registerWindowObservation(entry, observed, arguments_));
    const snapshotId = state?.["snapshot_id"];
    const data = state === undefined ? undefined : { ...state };
    if (data !== undefined && screenshot !== undefined) delete data["screenshot_file_path"];
    const visual = arguments_["include_accessibility_tree"] === false && screenshot !== undefined;
    if (data !== undefined && (visual || typeof snapshotId === "string")) {
      markWindowObservationSucceeded(entry, arguments_.pid, arguments_.window_id);
      return {
        observation: { ok: true, tool: "get_window_state", ...(visual ? {} : { snapshot_id: snapshotId }), data },
        ...(observed?.observationImage === undefined ? {} : { observationImage: observed.observationImage })
      };
    }
    markWindowObservationFailed(entry, arguments_);
    return {
      observation: {
        ok: false,
        tool: "get_window_state",
        errorCode: "OBSERVATION_UNAVAILABLE",
        next_step: "get_window_state"
      }
    };
  }

  async #observeAfterAction(
    entry: SessionEntry,
    arguments_: WindowObservationArguments,
    result: ComputerToolCallResult,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext,
    reconnect = false
  ): Promise<ComputerToolCallResult> {
    const { observation, observationImage: image } = await this.#observeWindowOnce(
      entry,
      arguments_,
      signal,
      context,
      reconnect
    );
    const raw: Record<string, unknown> = driverResultPayload(result) ?? { result: result.toolResult ?? result.content ?? null };
    const payload = observation["ok"] === true
      ? adviseAttachedRead(raw, arguments_["include_accessibility_tree"] === false ? "screenshot" : "observation")
      : raw;
    return {
      ...jsonToolResult({ ...payload, outcome: payload["outcome"] ?? computerOutcome("action", payload), observation }),
      isError: result.isError === true,
      ...(image === undefined ? {} : { observationImage: image })
    };
  }

  async #postcheck(
    entry: SessionEntry,
    name: ComputerPublicToolName,
    arguments_: Record<string, unknown>,
    expected: unknown,
    result: ComputerToolCallResult,
    signal?: AbortSignal,
    carryOptions?: {
      readonly preActionSnapshotId?: string;
      readonly isTextAction?: boolean;
    }
  ): Promise<ComputerToolCallResult> {
    if ((name !== "run_steps" && !COMPUTER_POSTCHECK_ACTIONS.has(name)) || signal?.aborted === true) return result;
    const pid = arguments_["pid"];
    const window = arguments_["window_id"];
    const tool = typeof pid !== "number" || typeof window !== "number"
      ? "list_windows"
      : expected === undefined
        ? "get_window_state"
        : "verify_state";
    const preActionSnapshotId = carryOptions?.preActionSnapshotId;
    const preActionDriverSnapshotId = preActionSnapshotId === undefined
      ? undefined
      : entry.snapshots.reference(preActionSnapshotId)?.driverSnapshotId;
    const scope = typeof pid === "number" && typeof window === "number"
      ? entry.snapshots.observationScope(pid, window)
      : undefined;
    const readArgs: Record<string, unknown> = tool === "list_windows"
      ? { ...(typeof pid === "number" ? { pid } : {}) }
      : {
          ...(expected === undefined ? scope : {}),
          pid,
          window_id: window,
          include_screenshot: false,
          ...(expected === undefined
            ? (preActionDriverSnapshotId === undefined ? {} : { since: preActionDriverSnapshotId })
            : { expect: expected, timeout_ms: 1_500, stable_samples: 2 })
        };
    let checked: ComputerToolCallResult;
    let reader: SessionEntry | undefined;
    try {
      signal?.throwIfAborted();
      reader = entry.closed ? this.#requireSession(await this.openSession(entry.fence.sessionId, signal)) : entry;
      invalidateWindowObservation(reader, readArgs);
      checked = await controlledPromise(
        this.#callPublicTool(
          reader,
          tool,
          readArgs,
          AbortSignal.any([reader.abort.signal, ...(signal === undefined ? [] : [signal]), AbortSignal.timeout(2_000)]),
          {},
          "automatic"
        ),
        2_000,
        signal
      );
      invalidateWindowObservation(reader, readArgs);
    } catch (error) {
      if (isAbortError(error) && signal !== undefined && Boolean(signal.aborted)) throw error;
      checked = errorToolResult("POSTCHECK_UNAVAILABLE", {});
    }
    const payload = driverResultPayload(result) ?? {};
    const rawData: Record<string, unknown> = driverResultPayload(checked) ?? {};
    let data: Record<string, unknown> = rawData;
    let reusableSnapshot = false;
    let carriedSnapshotId: string | undefined;

    if (tool === "get_window_state" && checked.isError !== true) {
      const postcheckDriverSnapshotId = readDriverSnapshotId(checked);
      const { snapshot_id: _snapshotId, elements: _elements, ...sanitized } = rawData;
      data = sanitized;
      if (
        reader !== undefined
        && carryOptions?.isTextAction !== true
        && preActionSnapshotId !== undefined
        && typeof pid === "number"
        && typeof window === "number"
        && isReusablePostcheckState(rawData)
        && reader.snapshots.carryForward(preActionSnapshotId, pid, window, postcheckDriverSnapshotId)
      ) {
        reusableSnapshot = true;
        carriedSnapshotId = preActionSnapshotId;
      }
    }

    const checkOutcome = checked.isError === true && data["status"] !== "unsatisfied"
      ? { status: "unknown", next_step: "fresh_state" } as const
      : computerOutcome("verify_state", data);
    const outcome = expected !== undefined
      && !(result.isError === true && outcomeUnknown(payload))
      && !(typeof payload["remaining_chars"] === "number" && payload["remaining_chars"] > 0)
      ? checkOutcome
      : (isRecord(payload["outcome"])
        ? (payload["outcome"] as { status: "confirmed" | "unknown" | "failed"; next_step: "verify_state" | "fresh_state" | "done" })
        : computerOutcome(name, payload));

    const postcheckRecord: Record<string, unknown> = reusableSnapshot && carriedSnapshotId !== undefined
      ? {
          ok: true,
          tool,
          data,
          snapshot_id: carriedSnapshotId,
          reusable_snapshot: true,
          ...(rawData["since_status"] === "no_change" ? { no_visible_change: true } : {}),
          hint: "Element indices are unchanged; this snapshot_id remains usable for non-text actions. Call get_window_state before sending text to an element."
        }
      : {
          ok: checked.isError !== true,
          tool,
          data,
          reusable_snapshot: false,
          next_step: "get_window_state",
          ...(tool === "get_window_state" && checked.isError !== true
            ? {
                hint: "Post-action evidence only; snapshot_id is omitted because this read is not reusable for element actions. Pass observe:{} on the action or call get_window_state for fresh element tokens."
              }
            : {})
        };

    const final = jsonToolResult({
      ...(reusableSnapshot ? adviseAttachedRead(payload, "postcheck") : payload),
      ...(expected !== undefined && result.isError !== true ? verificationFailure(outcome.status) : {}),
      outcome,
      postcheck: postcheckRecord
    });
    return {
      ...final,
      isError: result.isError === true || (expected !== undefined && outcome.status !== "confirmed")
    };
  }

  async #locateStepElement(
    entry: SessionEntry,
    locator: ElementLocator,
    target: { pid: number; window_id: number },
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext
  ): Promise<{ target: Record<string, unknown> } | { error: ComputerToolCallResult }> {
    const deadline = Date.now() + 3_000;
    for (;;) {
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      const read = await this.#callPublicTool(
        entry, "get_window_state", { ...target, include_screenshot: false }, signal, context,
        undefined, { retainWindowElements: true }
      );
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      const payload = driverResultPayload(read);
      if (driverResultFailed(read)) {
        const code = payload?.["errorCode"];
        return { error: errorToolResult(typeof code === "string" ? code : "OBSERVATION_UNAVAILABLE", {
          message: "The target window could not be read for this step.", candidates: []
        }) };
      }
      const snapshot = payload?.["snapshot_id"];
      if (typeof snapshot !== "string" || !entry.snapshots.validate(snapshot, target.pid, target.window_id).ok) {
        return { error: errorToolResult("STALE_SNAPSHOT", { message: "No fresh snapshot of this window is available." }) };
      }
      const elements = payload?.["elements"];
      const hit = selectBatchElement(Array.isArray(elements) ? elements : [], locator);
      if (hit?.ok) return { target: { ...hit.target, snapshot_id: snapshot } };
      if (hit) return { error: errorToolResult("INVALID_ARGS", { message: hit.message, candidates: hit.candidates }) };
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { error: errorToolResult("ELEMENT_NOT_FOUND", {
          message: "No matching element appeared within three seconds. Inspect get_window_state before retrying.", candidates: []
        }) };
      }
      await replayDelay(Math.min(150, remaining), signal);
    }
  }

  async #runSteps(
    entry: SessionEntry,
    arguments_: Record<string, unknown>,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    let pid = arguments_["pid"];
    let windowId = arguments_["window_id"];
    const app = arguments_["app"];
    const title = arguments_["window"];
    if (typeof app === "string") {
      if (pid !== undefined || windowId !== undefined || !app.trim() || (typeof title === "string" && !title.trim())) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps", message: "Select one app and optional title, or pass pid and window_id."
        });
      }
      signal?.throwIfAborted();
      context.assertInputCurrent?.();
      const list = await this.#callPublicTool(entry, "list_windows", {}, signal, context);
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      if (driverResultFailed(list)) return list;
      const windows = driverResultPayload(list)?.["windows"];
      if (!Array.isArray(windows)) {
        return errorToolResult("COMPUTER_DRIVER_ERROR", { tool: "run_steps", message: "No window list was returned." });
      }
      const match = selectBatchWindow(windows, app, typeof title === "string" ? title : undefined);
      if (!match.ok) {
        return errorToolResult("INVALID_ARGS", { tool: "run_steps", message: match.message, candidates: match.candidates });
      }
      pid = match.target.pid;
      windowId = match.target.window_id;
    }
    if ((app === undefined && title !== undefined) || typeof pid !== "number" || typeof windowId !== "number") {
      return errorToolResult("INVALID_ARGS", {
        tool: "run_steps", message: "Provide pid and window_id, or an app and optional window title."
      });
    }
    const rawSteps = arguments_["steps"] as readonly Record<string, unknown>[];
    const delayMs = typeof arguments_["delay_ms"] === "number" ? arguments_["delay_ms"] : 0;
    const observe = arguments_["observe"];
    const topSession = typeof arguments_["session"] === "string" ? arguments_["session"] : undefined;
    const topSessionGoal = typeof arguments_["session_goal"] === "string" ? arguments_["session_goal"] : undefined;

    if (entry.enforceAllowedPids && !entry.allowedPids.has(pid)) {
      return errorToolResult("PID_NOT_ALLOWED", {
        tool: "run_steps",
        pid,
        hint: "Discover target processes with list_windows, list_apps, or launch_app before acting on them."
      });
    }

    const preparedSteps: Array<{
      readonly tool: RunStepsAllowedToolName;
      readonly args: Record<string, unknown>;
      readonly locator?: ElementLocator;
    }> = [];
    for (let index = 0; index < rawSteps.length; index += 1) {
      const step = rawSteps[index]!;
      const stepTool = step["tool"];
      if (typeof stepTool !== "string" || !RUN_STEPS_ALLOWED_SET.has(stepTool)) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          message: `Unsupported step tool ${String(stepTool)}.`
        });
      }
      const allowedTool = stepTool as RunStepsAllowedToolName;
      const stepRawArgs = step["args"] === undefined ? {} : step["args"];
      if (!isRecord(stepRawArgs)) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: "Step args must be an object."
        });
      }
      if (stepRawArgs["target"] !== undefined || stepRawArgs["capture_id"] !== undefined) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: "run_steps only executes window-scoped actions and cannot specify target or capture_id."
        });
      }
      if (stepRawArgs["observe"] !== undefined) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: "Specify observe on run_steps itself rather than on individual steps."
        });
      }
      if (stepRawArgs["postcondition"] !== undefined) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: "Per-step postcondition is not supported inside run_steps; use top-level observe or verify_state."
        });
      }
      if (stepRawArgs["pid"] !== undefined && stepRawArgs["pid"] !== pid) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: "Step pid must match run_steps top-level pid."
        });
      }
      if (stepRawArgs["window_id"] !== undefined && stepRawArgs["window_id"] !== windowId) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: "Step window_id must match run_steps top-level window_id."
        });
      }

      const split = splitLocator(allowedTool, stepRawArgs);
      if ("message" in split) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps", step: index, step_tool: allowedTool, message: split.message
        });
      }
      const mergedRaw: Record<string, unknown> = {
        ...split.args,
        pid,
        window_id: windowId,
        ...(topSession !== undefined && stepRawArgs["session"] === undefined ? { session: topSession } : {}),
        ...(index === 0 && topSessionGoal !== undefined && stepRawArgs["session_goal"] === undefined
          ? { session_goal: topSessionGoal }
          : {})
      };
      let normalizedStepArgs: Record<string, unknown>;
      try {
        normalizedStepArgs = normalizeComputerToolArguments(allowedTool, mergedRaw, split.locator !== undefined);
      } catch (error) {
        if (error instanceof ComputerToolArgumentError) {
          return errorToolResult("INVALID_ARGS", {
            tool: "run_steps",
            step: index,
            step_tool: allowedTool,
            ...(error.field === undefined ? {} : { field: error.field }),
            message: "Step arguments do not match the selected tool schema."
          });
        }
        throw error;
      }

      const targetError = split.locator ? undefined : computerPointerTargetError(allowedTool, normalizedStepArgs);
      if (targetError !== undefined) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: targetError
        });
      }
      if (batchClicks.has(allowedTool) && !split.locator && normalizedStepArgs["element_index"] === undefined
        && normalizedStepArgs["element_token"] === undefined
        && (normalizedStepArgs["x"] === undefined || normalizedStepArgs["y"] === undefined)) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps", step: index, step_tool: allowedTool, message: "Specify a point or a target element."
        });
      }
      const scrollError = scrollCoordinateError(allowedTool, normalizedStepArgs);
      if (scrollError !== undefined) {
        return errorToolResult("INVALID_ARGS", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          message: scrollError
        });
      }
      const blockedChord = blockedSessionHotkey(allowedTool, normalizedStepArgs);
      if (blockedChord !== undefined) {
        return errorToolResult("HOTKEY_BLOCKED", {
          tool: "run_steps",
          step: index,
          step_tool: allowedTool,
          chord: blockedChord,
          reason: "session_hotkey_blocked",
          message: `The shortcut ${blockedChord} locks, logs out, or powers down this computer. Joko does not dispatch session-level shortcuts.`
        });
      }
      preparedSteps.push({ tool: allowedTool, args: normalizedStepArgs, ...(split.locator ? { locator: split.locator } : {}) });
    }

    let preBatchSnapshotId = entry.snapshots.latestSnapshotId(pid, windowId);
    const stepResults: Array<Record<string, unknown>> = [];
    const unverifiedSteps: number[] = [];
    let windowStepDelivered = false;
    let failedStepIndex: number | undefined;
    let failureErrorCode: string | undefined;
    let failureData: Record<string, unknown> | undefined;
    let outcomeUnknownError = false;

    for (let index = 0; index < preparedSteps.length; index += 1) {
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();

      const step = preparedSteps[index]!;
      const textEntry = isTextEntryStep(step.tool, step.args, this.#runtime.platformSummary().platform === "win32");
      const targetsElement = step.args["element_index"] !== undefined || step.args["element_token"] !== undefined;

      if (windowStepDelivered && textEntry && targetsElement) {
        const staleData: Record<string, unknown> = {
          tool: step.tool,
          step: index,
          reason: "after_window_step",
          message:
            "Window state changed earlier in run_steps. Call get_window_state and use a fresh element token before sending text to this element."
        };
        stepResults.push({
          step: index,
          tool: step.tool,
          ok: false,
          errorCode: "STALE_SNAPSHOT",
          data: staleData
        });
        failedStepIndex = index;
        failureErrorCode = "STALE_SNAPSHOT";
        failureData = staleData;
        break;
      }

      let stepArgs = step.args;
      let lookupError: ComputerToolCallResult | undefined;
      if (step.locator) {
        // A fresh lookup supersedes every pre-batch index. Never revive that
        // earlier snapshot via the automatic postcheck.
        preBatchSnapshotId = undefined;
        const located = await this.#locateStepElement(entry, step.locator, { pid, window_id: windowId }, signal, context);
        if ("error" in located) lookupError = located.error;
        else stepArgs = { ...stepArgs, ...located.target };
      }
      if (preparedSteps[index + 1]?.locator && batchClicks.has(step.tool) && stepArgs["post_action_wait"] === undefined) {
        stepArgs = { ...stepArgs, post_action_wait: "none" };
      }
      const stepResult = lookupError ?? await this.#callPublicTool(
        entry,
        step.tool,
        stepArgs,
        signal,
        context,
        undefined,
        { suppressAutoPostcheck: true }
      );
      const payload = driverResultPayload(stepResult) ?? {};
      const effect = payload["effect"];
      const remainingChars = step.tool === "type_text"
        && typeof payload["remaining_chars"] === "number"
        && payload["remaining_chars"] > 0;
      const explicitErrorCode = typeof payload["errorCode"] === "string"
        ? payload["errorCode"]
        : isRecord(payload["error"]) && typeof payload["error"]["code"] === "string"
          ? payload["error"]["code"]
          : undefined;
      const hardFailure = stepResult.isError === true
        || payload["ok"] === false
        || effect === "refused"
        || effect === "partial"
        || effect === "noop"
        || explicitErrorCode === "ACTION_OUTCOME_UNKNOWN"
        || remainingChars;

      if (hardFailure) {
        const resolvedCode = explicitErrorCode
          ?? (remainingChars
            ? "type_text_incomplete"
            : typeof payload["code"] === "string"
              ? payload["code"]
              : "COMPUTER_DRIVER_ERROR");
        stepResults.push({
          step: index,
          tool: step.tool,
          ok: false,
          errorCode: resolvedCode,
          data: payload
        });
        failedStepIndex = index;
        failureErrorCode = resolvedCode;
        failureData = isRecord(payload["data"]) ? payload["data"] : payload;
        outcomeUnknownError = outcomeUnknown(payload) || remainingChars || unverifiedSteps.length > 0;
        break;
      }

      const deliveredUnverified = (typeof effect === "string" && effect !== "confirmed")
        || isSelectionOnlyClick(step.tool, payload)
        || (isRecord(payload["outcome"]) && payload["outcome"]["status"] === "unknown");

      if (deliveredUnverified) {
        unverifiedSteps.push(index);
        stepResults.push({
          step: index,
          tool: step.tool,
          ok: true,
          unverified: true,
          outcome: { status: "unknown", next_step: "verify_state" },
          data: withoutStepAdvice(payload)
        });
      } else {
        stepResults.push({
          step: index,
          tool: step.tool,
          ok: true,
          outcome: { status: "confirmed", next_step: "done" },
          data: payload
        });
      }

      if (!textEntry) windowStepDelivered = true;
      if (delayMs > 0 && index < preparedSteps.length - 1) {
        await replayDelay(delayMs, signal);
      }
    }

    const completedSteps = failedStepIndex === undefined ? preparedSteps.length : failedStepIndex;
    const canReadBack = signal?.aborted !== true && (completedSteps > 0 || outcomeUnknownError);
    let observation: Record<string, unknown> | undefined;
    let observationImage: Uint8Array | undefined;
    let postcheck: unknown;

    if (isRecord(observe) && canReadBack && (failedStepIndex === undefined || outcomeUnknownError)) {
      const readArgs: WindowObservationArguments = {
        ...entry.snapshots.observationScope(pid, windowId),
        ...observe,
        pid,
        window_id: windowId,
        include_screenshot: observe["include_screenshot"] === true
      };
      const observed = await this.#observeWindowOnce(entry, readArgs, signal, context);
      observation = observed.observation;
      observationImage = observed.observationImage;
    } else if (observe === undefined && canReadBack && (unverifiedSteps.length > 0 || outcomeUnknownError)) {
      const baseOutcome = failedStepIndex === undefined
        ? { status: "unknown" as const, next_step: "verify_state" as const }
        : { status: "unknown" as const, next_step: "fresh_state" as const };
      const checked = await this.#postcheck(
        entry,
        "run_steps",
        { pid, window_id: windowId },
        undefined,
        jsonToolResult({ ok: failedStepIndex === undefined, outcome: baseOutcome }),
        signal,
        {
          preActionSnapshotId: windowStepDelivered ? preBatchSnapshotId : undefined,
          isTextAction: !windowStepDelivered
        }
      );
      postcheck = driverResultPayload(checked)?.["postcheck"];
    }

    if (failedStepIndex === undefined) {
      const batchOutcome = unverifiedSteps.length > 0
        ? { status: "unknown" as const, next_step: "verify_state" as const }
        : { status: "confirmed" as const, next_step: "done" as const };
      const summary = {
        pid,
        window_id: windowId,
        attempted: stepResults.length,
        succeeded: completedSteps,
        completed_steps: completedSteps,
        failed: 0,
        ...(unverifiedSteps.length > 0
          ? {
              unverified_steps: unverifiedSteps,
              hint: "Every step was delivered; the listed steps have no confirmed effect. Check the observation or postcheck before continuing, and do not resend a step blindly."
            }
          : {}),
        steps: stepResults
      };
      return {
        ...jsonToolResult({
          ok: true,
          tool: "run_steps",
          outcome: batchOutcome,
          ...summary,
          data: summary,
          ...(observation === undefined ? {} : { observation }),
          ...(postcheck === undefined ? {} : { postcheck })
        }),
        ...(observationImage === undefined ? {} : { observationImage })
      };
    }

    const errorCode = failureErrorCode ?? "COMPUTER_DRIVER_ERROR";
    const batchOutcome = {
      status: outcomeUnknownError ? ("unknown" as const) : ("failed" as const),
      next_step: "fresh_state" as const
    };
    const summary = {
      pid,
      window_id: windowId,
      attempted: stepResults.length,
      succeeded: completedSteps,
      completed_steps: completedSteps,
      failed: 1,
      failed_step: failedStepIndex,
      stopped_at_step: failedStepIndex,
      ...(unverifiedSteps.length > 0 ? { unverified_steps: unverifiedSteps } : {}),
      ...(outcomeUnknownError ? { outcome_unknown: true, next_step: "fresh_state" } : {}),
      steps: stepResults
    };
    return {
      ...jsonToolResult({
        ok: false,
        tool: "run_steps",
        errorCode,
        error: {
          code: errorCode,
          ...(isRecord(failureData) && typeof failureData["message"] === "string"
            ? { message: failureData["message"] }
            : {})
        },
        outcome: batchOutcome,
        ...summary,
        data: {
          ...summary,
          ...(isRecord(failureData) ? failureData : {})
        },
        ...(observation === undefined ? {} : { observation }),
        ...(postcheck === undefined ? {} : { postcheck })
      }),
      isError: true,
      ...(observationImage === undefined ? {} : { observationImage })
    };
  }

  async #recoverLaunch(
    entry: SessionEntry,
    args: Record<string, unknown> & { name: string },
    refusal: ComputerToolCallResult,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    const { connection, transportEpoch, driverTools } = entry;
    const operationSignal = anySignal(entry.abort.signal, signal);
    const assertCurrent = () => {
      operationSignal.throwIfAborted();
      this.#assertCurrent(entry);
      if (connection !== entry.connection || transportEpoch !== entry.transportEpoch) {
        throw new ComputerToolProviderError("stale_session");
      }
      context.assertInputCurrent?.();
    };
    // These private reads cannot grant control of every PID in the catalog.
    const read = async (tool: "list_apps" | "list_windows") => {
      assertCurrent();
      const descriptor = driverTools?.find(item => item.name === tool);
      if (!descriptor) return;
      const bounded = AbortSignal.any([operationSignal, AbortSignal.timeout(5_000)]);
      const result = await withSignal(callDriverTool(
        connection, tool, prepareDriverArguments(entry, tool, {}), bounded, descriptor.outputSchema
      ), bounded).catch(() => undefined);
      assertCurrent();
      if (!result || driverResultFailed(result)) return;
      const payload = driverResultPayload(result);
      if (!payload || tool === "list_apps") return payload;
      const enriched = await withSignal(this.#runtime.enrichWindows(payload, {}, { signal: bounded }), bounded)
        .catch(() => undefined);
      assertCurrent();
      return enriched;
    };

    assertCurrent();
    if (await this.#readScreenLocked()) return refusal;
    const installed = await read("list_apps");
    if (await this.#readScreenLocked()) return refusal;
    assertCurrent();
    const data = refusal.structuredContent?.["data"];
    const originalError = {
      code: refusal.structuredContent?.["errorCode"],
      message: isRecord(data) ? data["message"] : undefined
    };
    const apps = installed?.["apps"];
    const installedDiscovery = { tool: "list_apps", ok: Array.isArray(apps) };
    const bundle = uniqueInstalledBundle(args.name, apps);
    if (bundle && driverTools && driverProperty(driverTools, "launch_app", "bundle_id")) {
      const result = await this.#callPublicTool(entry, "launch_app", { ...args, bundle_id: bundle }, signal,
        { ...context, assertInputCurrent: assertCurrent });
      if (!driverResultFailed(result)) assertCurrent();
      return replaceJsonResultPayload(result, {
        ...driverResultPayload(result),
        recovery: {
          resolved_bundle_id: bundle, discovery: installedDiscovery,
          ...(driverResultFailed(result) ? { original_error: originalError, retry_exhausted: true } : {})
        }
      });
    }

    let discovery: ReturnType<typeof compactWindowDiscovery> | undefined;
    if (canLocateRunningApp(args) && (!driverTools?.some(tool => tool.name === "list_apps") || Array.isArray(apps))) {
      const windows = (await read("list_windows"))?.["windows"];
      const matched = matchingAppWindows(args.name, windows);
      discovery = compactWindowDiscovery({ ok: Array.isArray(windows), data: { windows: matched } });
      // Decide uniqueness over all candidates before truncating the public summary.
      const pids = new Set(matched.map(window => window["pid"]));
      if (pids.size === 1) {
        const located = { pid: matched[0]!["pid"], windows: discovery.data?.windows };
        assertCurrent();
        recordDiscoveredPids(entry, "launch_app", located);
        return jsonToolResult({
          ok: true, tool: "launch_app", ...located, located: true, launched: false, source: "running_windows",
          recovery: { original_error: originalError, discovery }
        });
      }
    }
    return replaceJsonResultPayload(refusal, {
      ...driverResultPayload(refusal),
      recovery: { installed_discovery: installedDiscovery, discovery, next_step: "choose_application", target_selected: false }
    });
  }

  async #readScreenLocked(): Promise<boolean> {
    if (this.#isScreenLocked === undefined) return false;
    try {
      return (await this.#isScreenLocked()) === true;
    } catch {
      return false;
    }
  }

  async #rediscoverWindow(
    entry: SessionEntry,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined
  ): Promise<ComputerWindowRediscovery> {
    const pid = typeof arguments_["pid"] === "number" ? arguments_["pid"] : undefined;
    const windowId = typeof arguments_["window_id"] === "number" ? arguments_["window_id"] : undefined;
    const bundleId = typeof arguments_["bundle_id"] === "string" && arguments_["bundle_id"].trim().length > 0
      ? arguments_["bundle_id"].trim()
      : undefined;
    const title = typeof arguments_["title"] === "string" && arguments_["title"].trim().length > 0
      ? arguments_["title"].trim()
      : undefined;
    if (pid !== undefined && windowId !== undefined) {
      entry.snapshots.invalidate(pid, windowId);
    }
    const requestedTarget: ComputerWindowRediscovery["requested_target"] = {
      ...(pid === undefined ? {} : { pid }),
      ...(windowId === undefined ? {} : { window_id: windowId }),
      ...(bundleId === undefined ? {} : { bundle_id: bundleId }),
      ...(title === undefined ? {} : { title })
    };
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error("Window rediscovery timed out.")), 5_000);
    const onParentAbort = () => timeoutController.abort(signal?.reason);
    signal?.addEventListener("abort", onParentAbort, { once: true });
    if (signal?.aborted) onParentAbort();
    try {
      const hasListWindows = entry.driverTools?.some((tool) => tool.name === "list_windows") === true;
      if (!hasListWindows || entry.connection === undefined || entry.closed) {
        const discovery = compactWindowDiscovery({
          ok: false,
          error: { code: "RECOVERY_UNAVAILABLE", message: "list_windows is unavailable for window rediscovery." }
        });
        return {
          requested_target: requestedTarget,
          discovery,
          candidates: [],
          target_selected: false,
          next_step: "get_window_state"
        };
      }
      const prepared = prepareDriverArguments(entry, "list_windows", {});
      const raw = await callDriverTool(entry.connection, "list_windows", prepared, timeoutController.signal);
      const payload = driverResultPayload(raw);
      const ok = !driverResultFailed(raw) && payload !== undefined && Array.isArray(payload["windows"]);
      const discovery = compactWindowDiscovery(
        ok
          ? { ok: true, data: payload }
          : { ok: false, error: { code: "RECOVERY_FAILED", message: "list_windows did not return a valid window list." } }
      );
      const candidates = discovery.ok && discovery.data
        ? matchRediscoveryCandidates(discovery.data.windows, requestedTarget)
        : [];
      return {
        requested_target: requestedTarget,
        discovery,
        candidates,
        target_selected: false,
        next_step: "get_window_state"
      };
    } catch (error) {
      const discovery = compactWindowDiscovery({
        ok: false,
        error: {
          code: timeoutController.signal.aborted
            ? (signal?.aborted ? "REQUEST_CANCELLED" : "RECOVERY_TIMEOUT")
            : "RECOVERY_FAILED",
          message: error instanceof Error ? error.message : String(error)
        }
      });
      return {
        requested_target: requestedTarget,
        discovery,
        candidates: [],
        target_selected: false,
        next_step: "get_window_state"
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  /** A failed bootstrap owns no driver session and cannot authorize later actions. */
  async listWindowsAfterStartupTimeout(
    error: ComputerToolProviderError,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    assertCurrent: () => void
  ): Promise<ComputerToolCallResult> {
    if (error.code !== "connect_failed" || !(error.underlying instanceof ComputerDeadlineError)
      || this.#catalogMode !== "public" || this.#runtime.platformSummary().platform !== "win32") throw error;
    signal.throwIfAborted();
    assertCurrent();
    const normalized = normalizeComputerToolArguments("list_windows", cloneToolArguments(args, this.#maximumArgumentBytes));
    const result = await this.#fallbackAfterFailure("list_windows", normalized, error, signal);
    signal.throwIfAborted();
    assertCurrent();
    if (result === undefined) throw error;
    return result;
  }

  async #fallbackAfterFailure(
    name: ComputerPublicToolName,
    arguments_: Readonly<Record<string, unknown>>,
    error: unknown,
    signal: AbortSignal | undefined,
    tools: readonly ComputerToolDescriptor[] = []
  ): Promise<ComputerToolCallResult | undefined> {
    if (error instanceof ComputerToolProviderError && error.code === "connect_failed"
      && (name !== "list_windows" || !(error.underlying instanceof ComputerDeadlineError)
        || this.#runtime.platformSummary().platform !== "win32")) return undefined;
    try {
      if (
        (name === "get_screen_size" || name === "get_cursor_position")
        && shouldUseCliFallbackAfterError(error)
      ) {
        const fallback = await this.#runtime.callCliFallback(name, { signal, metadataOnly: usesDesktopMetadata(tools, name) });
        return fallback === undefined ? undefined : jsonToolResult(fallback);
      }
      if (
        (name === "list_windows" || name === "list_apps")
        && shouldUseWindowsFallbackAfterError(error)
      ) {
        const platform = this.#runtime.platformSummary().platform;
        if (platform === "win32") {
          const fallback = await this.#runtime.callWindowsFallback(
            name,
            name === "list_windows" ? windowsFallbackEnumerationArguments(arguments_) : arguments_,
            { signal }
          );
          if (fallback === undefined) return undefined;
          const payload = name === "list_windows"
            ? await this.#runtime.enrichWindows(fallback, arguments_, { signal })
            : fallback;
          return jsonToolResult(payload);
        }
        if (platform === "linux") {
          const fallback = await this.#runtime.callLinuxX11Fallback(
            name,
            arguments_,
            { signal }
          );
          if (fallback === undefined) return undefined;
          return jsonToolResult(fallback);
        }
      }
    } catch (fallbackError) {
      if (isAbortError(fallbackError)) throw fallbackError;
    }
    return undefined;
  }

  async #replayTrajectory(
    entry: SessionEntry,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    const { workspaceRoot, assertInputCurrent } = context;
    const prepared = await prepareTrajectory(arguments_, signal, context);
    if ("error" in prepared) return prepared.error;
    const startedAt = Date.now();
    const turns: Array<Readonly<Record<string, unknown>>> = [];
    let succeeded = 0;
    let failed = 0;
    let summaryCharacters = 0;
    let firstFailure: Readonly<Record<string, unknown>> | undefined;

    for (let index = 0; index < prepared.actions.length; index += 1) {
      signal?.throwIfAborted();
      assertInputCurrent?.();
      if (Date.now() - startedAt >= 10 * 60_000) {
        return errorToolResult("REPLAY_BUDGET_EXCEEDED", {
          message: "Trajectory replay exceeded its bounded wall-clock budget."
        });
      }
      const action = prepared.actions[index]!;
      const assertActionCurrent = () => { assertInputCurrent?.(); action.assertPathsCurrent?.(); };
      assertActionCurrent();
      let result: ComputerToolCallResult;
      try {
        result = await this.#callPublicTool(entry, action.tool, action.arguments, signal, { workspaceRoot, assertInputCurrent: assertActionCurrent });
      } catch (error) {
        if (isAbortError(error)) throw error;
        result = errorToolResult("COMPUTER_DRIVER_ERROR", { message: "Recorded action failed." });
      }
      signal?.throwIfAborted();
      const payload = driverResultPayload(result);
      const unknown = outcomeUnknown(payload);
      const ok = !unknown && !driverResultFailed(result, payload);
      const summaryBudget = Math.max(0, Math.min(2_048, 64 * 1024 - summaryCharacters));
      const summary = summarizeToolResult(result, payload, summaryBudget);
      summaryCharacters += summary.length;
      turns.push({ turn: action.turn, tool: action.tool, ok, result_summary: summary });
      if (ok) {
        succeeded += 1;
      } else {
        failed += 1;
        firstFailure ??= { turn: action.turn, tool: action.tool, error: summary };
        // A subsequent turn could repeat an input which already took effect.
        if (prepared.stopOnError || unknown) break;
      }
      if (index < prepared.actions.length - 1 && prepared.delayMs > 0) {
        await replayDelay(prepared.delayMs, signal);
      }
    }

    return jsonToolResult({
      ok: true,
      tool: "replay_trajectory",
      data: {
        directory: prepared.directory,
        attempted: turns.length,
        succeeded,
        failed,
        stop_on_error: prepared.stopOnError,
        turns,
        ...(firstFailure === undefined ? {} : { first_failure: firstFailure })
      }
    });
  }

  async #readToolCatalog(
    connection: ComputerMcpConnection,
    signal: AbortSignal
  ): Promise<readonly ComputerToolDescriptor[]> {
    const tools: ComputerToolDescriptor[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAXIMUM_TOOL_PAGES; pageIndex += 1) {
      const page = await connection.listTools(cursor, signal);
      for (const tool of page.tools) {
        validateToolName(tool.name);
        tools.push(copyToolDescriptor(tool));
        if (tools.length > MAXIMUM_TOOLS) throw new ComputerToolProviderError("catalog_too_large");
      }
      cursor = boundedCursor(page.nextCursor);
      if (cursor === undefined) return tools;
    }
    throw new ComputerToolProviderError("catalog_too_large");
  }
}

function scrollCoordinateError(name: string, arguments_: Readonly<Record<string, unknown>>): string | undefined {
  if (name !== "scroll" || (arguments_["x"] === undefined && arguments_["y"] === undefined)) return undefined;
  if (
    typeof arguments_["x"] !== "number"
    || !Number.isFinite(arguments_["x"])
    || typeof arguments_["y"] !== "number"
    || !Number.isFinite(arguments_["y"])
    || typeof arguments_["window_id"] !== "number"
    || arguments_["element_index"] !== undefined
    || arguments_["element_token"] !== undefined
  ) {
    return "Scroll coordinates require both x and y and an exact window_id, without element_index or element_token.";
  }
  return undefined;
}

function windowImageOnly(result: ComputerToolCallResult): ComputerToolCallResult {
  const payload = driverResultPayload(result);
  if (!payload) {
    const failure = driverTextFailure(result);
    return failure ? { ...jsonToolResult(failure), isError: true }
      : errorToolResult("OBSERVATION_UNAVAILABLE", { reason: "missing_screenshot" });
  }
  // Older drivers may still return an entire tree despite the requested mode.
  // Rebuild both representations so a stale native token cannot escape as text.
  const frame = { ...payload };
  for (const key of ["elements", "snapshot_id", "tree_markdown", "tree_diff", "accessibility_tree",
    "ui_tree_revision", "links", "since", "since_status", "diff_counts"]) delete frame[key];
  return { ...jsonToolResult(frame), isError: result.isError === true,
    ...(result.observationImage === undefined ? {} : { observationImage: result.observationImage }) };
}

function wantsWindowScreenshot(arguments_: Readonly<Record<string, unknown>>): boolean {
  return typeof arguments_["include_screenshot"] === "boolean"
    ? arguments_["include_screenshot"]
    : arguments_["capture_mode"] !== "ax";
}

function markWindowObservationSucceeded(entry: SessionEntry, pid: number, windowId: number): void {
  entry.allowedPids.add(pid);
  entry.observations.windows.add(`${pid}:${windowId}`);
  entry.observations.windows.add(`${pid}:undefined`);
  entry.knownOffScreenWindows.delete(`${pid}:${windowId}`);
}

function markWindowObservationFailed(entry: SessionEntry, arguments_: Readonly<Record<string, unknown>>): void {
  const pid = arguments_["pid"];
  const windowId = arguments_["window_id"];
  if (typeof pid !== "number") return;
  if (typeof windowId === "number") {
    entry.observations.windows.delete(`${pid}:${windowId}`);
  }
  const prefix = `${pid}:`;
  const anyRemaining = [...entry.observations.windows].some(
    (key) => key.startsWith(prefix) && key !== `${pid}:undefined`
  );
  if (!anyRemaining) {
    entry.observations.windows.delete(`${pid}:undefined`);
  }
}

function clearKnownOffScreenWindows(entry: SessionEntry, pid: number, windowId?: number): void {
  if (windowId !== undefined) {
    entry.knownOffScreenWindows.delete(`${pid}:${windowId}`);
    return;
  }
  const prefix = `${pid}:`;
  for (const key of [...entry.knownOffScreenWindows]) {
    if (key.startsWith(prefix)) entry.knownOffScreenWindows.delete(key);
  }
}

function recordDiscoveredPids(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  payload: Readonly<Record<string, unknown>> | undefined
): void {
  if (payload === undefined) return;
  const addPid = (candidate: unknown): void => {
    if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1) {
      entry.allowedPids.add(candidate);
    }
  };
  if (name === "list_windows" || name === "list_apps" || name === "get_accessibility_tree") {
    entry.enforceAllowedPids = true;
  }
  addPid(payload["pid"]);
  addPid(payload["process_id"]);
  for (const collectionKey of ["windows", "apps", "processes"]) {
    const items = payload[collectionKey];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!isRecord(item)) continue;
      addPid(item["pid"]);
      addPid(item["process_id"]);
      if (isRecord(item["process"])) addPid(item["process"]["pid"]);
      if (name === "list_windows" && typeof item["pid"] === "number" && typeof item["window_id"] === "number") {
        const key = `${item["pid"]}:${item["window_id"]}`;
        if (item["is_on_screen"] === false || item["on_screen"] === false || item["minimized"] === true) {
          entry.knownOffScreenWindows.add(key);
        } else if (item["is_on_screen"] === true || item["on_screen"] === true) {
          entry.knownOffScreenWindows.delete(key);
        }
      }
      if (Array.isArray(item["windows"])) {
        for (const win of item["windows"]) {
          if (isRecord(win)) addPid(win["pid"]);
        }
      }
    }
  }
}

function windowsFallbackEnumerationArguments(
  arguments_: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  return {
    ...(arguments_["on_screen_only"] === true ? { on_screen_only: true } : {}),
    ...(typeof arguments_["pid"] === "number" ? { pid: arguments_["pid"] } : {})
  };
}

function publicRuntimeStatus(status: Awaited<ReturnType<ComputerRuntime["status"]>>): Readonly<Record<string, unknown>> {
  return {
    installed: status.installed,
    executablePath: status.executablePath ?? null,
    version: status.version ?? null,
    daemonRunning: status.daemon.state === "running",
    daemonStatus: status.daemon.state,
    permissions: status.permissions,
    permissionState: publicPermissionState(status),
    installCommand: status.platform.installation === "powershell"
      ? `irm ${PUBLIC_WINDOWS_INSTALL_URL} | iex`
      : `/bin/bash -c "$(curl -fsSL ${PUBLIC_POSIX_INSTALL_URL})"`,
    docsUrl: "https://cua.ai/docs/cua-driver",
    ...(status.issue === undefined ? {} : { error: status.issue })
  };
}

function publicPermissionState(
  status: Awaited<ReturnType<ComputerRuntime["status"]>>
): Readonly<Record<string, unknown>> {
  const platform = status.platform.platform === "darwin"
    ? "macos"
    : status.platform.platform;
  return {
    platform,
    required: status.permissions.required,
    status: status.permissions.status,
    accessibility: status.permissions.accessibility,
    screenRecording: status.permissions.screenRecording,
    screenRecordingCapturable: status.permissions.liveScreenCapture,
    source: status.permissions.passiveProbe,
    canGrant: status.permissions.canGrant
  };
}

const CURSOR_DECORATED_TOOLS = new Set<ComputerPublicToolName>([
  "get_window_state",
  "get_desktop_state",
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "invoke_menu",
  "bring_to_front",
  "set_window_frame",
  "move_cursor",
  "start_recording"
]);

async function initializeCursorDecoration(
  entry: SessionEntry,
  connection: ComputerMcpConnection,
  name: ComputerPublicToolName,
  signal: AbortSignal
): Promise<void> {
  if (!CURSOR_DECORATED_TOOLS.has(name)) return;
  const cursorId = driverSessionId(entry);
  const motionSchema = entry.driverTools?.find((tool) => tool.name === "set_agent_cursor_motion")?.inputSchema;
  const motionProperties = isRecord(motionSchema?.["properties"]) ? motionSchema["properties"] : undefined;
  const usesModernMotionSchema = Boolean(
    motionProperties !== undefined
    && Object.hasOwn(motionProperties, "session")
    && Object.hasOwn(motionProperties, "style")
    && Object.hasOwn(motionProperties, "timing")
    && Object.hasOwn(motionProperties, "effects")
    && !Object.hasOwn(motionProperties, "cursor_color")
  );
  if (usesModernMotionSchema && entry.driverTools?.some((tool) => tool.name === "set_agent_cursor_style") !== true) {
    entry.cursorStyle = "unavailable";
  }
  const calls: readonly {
    readonly state: "cursorMotion" | "cursorStyle";
    readonly tool: string;
    readonly arguments: Readonly<Record<string, unknown>>;
  }[] = [
    {
      state: "cursorMotion",
      tool: "set_agent_cursor_motion",
      arguments: usesModernMotionSchema
        ? {
            session: cursorId,
            style: "signature_arc",
            timing: "relaxed",
            effects: {
              trail: "on",
              glow: "on",
              ripple: "on",
              squish: "on"
            }
          }
        : {
            cursor_id: cursorId,
            cursor_icon: "arrow",
            cursor_color: "#ff9800",
            cursor_label: "Joko",
            cursor_size: 30,
            cursor_opacity: 0.96
          }
    },
    {
      state: "cursorStyle",
      tool: "set_agent_cursor_style",
      arguments: {
        cursor_id: cursorId,
        gradient_colors: ["#ff9800", "#d97706"],
        bloom_color: "#ff9800"
      }
    }
  ];
  for (const call of calls) {
    if (entry[call.state] !== "pending") continue;
    try {
      const result = await connection.callTool(call.tool, call.arguments, signal);
      const stale = staleToolResult(result);
      if (stale !== undefined) throw new StaleTransportError(stale);
      entry[call.state] = result.isError === true ? "unavailable" : "applied";
    } catch (error) {
      if (isAbortError(error) || isStaleComputerTransportError(error)) throw error;
      entry[call.state] = "unavailable";
    }
  }
}

export function isStaleComputerTransportError(value: unknown): boolean {
  if (value instanceof StaleTransportError) return true;
  if (!(value instanceof Error)) return false;
  return /(?:not connected|connection (?:is )?closed|transport (?:is )?closed|session (?:has )?ended|broken pipe|econnreset|write after end)/iu.test(value.message);
}

function isComputerTimeoutError(value: unknown): boolean {
  return /(?:timed out|timeout)/iu.test(computerFailureText(value));
}

function nativeRefusal(
  name: ComputerPublicToolName,
  failure: Readonly<Record<string, unknown>> | undefined
): ComputerToolCallResult | undefined {
  if (!failure) return;
  const message = typeof failure["message"] === "string" ? failure["message"] : "";
  const code = [failure["errorCode"], failure["code"], failure["error"]].find(
    (value): value is string => typeof value === "string" && /^[a-z][a-z0-9_]{0,80}$/iu.test(value)
  ) ?? "COMPUTER_DRIVER_ERROR";
  if (code === "SYSTEM_DIALOG_REQUIRES_PERSON" ||
    (code === "COMPUTER_DRIVER_ERROR" && /^That window is a system security or consent prompt\b/iu.test(message))) {
    return errorToolResult("SYSTEM_DIALOG_REQUIRES_PERSON", {
      tool: name, hint: "Ask the owner to handle this system security or consent prompt."
    });
  }
  if (code === "STALE_SNAPSHOT" || (code === "COMPUTER_DRIVER_ERROR" && /\belement_token is stale\b/iu.test(message))) {
    return errorToolResult("STALE_SNAPSHOT", {
      tool: name, reason: "stale_element_token",
      hint: "Read this window again with get_window_state and use only its fresh element_token or snapshot_id."
    });
  }
  if (name === "invoke_menu" && /did not become stably key and frontmost/iu.test(message)) {
    return errorToolResult(code, {
      tool: name, message: message.split(/\n\s*Next:/iu)[0]!.trimEnd(),
      hint: "The menu path may be correct. Inspect the window with get_window_state and resolve any open sheet or dialog before trying the same path once."
    });
  }
  if (name === "launch_app" && (code === "APP_NOT_INSTALLED"
    || /^(?:No installed macOS app found (?:for |with )?name\b|App "[^\n]*" was not found in shell:AppsFolder\b)/iu.test(message))) {
    return errorToolResult("APP_NOT_INSTALLED", { tool: name, message: boundedText(message, 1024) });
  }
  return;
}

const AMBIGUOUS_AX_ERROR_RE =
  /\b(?:AXError\s*|AXUIElementPerformAction\([^)]{0,64}\) returned )-252(?:00|05|06)\b|\bkAXError(?:Failure|CannotComplete|NotImplemented)\b|\b(?:cannot complete|messaging timeout)\b/iu;

function isAmbiguousAxError(value: unknown): boolean {
  return AMBIGUOUS_AX_ERROR_RE.test(computerFailureText(value));
}

function isAmbiguousActionFailure(result: ComputerToolCallResult): boolean {
  const payload = driverResultPayload(result);
  if (payload?.["effect"] === "partial" || payload?.["effect"] === "unverifiable"
    || payload?.["code"] === "type_text_incomplete" || payload?.["errorCode"] === "type_text_incomplete") return true;
  const candidates: unknown[] = [
    payload?.["message"],
    payload?.["error"],
    payload?.["code"],
    ...(Array.isArray(result.content)
      ? result.content.map((item) => (isRecord(item) ? item["text"] : undefined))
      : [])
  ];
  return candidates.some((candidate) => typeof candidate === "string" && AMBIGUOUS_AX_ERROR_RE.test(candidate));
}

function isKnownSynchronousRefusalError(value: unknown): boolean {
  const message = computerFailureText(value);
  return /\bselect_menu_would_raise_window\b|Allow JavaScript from Apple Events|Unknown key name|\bwindow_not_on_screen\b/iu.test(message);
}

function buildThrownRefusalResult(
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>,
  error: unknown
): ComputerToolCallResult {
  const message = computerFailureText(error).trim() || "Computer automation request was refused.";
  const code = /\bselect_menu_would_raise_window\b/iu.test(message)
    ? "select_menu_would_raise_window"
    : /\bwindow_not_on_screen\b/iu.test(message)
      ? "window_not_on_screen"
      : "COMPUTER_DRIVER_ERROR";
  const hint = refusalAdviceForFailure(name, arguments_, code, message);
  const pid = arguments_["pid"];
  const windowId = arguments_["window_id"];
  return errorToolResult(code, {
    tool: name,
    message,
    ...(code === "window_not_on_screen" && typeof pid === "number"
      ? {
          reason: "window_not_on_screen",
          next_call: {
            tool: "bring_to_front",
            args: { pid, ...(typeof windowId === "number" ? { window_id: windowId } : {}) }
          }
        }
      : {}),
    ...(hint === undefined ? {} : { hint })
  });
}

function isOffScreenWindowPayload(payload: Readonly<Record<string, unknown>>): boolean {
  if (
    payload["reason"] === "window_not_on_screen"
    || payload["code"] === "window_not_on_screen"
    || payload["errorCode"] === "window_not_on_screen"
    || payload["degraded_reason"] === "window_not_on_screen"
    || payload["is_on_screen"] === false
    || payload["on_screen"] === false
    || payload["minimized"] === true
  ) {
    return true;
  }
  const windowObj = isRecord(payload["window"]) ? payload["window"] : undefined;
  return Boolean(
    windowObj !== undefined
    && (windowObj["is_on_screen"] === false || windowObj["on_screen"] === false || windowObj["minimized"] === true)
  );
}

function verificationFailure(status: "confirmed" | "unknown" | "failed"): Record<string, unknown> {
  if (status === "confirmed") return {};
  if (status === "failed") return { ok: false, errorCode: "POSTCONDITION_NOT_SATISFIED" };
  return {
    ok: false,
    errorCode: "POSTCONDITION_UNVERIFIABLE",
    hint: "This check could not establish the result. Inspect the window with get_window_state instead of repeating the same check. Web content can report untrusted_source for text predicates. Use a role selector if it proves the condition without text."
  };
}

function refusalAdviceForFailure(
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>,
  code: string | undefined,
  message: string
): string | undefined {
  if (name === "hotkey" && code === "window_not_key") {
    return "The shortcut was refused because this window is not the key window. Do not repeat the same shortcut. Use invoke_menu if the command has a menu item, or set_value on the name or path field in a file dialog.";
  }
  if (name === "zoom" && code === "screenshot_context_missing") {
    return "Capture this window with get_window_state and include_screenshot:true. If zoom still fails, use the full screenshot or element tokens.";
  }
  if (name === "set_value" && /No option matching/iu.test(message)) {
    return "Use the exact option text and a fresh element_token. If the choice is missing, inspect the dropdown with get_window_state before acting.";
  }
  const targetRef = typeof arguments_["element_token"] === "string"
    ? `element_token:${JSON.stringify(arguments_["element_token"])}`
    : typeof arguments_["element_index"] === "number" && typeof arguments_["snapshot_id"] === "string"
      ? `snapshot_id:${JSON.stringify(arguments_["snapshot_id"])},element_index:${arguments_["element_index"]}`
      : 'element_token:"…"';
  const address = `pid:${String(arguments_["pid"] ?? "…")},window_id:${String(arguments_["window_id"] ?? "…")},${targetRef}`;
  if (code === "select_menu_would_raise_window" || /\bselect_menu_would_raise_window\b/iu.test(message)) {
    return `Opening the dropdown would raise the window. Leave it closed and use set_value({${address},value:"<exact option text>"}). Read get_window_state if the choices are unknown. Do not click the dropdown again.`;
  }
  if (name === "set_value" && /Allow JavaScript from Apple Events/iu.test(message)) {
    return `Safari requires "Allow JavaScript from Apple Events" for this change. Do not change browser settings or repeat set_value. Try type_text({${address},text:"<start of the option text>",observe:{include_screenshot:true}}) on the closed dropdown. Check what it selected. If needed, ask the user to enable the setting or allow foreground input.`;
  }
  if ((name === "press_key" || name === "hotkey") && /Unknown key name/iu.test(message)) {
    return 'Use canonical physical key names: return, tab, escape, space, delete, forwarddelete, up, down, left, right, pageup, pagedown, home, end, f1-f12, or a single unshifted letter/digit/punctuation key. For shifted symbols (e.g. *, ?, +), use hotkey with "shift" and the base key, or use type_text / set_value.';
  }
  if (code === "window_not_on_screen" || /\bwindow_not_on_screen\b/iu.test(message)) {
    return "The target window is off-screen or minimized. Call bring_to_front to raise it before calling get_window_state.";
  }
  return undefined;
}

function withReturnedFailureHints(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>,
  result: ComputerToolCallResult
): ComputerToolCallResult {
  const payload = driverResultPayload(result);
  const pid = arguments_["pid"];
  const windowId = arguments_["window_id"];
  const knownOffScreen = typeof pid === "number"
    && typeof windowId === "number"
    && entry.knownOffScreenWindows.has(`${pid}:${windowId}`);
  const offScreen = (payload !== undefined && isOffScreenWindowPayload(payload))
    || (name === "get_window_state" && knownOffScreen);

  if (payload === undefined) {
    const textItem = Array.isArray(result.content)
      ? result.content.find((item) => isRecord(item) && item["type"] === "text" && typeof item["text"] === "string")
      : undefined;
    const rawMessage = isRecord(textItem) && typeof textItem["text"] === "string" ? textItem["text"] : "";
    const hint = refusalAdviceForFailure(name, arguments_, offScreen ? "window_not_on_screen" : undefined, rawMessage);
    if (!offScreen && hint === undefined) return result;
    const enriched: Record<string, unknown> = {
      ok: false,
      ...(rawMessage ? { message: rawMessage } : {}),
      ...(offScreen && typeof pid === "number"
        ? {
            reason: "window_not_on_screen",
            next_call: {
              tool: "bring_to_front",
              args: { pid, ...(typeof windowId === "number" ? { window_id: windowId } : {}) }
            }
          }
        : {}),
      ...(hint === undefined ? {} : { hint })
    };
    return { ...replaceJsonResultPayload(result, enriched), isError: true };
  }

  const codeCandidate = [payload["errorCode"], payload["code"], payload["reason"], payload["degraded_reason"]]
    .find((candidate): candidate is string => typeof candidate === "string");
  const messageCandidate = [payload["message"], payload["error"], payload["summary"]]
    .find((candidate): candidate is string => typeof candidate === "string") ?? "";
  const hint = refusalAdviceForFailure(
    name,
    arguments_,
    offScreen ? "window_not_on_screen" : codeCandidate,
    messageCandidate
  );
  if (!offScreen && hint === undefined) return result;

  const existingHint = typeof payload["hint"] === "string" && payload["hint"].trim() !== ""
    ? payload["hint"].trim()
    : undefined;
  const mergedHint = hint === undefined
    ? existingHint
    : existingHint === undefined || existingHint.includes(hint)
      ? (existingHint ?? hint)
      : `${existingHint} ${hint}`;

  const enriched: Record<string, unknown> = {
    ...payload,
    ok: false,
    ...(offScreen && typeof pid === "number"
      ? {
          reason: "window_not_on_screen",
          next_call: {
            tool: "bring_to_front",
            args: { pid, ...(typeof windowId === "number" ? { window_id: windowId } : {}) }
          }
        }
      : {}),
    ...(mergedHint === undefined ? {} : { hint: mergedHint })
  };
  return { ...replaceJsonResultPayload(result, enriched), isError: true };
}

function shouldUseCliFallbackAfterError(value: unknown): boolean {
  return /(?:timed out|not connected)/iu.test(computerFailureText(value));
}

function shouldUseWindowsFallbackAfterError(value: unknown): boolean {
  const message = computerFailureText(value);
  if (!/(?:timed out|timeout)/iu.test(message)) return false;
  return !/(?:not connected|session(?:\s+[^\r\n]+)?\s+(?:has\s+)?ended|transport (?:closed|error)|econnreset|epipe|connection closed|stream closed|permission denied|access denied|unauthorized|forbidden)/iu.test(message);
}

function computerFailureText(value: unknown, seen = new Set<unknown>()): string {
  if (seen.has(value)) return "";
  seen.add(value);
  if (value instanceof ComputerToolProviderError) {
    return `${value.message}\n${computerFailureText(value.underlying, seen)}`;
  }
  return value instanceof Error ? value.message : typeof value === "string" ? value : "";
}

async function callDriverTool(
  connection: ComputerMcpConnection,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  outputSchema?: Readonly<Record<string, unknown>>,
  readOnly = true,
  publicTool = name
): Promise<ComputerToolCallResult> {
  let response: ComputerToolCallResult;
  try {
    const call = connection.callTool(name, arguments_, signal);
    response = await (LIGHTWEIGHT_TIMEOUT_RETRY_TOOLS.has(publicTool)
      ? controlledPromise(call, LIGHTWEIGHT_REQUEST_TIMEOUT_MS, signal)
      : call);
  } catch (error) {
    // The SDK rejects a request without a transport before calling send().
    // An error *result* with the same words comes from the driver after dispatch.
    if (!readOnly && error instanceof Error && error.constructor === Error && error.message === "Not connected"
      && error.name === "Error" && !("inputProgress" in error) && !("cause" in error)) {
      throw new DisconnectedBeforeSend(error.message);
    }
    // Normalize explicit native refusals before transport exceptions lose their
    // identity. Never interpret a timeout or ambiguous delivery as a refusal.
    if (!(error instanceof Error) || isAbortError(error) || isStaleComputerTransportError(error)
      || isComputerTimeoutError(error) || isAmbiguousAxError(error)) throw error;
    const inputCode = name === "type_text" ? textInputError(error) : undefined;
    if (inputCode !== undefined) {
      return { isError: true, structuredContent: {
        code: inputCode,
        outcome_unknown: "outcomeUnknown" in error && error.outcomeUnknown === true,
        input_progress: "inputProgress" in error ? error.inputProgress : undefined
      } };
    }
    const code = "code" in error ? error.code : undefined;
    if (name === "launch_app" && "outcomeUnknown" in error && error.outcomeUnknown === true) throw error;
    if ((name === "launch_app" && code === "APP_NOT_INSTALLED")
      || (name === "zoom" && code === "screenshot_context_missing")
      || (publicTool === "hotkey" && code === "window_not_key")
      || (name === "click" && code === "select_menu_would_raise_window")
      || (name === "set_value" && /No option matching/iu.test(error.message))) {
      return { isError: true, structuredContent: {
        ok: false, code: typeof code === "string" ? code : "COMPUTER_DRIVER_ERROR", message: boundedText(error.message, 1024)
      } };
    }
    const failure = { message: error.message };
    if (isWindowIdentityFailure(error) || isAppControlDenied(error) || nativeRefusal(name, failure)) {
      return { ...jsonToolResult(failure), isError: true };
    }
    throw error;
  }
  validateComputerDriverOutput(name, outputSchema, response, readOnly);
  return response;
}

class SdkComputerMcpConnection implements ComputerMcpConnection {
  readonly #input: ComputerMcpConnectionFactoryInput;
  readonly #transport: StdioClientTransport;
  readonly #client: Client;
  readonly #disconnect = new AbortController();
  readonly disconnected = this.#disconnect.signal;
  #closed = false;

  constructor(input: ComputerMcpConnectionFactoryInput) {
    this.#input = input;
    this.#transport = new StdioClientTransport({
      command: input.command,
      args: [...input.arguments],
      env: { ...input.environment },
      stderr: "pipe"
    });
    this.#transport.stderr?.on("data", () => undefined);
    this.#client = new Client({ name: "joko-computer-tools", version: "0.1.0" });
    this.#client.onclose = () => this.#disconnect.abort();
  }

  async connect(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.#client.connect(this.#transport);
  }

  async listTools(cursor: string | undefined, signal?: AbortSignal): Promise<ComputerMcpToolPage> {
    const response = await this.#client.listTools(
      cursor === undefined ? {} : { cursor },
      { signal, timeout: this.#input.requestTimeoutMs, maxTotalTimeout: this.#input.requestTimeoutMs }
    );
    return {
      tools: response.tools.map((tool) => ({
        name: tool.name,
        ...(tool.title === undefined ? {} : { title: tool.title }),
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
        ...(tool.annotations === undefined ? {} : { annotations: tool.annotations })
      })),
      ...(response.nextCursor === undefined ? {} : { nextCursor: response.nextCursor })
    };
  }

  async callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<ComputerToolCallResult> {
    return await this.#client.callTool(
      { name, arguments: arguments_ },
      undefined,
      { signal, timeout: this.#input.requestTimeoutMs, maxTotalTimeout: this.#input.requestTimeoutMs }
    ) as ComputerToolCallResult;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#client.close();
    } catch {
      await this.#transport.close().catch(() => undefined);
    }
  }
}

class DisconnectedBeforeSend extends Error {}

class StaleTransportError extends Error {
  constructor(message = "Computer automation transport is stale.") {
    super(message);
    this.name = "StaleTransportError";
  }
}

function enqueue<T>(entry: SessionEntry, task: () => Promise<T>): Promise<T> {
  const run = entry.tail.then(task, task);
  entry.tail = run.then(() => undefined, () => undefined);
  return run;
}

function copyToolDescriptor(tool: ComputerToolDescriptor): ComputerToolDescriptor {
  return {
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: boundedText(tool.title, 512) }),
    ...(tool.description === undefined ? {} : { description: boundedText(tool.description, 16 * 1024) }),
    inputSchema: cloneJsonRecord(tool.inputSchema, 512 * 1024),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: cloneJsonRecord(tool.outputSchema, 512 * 1024) }),
    ...(tool.annotations === undefined ? {} : { annotations: cloneJsonRecord(tool.annotations, 64 * 1024) })
  };
}

function cloneToolArguments(
  value: Readonly<Record<string, unknown>>,
  maximumBytes: number
): Readonly<Record<string, unknown>> {
  try {
    return cloneJsonRecord(value, maximumBytes);
  } catch (error) {
    if (error instanceof ComputerToolProviderError) throw error;
    throw new ComputerToolProviderError("invalid_arguments");
  }
}

function cloneJsonRecord(
  value: Readonly<Record<string, unknown>>,
  maximumBytes: number
): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw new ComputerToolProviderError("invalid_arguments");
  const budget = { remaining: maximumBytes, entries: 0 };
  return cloneJsonValue(value, budget, 0, new WeakSet()) as Readonly<Record<string, unknown>>;
}

function cloneJsonValue(
  value: unknown,
  budget: { remaining: number; entries: number },
  depth: number,
  ancestors: WeakSet<object>
): unknown {
  if (depth > 32 || budget.entries > 10_000) throw new ComputerToolProviderError("invalid_arguments");
  budget.entries += 1;
  if (value === null || typeof value === "boolean") {
    spendBudget(budget, 5);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ComputerToolProviderError("invalid_arguments");
    spendBudget(budget, 24);
    return value;
  }
  if (typeof value === "string") {
    spendBudget(budget, Buffer.byteLength(value, "utf8") + 2);
    return value;
  }
  if (typeof value !== "object" || value === undefined) throw new ComputerToolProviderError("invalid_arguments");
  if (ancestors.has(value)) throw new ComputerToolProviderError("invalid_arguments");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      spendBudget(budget, 2);
      return value.map((item) => cloneJsonValue(item, budget, depth + 1, ancestors));
    }
    if (!isRecord(value)) throw new ComputerToolProviderError("invalid_arguments");
    const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    spendBudget(budget, 2);
    for (const [key, item] of Object.entries(value)) {
      if (key.length > 512 || key.includes("\0")) throw new ComputerToolProviderError("invalid_arguments");
      spendBudget(budget, Buffer.byteLength(key, "utf8") + 3);
      copy[key] = cloneJsonValue(item, budget, depth + 1, ancestors);
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

function spendBudget(budget: { remaining: number }, amount: number): void {
  budget.remaining -= amount;
  if (budget.remaining < 0) throw new ComputerToolProviderError("invalid_arguments");
}

function staleToolResult(result: ComputerToolCallResult): string | undefined {
  if (!Array.isArray(result.content)) return undefined;
  // Window labels and captured text can themselves describe a disconnection.
  const payload = driverResultPayload(result);
  if (payload && !driverResultFailed(result, payload)) return undefined;
  for (const item of result.content) {
    if (
      isRecord(item)
      && item["type"] === "text"
      && typeof item["text"] === "string"
      && isStaleComputerTransportError(new Error(item["text"]))
    ) return item["text"];
  }
  return undefined;
}

interface PreparedTrajectoryAction {
  readonly turn: string;
  readonly tool: ComputerPublicToolName;
  readonly arguments: Record<string, unknown>;
  readonly assertPathsCurrent?: () => void;
}

type PreparedTrajectory =
  | { readonly error: ComputerToolCallResult }
  | {
      readonly directory: string;
      readonly actions: readonly PreparedTrajectoryAction[];
      readonly delayMs: number;
      readonly stopOnError: boolean;
    };

const TRAJECTORY_PATH_ARGUMENTS: Partial<Record<ComputerPublicToolName, readonly string[]>> = {
  get_desktop_state: ["screenshot_out_file"],
  get_window_state: ["screenshot_out_file"],
  click: ["debug_image_out"],
  start_recording: ["output_dir"]
};

async function prepareTrajectory(
  arguments_: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
  { workspaceRoot, approvedReplayDirectory, assertInputCurrent, prepareReplayActionPaths }: ComputerToolCallContext
): Promise<PreparedTrajectory> {
  const directory = arguments_["dir"];
  if (typeof directory !== "string") return trajectoryValidationError("Trajectory directory is missing.");
  try {
    assertInputCurrent?.();
    const trajectoryRoot = await fileSystem.realpath(directory);
    const actionPathRoot = workspaceRoot === undefined
      ? trajectoryRoot
      : await fileSystem.realpath(workspaceRoot);
    if (!pathWithin(trajectoryRoot, actionPathRoot) || approvedReplayDirectory !== undefined) {
      if (directory !== approvedReplayDirectory || trajectoryRoot !== approvedReplayDirectory || assertInputCurrent === undefined) {
        return trajectoryValidationError("Trajectory directory leaves the active workspace.");
      }
    }
    const directoryStat = await fileSystem.lstat(trajectoryRoot);
    if (!directoryStat.isDirectory()) return trajectoryValidationError("Trajectory path is not a directory.");
    const turns: string[] = [];
    let entries = 0;
    assertInputCurrent?.();
    const openedDirectory = await fileSystem.opendir(trajectoryRoot);
    for await (const entry of openedDirectory) {
      signal?.throwIfAborted();
      entries += 1;
      if (entries > 10_000) return trajectoryValidationError("Trajectory directory exceeds its entry limit.");
      if (!entry.name.startsWith("turn-")) continue;
      turns.push(entry.name);
      if (turns.length > 1_000) return trajectoryValidationError("Trajectory exceeds its turn limit.");
    }
    turns.sort();

    const actions: PreparedTrajectoryAction[] = [];
    let totalBytes = 0;
    for (const turn of turns) {
      signal?.throwIfAborted();
      assertInputCurrent?.();
      const turnPath = join(trajectoryRoot, turn);
      const turnStat = await fileSystem.lstat(turnPath);
      if (!turnStat.isDirectory() || turnStat.isSymbolicLink()) {
        return trajectoryValidationError("Recorded turn must be a real directory.", turn);
      }
      const actionPath = join(turnPath, "action.json");
      const actionStat = await fileSystem.lstat(actionPath);
      if (!actionStat.isFile() || actionStat.isSymbolicLink() || actionStat.size > 256 * 1024) {
        return trajectoryValidationError("Recorded action is not a bounded regular file.", turn);
      }
      await assertCanonicalWithin(trajectoryRoot, actionPath, false);
      assertInputCurrent?.();
      const handle = await fileSystem.open(
        actionPath,
        fileConstants.O_RDONLY | (process.platform === "win32" ? 0 : (fileConstants.O_NOFOLLOW ?? 0))
      );
      let text: string;
      try {
        const openedStat = await handle.stat();
        if (!openedStat.isFile() || openedStat.size > 256 * 1024) {
          return trajectoryValidationError("Recorded action changed while it was being opened.", turn);
        }
        const currentPath = await fileSystem.realpath(actionPath);
        const currentStat = await fileSystem.stat(currentPath);
        if (openedStat.dev !== currentStat.dev || openedStat.ino !== currentStat.ino) {
          return trajectoryValidationError("Recorded action changed while it was being opened.", turn);
        }
        const buffer = Buffer.alloc(openedStat.size + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 256 * 1024 || bytesRead !== openedStat.size) {
          return trajectoryValidationError("Recorded action changed while it was being read.", turn);
        }
        totalBytes += bytesRead;
        if (totalBytes > 2 * 1024 * 1024) {
          return trajectoryValidationError("Trajectory exceeds its aggregate byte limit.", turn);
        }
        text = buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }

      const decoded: unknown = JSON.parse(text);
      if (!isRecord(decoded) || typeof decoded["tool"] !== "string" || decoded["tool"] === "replay_trajectory") {
        return trajectoryValidationError("Nested or unnamed replay actions are not allowed.", turn);
      }
      if (decoded["tool"] === "run_steps") {
        return {
          error: errorToolResult("INVALID_ARGS", {
            tool: "replay_trajectory",
            turn,
            reason: "run_steps_not_replayable",
            message: "Recorded run_steps batch turns cannot be replayed."
          })
        };
      }
      if (!isComputerPublicToolName(decoded["tool"])) {
        return trajectoryValidationError("Recorded tool is not part of the public catalog.", turn);
      }
      const rawArguments = decoded["arguments"] ?? {};
      if (!isRecord(rawArguments)) return trajectoryValidationError("Recorded arguments must be an object.", turn);
      const request = recordedRequest(decoded["tool"], rawArguments);
      let normalized: Record<string, unknown>;
      try {
        normalized = normalizeComputerToolArguments(request.name, request.args);
      } catch {
        return trajectoryValidationError("Recorded arguments do not match the current schema.", turn);
      }
      if (prepareReplayActionPaths !== undefined) {
        const prepared = await prepareReplayActionPaths(request.name, normalized, signal);
        actions.push({ turn, tool: request.name, arguments: prepared.arguments, assertPathsCurrent: prepared.assertPathsCurrent });
      } else {
        const safeArguments = await constrainTrajectoryActionPaths(actionPathRoot, request.name, normalized);
        if (safeArguments === undefined) {
          return trajectoryValidationError("Recorded action path leaves the trajectory directory.", turn);
        }
        actions.push({ turn, tool: request.name, arguments: safeArguments });
      }
    }
    if (actions.length === 0) return trajectoryValidationError("No replayable turns were found.");
    const delayMs = typeof arguments_["delay_ms"] === "number" ? arguments_["delay_ms"] : 500;
    if (delayMs * Math.max(actions.length - 1, 0) > 5 * 60_000) {
      return trajectoryValidationError("Trajectory exceeds its aggregate delay limit.");
    }
    return {
      directory: trajectoryRoot,
      actions,
      delayMs,
      stopOnError: arguments_["stop_on_error"] !== false
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return trajectoryValidationError("Trajectory could not be validated safely.");
  }
}

function trajectoryValidationError(message: string, turn?: string): PreparedTrajectory {
  return {
    error: errorToolResult("TRAJECTORY_VALIDATION_FAILED", {
      message,
      ...(turn === undefined ? {} : { turn })
    })
  };
}

async function constrainTrajectoryActionPaths(
  trajectoryRoot: string,
  toolName: ComputerPublicToolName,
  arguments_: Record<string, unknown>
): Promise<Record<string, unknown> | undefined> {
  const pathArguments = TRAJECTORY_PATH_ARGUMENTS[toolName];
  if (pathArguments === undefined) return arguments_;
  const safe = { ...arguments_ };
  for (const key of pathArguments) {
    const value = safe[key];
    if (typeof value !== "string" || value === "") continue;
    const candidate = isAbsolute(value) ? resolve(value) : resolve(trajectoryRoot, value);
    try {
      await assertCanonicalWithin(trajectoryRoot, candidate, true);
    } catch {
      return undefined;
    }
    safe[key] = candidate;
  }
  return safe;
}

async function assertCanonicalWithin(root: string, candidate: string, allowMissing: boolean): Promise<void> {
  const canonicalRoot = await fileSystem.realpath(root);
  let current = candidate;
  for (;;) {
    try {
      const canonical = await fileSystem.realpath(current);
      if (!pathWithin(canonical, canonicalRoot)) throw new Error("Path escapes root.");
      return;
    } catch (error) {
      if (!allowMissing || (error instanceof Error && error.message === "Path escapes root.")) throw error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

function pathWithin(candidate: string, root: string): boolean {
  const relation = relative(root, candidate);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

function outcomeUnknown(value?: Readonly<Record<string, unknown>>): boolean {
  return declaresUnknownOutcome(value) || (isRecord(value?.["data"]) && declaresUnknownOutcome(value["data"]));
}

function declaresUnknownOutcome(value?: Readonly<Record<string, unknown>>): boolean {
  return value?.["outcome_unknown"] === true
    || (isRecord(value?.["outcome"]) && value["outcome"]["status"] === "unknown")
    || value?.["errorCode"] === "ACTION_OUTCOME_UNKNOWN"
    || value?.["errorCode"] === "POSTCHECK_UNAVAILABLE"
    || value?.["errorCode"] === "POSTCONDITION_UNVERIFIABLE";
}

function summarizeToolResult(
  result: ComputerToolCallResult,
  payload: Record<string, unknown> | undefined,
  maximumCharacters: number
): string {
  if (maximumCharacters <= 0) return "";
  const data = payload?.["data"];
  const code = payload?.["errorCode"] ?? (result.isError === true ? payload?.["code"] : undefined);
  let text = "";
  if (typeof code === "string") {
    const message = (isRecord(data) ? data["message"] : undefined) ?? payload?.["message"];
    text = typeof message !== "string" ? code : code === "COMPUTER_DRIVER_ERROR" ? message : `${code}: ${message}`;
  } else if (payload !== undefined) {
    const value = payload["ok"] === true && Object.hasOwn(payload, "data") ? data : payload;
    text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  } else if (Array.isArray(result.content)) {
    const item = result.content.find((candidate) => isRecord(candidate) && candidate["type"] === "text");
    if (isRecord(item) && typeof item["text"] === "string") text = item["text"];
  } else if (result.toolResult !== undefined) {
    text = typeof result.toolResult === "string" ? result.toolResult : JSON.stringify(result.toolResult) ?? "";
  }
  return text.length <= maximumCharacters
    ? text
    : maximumCharacters === 1 ? text.slice(0, 1) : `${text.slice(0, maximumCharacters - 1)}…`;
}

function replayDelay(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(abortError());
  return new Promise<void>((resolveDelay, rejectDelay) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectDelay(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const DRIVER_SESSION_TOOLS = new Set<ComputerPublicToolName>([
  "list_windows",
  "get_window_state",
  "get_desktop_state",
  "verify_state",
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "invoke_menu",
  "bring_to_front",
  "set_window_frame",
  "move_cursor",
  "get_agent_cursor_state",
  "start_recording"
]);

const ELEMENT_ACTION_TOOLS = new Set<ComputerPublicToolName>([
  "click",
  "double_click",
  "right_click",
  "type_text",
  "set_value",
  "press_key",
  "scroll"
]);

function driverSessionId(entry: SessionEntry): string {
  const session = (entry.goalName ?? entry.fence.sessionId).replace(/[^A-Za-z0-9_.:-]/gu, "-").slice(0, 200);
  const nonce = entry.fence.token.replace(/[^A-Za-z0-9_.:-]/gu, "-").slice(0, 80);
  return `${session}-computer-${nonce}-${entry.fence.generation}-${entry.transportEpoch}`;
}

function withDriverSession(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const prepared = { ...arguments_ };
  if (!DRIVER_SESSION_TOOLS.has(name)) {
    delete prepared["session"];
    delete prepared["cursor_id"];
    return prepared;
  }
  const session = driverSessionId(entry);
  if (name === "get_agent_cursor_state" || name === "move_cursor") {
    prepared["cursor_id"] = session;
    prepared["session"] = session;
  } else {
    prepared["session"] = session;
  }
  return prepared;
}

function driverDispatchArguments(
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const prepared = { ...arguments_ };
  delete prepared["snapshot_id"];
  if (name === "list_windows") {
    delete prepared["query"];
    delete prepared["workspace_root"];
    delete prepared["process_name"];
  }
  return prepared;
}

function prepareDriverArguments(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  input: Readonly<Record<string, unknown>>,
  desktopCapture?: DesktopCaptureRecord,
  platform?: string
): Record<string, unknown> {
  const schema = entry.driverTools?.find((tool) => tool.name === name)?.inputSchema;
  if (schema === undefined || !isRecord(schema["properties"])) {
    throw new ComputerToolProviderError("driver_incompatible", name);
  }
  const properties = schema["properties"];
  const prepared = driverDispatchArguments(name, input);
  if (!Object.hasOwn(properties, "post_action_wait")) delete prepared["post_action_wait"];
  if (prepared["from_zoom"] === false && !Object.hasOwn(properties, "from_zoom")) delete prepared["from_zoom"];
  if (
    name === "drag"
    && platform === "darwin"
    && prepared["delivery_mode"] === undefined
    && Object.hasOwn(properties, "delivery_mode")
  ) {
    prepared["delivery_mode"] = "background";
  }
  // These are host-owned lifecycle identifiers, never caller-selected scopes.
  delete prepared["session"];
  delete prepared["cursor_id"];
  const scoped = withDriverSession(entry, name, prepared);
  for (const field of ["session", "cursor_id"]) {
    if (Object.hasOwn(properties, field) && scoped[field] !== undefined) {
      prepared[field] = scoped[field];
    }
  }
  if (Object.hasOwn(properties, "session")) prepared["session"] = driverSessionId(entry);

  if (isDesktopComputerTarget(prepared)) {
    if (!Object.hasOwn(properties, "target")) {
      throw new ComputerToolProviderError("driver_incompatible", name);
    }
    const driverCaptureId = desktopCapture?.driverCaptureId ?? desktopCapture?.captureId;
    if (Object.hasOwn(properties, "capture_id")) {
      if (driverCaptureId !== undefined) prepared["capture_id"] = driverCaptureId;
    } else if (
      desktopCapture !== undefined
      && Object.hasOwn(properties, "session")
      && entry.driverTools?.some((tool) => tool.name === "get_desktop_state") === true
    ) {
      delete prepared["capture_id"];
    } else {
      throw new ComputerToolProviderError("driver_incompatible", name);
    }
  }

  if (name === "get_desktop_state") {
    if (
      prepared["max_width"] !== undefined
      && !Object.hasOwn(properties, "max_width")
      && Object.hasOwn(properties, "max_image_dimension")
    ) {
      prepared["max_image_dimension"] ??= prepared["max_width"];
      delete prepared["max_width"];
    } else if (
      prepared["max_image_dimension"] !== undefined
      && !Object.hasOwn(properties, "max_image_dimension")
      && Object.hasOwn(properties, "max_width")
    ) {
      prepared["max_width"] ??= prepared["max_image_dimension"];
      delete prepared["max_image_dimension"];
    }
    if (prepared["display_id"] !== undefined && !Object.hasOwn(properties, "display_id") && schema["additionalProperties"] === false) {
      delete prepared["display_id"];
    }
  }

  if (name === "get_window_state") {
    const screenshot = wantsWindowScreenshot(input);
    if (!Object.hasOwn(properties, "include_accessibility_tree")) delete prepared["include_accessibility_tree"];
    if (Object.hasOwn(properties, "include_screenshot")) {
      prepared["include_screenshot"] = screenshot;
      const captureProp = properties["capture_mode"];
      if (
        !Object.hasOwn(properties, "capture_mode")
        || (isRecord(captureProp) && Array.isArray(captureProp["enum"]) && !captureProp["enum"].includes(prepared["capture_mode"]))
      ) {
        delete prepared["capture_mode"];
      }
    } else if (Object.hasOwn(properties, "capture_mode")) {
      delete prepared["include_screenshot"];
      prepared["capture_mode"] = typeof input["include_screenshot"] === "boolean"
        ? (screenshot ? "vision" : "ax")
        : (prepared["capture_mode"] ?? "vision");
    } else {
      throw new ComputerToolProviderError("driver_incompatible", name);
    }
    if (Object.hasOwn(properties, "max_elements")) prepared["max_elements"] ??= 200;
    if (Object.hasOwn(properties, "max_depth")) prepared["max_depth"] ??= 15;
    if (Object.hasOwn(properties, "tree_format") && prepared["include_accessibility_tree"] !== false) prepared["tree_format"] = "both";
    else delete prepared["tree_format"];
    if (!Object.hasOwn(properties, "since")) delete prepared["since"];
  }

  const element = typeof input["element_token"] === "string" ? entry.snapshots.element(input["element_token"]) : undefined;
  const id = typeof input["snapshot_id"] === "string" ? input["snapshot_id"] : element?.snapshotId;
  const reference = id === undefined ? undefined : entry.snapshots.reference(id);
  if (element !== undefined) prepared["element_token"] = element.token;
  if (reference !== undefined) {
    prepared["window_id"] ??= reference.windowId;
    if (Object.hasOwn(properties, "snapshot_id") && reference.driverSnapshotId !== undefined) {
      prepared["snapshot_id"] = reference.driverSnapshotId;
    }
  }
  if (
    prepared["element_index"] !== undefined
    && !Object.hasOwn(properties, "element_index")
    && Object.hasOwn(properties, "element_token")
  ) {
    if (prepared["element_token"] === undefined) {
      if (reference?.driverSnapshotId === undefined) throw new ComputerToolProviderError("stale_snapshot", name);
      prepared["element_token"] = `${reference.driverSnapshotId}:${prepared["element_index"]}`;
    }
    delete prepared["element_index"];
  }
  if (
    prepared["element_index"] !== undefined
    && Object.hasOwn(properties, "snapshot_id")
    && prepared["snapshot_id"] === undefined
    && prepared["element_token"] === undefined
  ) {
    throw new ComputerToolProviderError("stale_snapshot", name);
  }
  for (const [key, value] of Object.entries(prepared)) {
    const property = properties[key];
    if (key === "delivery_mode" && property === undefined && schema["additionalProperties"] === false) {
      delete prepared[key];
      continue;
    }
    if (schema["additionalProperties"] === false && property === undefined) {
      throw new ComputerToolProviderError("driver_incompatible", name);
    }
    if (isRecord(property) && Array.isArray(property["enum"]) && !property["enum"].includes(value)) {
      throw new ComputerToolProviderError("driver_incompatible", name);
    }
  }
  for (const required of Array.isArray(schema["required"]) ? schema["required"] : []) {
    if (typeof required !== "string" || prepared[required] === undefined) {
      throw new ComputerToolProviderError("driver_incompatible", name);
    }
  }
  return prepared;
}

async function createManagedScreenshot(
  tempRoot: string,
  fileName: "window.png" | "desktop.png"
): Promise<ManagedWindowScreenshot> {
  const canonicalRoot = await fileSystem.realpath(tempRoot);
  const directory = await fileSystem.mkdtemp(join(canonicalRoot, TEMP_SCREENSHOT_DIR_PREFIX));
  const directoryInfo = await fileSystem.lstat(directory);
  return { directory, directoryInfo, path: join(directory, fileName) };
}

export async function sweepStaleManagedScreenshots(
  tempRoot = tmpdir(),
  now = Date.now(),
  liveDirectories: ReadonlySet<string> = new Set()
): Promise<void> {
  const canonicalRoot = await fileSystem.realpath(tempRoot).catch(() => tempRoot);
  const dirents = await fileSystem.readdir(canonicalRoot, { withFileTypes: true }).catch(() => []);
  const cutoff = now - STALE_WINDOW_SCREENSHOT_MAX_AGE_MS;
  let inspected = 0;
  for (const dirent of dirents) {
    if (inspected >= STALE_WINDOW_SCREENSHOT_SWEEP_LIMIT) break;
    if (!dirent.name.startsWith(TEMP_SCREENSHOT_DIR_PREFIX)) continue;
    inspected += 1;
    if (dirent.isSymbolicLink()) continue;
    const candidateDirectory = join(canonicalRoot, dirent.name);
    if (liveDirectories.has(candidateDirectory)) continue;
    const stat = await fileSystem.lstat(candidateDirectory).catch(() => undefined);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (stat.mtimeMs >= cutoff) continue;
    for (const managedFile of ["window.png", "desktop.png"]) {
      const candidateFile = join(candidateDirectory, managedFile);
      const fileStat = await fileSystem.lstat(candidateFile).catch(() => undefined);
      if (fileStat !== undefined && !fileStat.isSymbolicLink() && fileStat.isFile()) {
        await fileSystem.unlink(candidateFile).catch(() => undefined);
      }
    }
    await fileSystem.rmdir(candidateDirectory).catch(() => undefined);
  }
}

async function cleanupSessionScreenshots(entry: SessionEntry): Promise<void> {
  const pending = [...entry.activeScreenshots];
  entry.activeScreenshots.clear();
  await Promise.all(pending.map((screenshot) => removeManagedWindowScreenshot(screenshot)));
}

async function readManagedWindowScreenshot(output: ManagedWindowScreenshot, allowMissing: boolean): Promise<Uint8Array | undefined> {
  const maximumBytes = 32 * 1024 * 1024;
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const unavailable = () => new Error("The requested window screenshot is unavailable.");
  if (!await isManagedScreenshotDirectory(output)) throw unavailable();
  const before = await fileSystem.lstat(output.path).catch((error: NodeJS.ErrnoException) => {
    if (allowMissing && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (before === undefined) return undefined;
  if (
    !before.isFile()
    || before.nlink !== 1
    || before.size <= pngSignature.length
    || before.size > maximumBytes
    || await fileSystem.realpath(output.path) !== output.path
  ) throw unavailable();
  const flags = fileConstants.O_RDONLY | (process.platform === "win32" ? 0 : fileConstants.O_NOFOLLOW | fileConstants.O_NONBLOCK);
  const handle = await fileSystem.open(output.path, flags);
  try {
    const opened = await handle.stat();
    if (!sameScreenshotFile(before, opened)) throw unavailable();
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (
      offset !== opened.size
      || !bytes.subarray(0, pngSignature.length).equals(pngSignature)
      || !sameScreenshotFile(opened, await handle.stat())
      || !sameScreenshotFile(opened, await fileSystem.lstat(output.path))
      || !await isManagedScreenshotDirectory(output)
    ) throw unavailable();
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function sameScreenshotFile(before: Stats, after: Stats): boolean {
  return after.isFile()
    && after.nlink === 1
    && before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs;
}

async function isManagedScreenshotDirectory(output: ManagedWindowScreenshot): Promise<boolean> {
  const current = await fileSystem.lstat(output.directory);
  return current.isDirectory()
    && current.dev === output.directoryInfo.dev
    && current.ino === output.directoryInfo.ino
    && await fileSystem.realpath(output.directory) === output.directory;
}

async function removeManagedWindowScreenshot(output: ManagedWindowScreenshot): Promise<void> {
  if (!await isManagedScreenshotDirectory(output).catch(() => false)) return;
  await fileSystem.unlink(output.path).catch(() => undefined);
  await fileSystem.rmdir(output.directory).catch(() => undefined);
}

function readPngDimensions(png: Uint8Array): { readonly width: number; readonly height: number } | undefined {
  if (png.byteLength < 24) return undefined;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  if (
    view.getUint32(0, false) !== 0x89504e47
    || view.getUint32(4, false) !== 0x0d0a1a0a
    || view.getUint32(12, false) !== 0x49484452
  ) {
    return undefined;
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveDesktopCaptureDimensions(
  payload: Readonly<Record<string, unknown>>,
  pngDimensions?: { readonly width: number; readonly height: number }
): {
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly coordinateWidth: number;
  readonly coordinateHeight: number;
  readonly scaleFactor?: number;
} {
  const frameObj = isRecord(payload["frame"]) ? payload["frame"] : undefined;
  const boundsObj = isRecord(payload["bounds"]) ? payload["bounds"] : undefined;
  const imageObj = isRecord(payload["image"]) ? payload["image"] : undefined;
  const screenshotObj = isRecord(payload["screenshot"]) ? payload["screenshot"] : undefined;

  const explicitLogicalWidth = positiveFiniteNumber(
    payload["frame_width"]
      ?? payload["logical_width"]
      ?? payload["display_width"]
      ?? payload["screen_width"]
      ?? frameObj?.["width"]
      ?? frameObj?.["w"]
      ?? boundsObj?.["width"]
  );
  const explicitLogicalHeight = positiveFiniteNumber(
    payload["frame_height"]
      ?? payload["logical_height"]
      ?? payload["display_height"]
      ?? payload["screen_height"]
      ?? frameObj?.["height"]
      ?? frameObj?.["h"]
      ?? boundsObj?.["height"]
  );

  const explicitPixelWidth = positiveFiniteNumber(
    payload["coordinate_width"]
      ?? payload["image_width"]
      ?? payload["screenshot_width"]
      ?? payload["pixel_width"]
      ?? payload["capture_width"]
      ?? imageObj?.["width"]
      ?? screenshotObj?.["width"]
      ?? pngDimensions?.width
  );
  const explicitPixelHeight = positiveFiniteNumber(
    payload["coordinate_height"]
      ?? payload["image_height"]
      ?? payload["screenshot_height"]
      ?? payload["pixel_height"]
      ?? payload["capture_height"]
      ?? imageObj?.["height"]
      ?? screenshotObj?.["height"]
      ?? pngDimensions?.height
  );

  const genericWidth = positiveFiniteNumber(payload["width"]);
  const genericHeight = positiveFiniteNumber(payload["height"]);
  const scaleFactor = positiveFiniteNumber(payload["scale_factor"] ?? payload["scaleFactor"]);

  const resolveAxis = (
    logical: number | undefined,
    pixel: number | undefined,
    generic: number | undefined
  ): { readonly frame: number; readonly coordinate: number } => {
    if (logical !== undefined && pixel !== undefined) return { frame: logical, coordinate: pixel };
    if (logical !== undefined && generic !== undefined) return { frame: logical, coordinate: generic };
    if (pixel !== undefined && generic !== undefined) return { frame: generic, coordinate: pixel };
    if (pixel !== undefined) {
      return {
        frame: scaleFactor !== undefined && scaleFactor > 0 ? Math.round(pixel / scaleFactor) : pixel,
        coordinate: pixel
      };
    }
    if (generic !== undefined) {
      return scaleFactor !== undefined && scaleFactor > 0 && scaleFactor !== 1
        ? { frame: Math.round(generic / scaleFactor), coordinate: generic }
        : { frame: generic, coordinate: generic };
    }
    if (logical !== undefined) {
      return {
        frame: logical,
        coordinate: scaleFactor !== undefined && scaleFactor > 0 ? Math.round(logical * scaleFactor) : logical
      };
    }
    return { frame: 0, coordinate: 0 };
  };

  const xAxis = resolveAxis(explicitLogicalWidth, explicitPixelWidth, genericWidth);
  const yAxis = resolveAxis(explicitLogicalHeight, explicitPixelHeight, genericHeight);
  return {
    frameWidth: xAxis.frame,
    frameHeight: yAxis.frame,
    coordinateWidth: xAxis.coordinate,
    coordinateHeight: yAxis.coordinate,
    ...(scaleFactor === undefined ? {} : { scaleFactor })
  };
}

function windowObservationScope(args: Readonly<Record<string, unknown>>): ComputerWindowObservationScope {
  const { query, max_elements, max_depth } = args;
  return {
    ...(typeof query === "string" ? { query } : {}),
    ...(typeof max_elements === "number" ? { max_elements } : {}),
    ...(typeof max_depth === "number" ? { max_depth } : {})
  };
}

function windowObservationMismatch(payload: Record<string, unknown>, pid: number, windowId: number): boolean {
  const window = isRecord(payload["window"]) ? payload["window"] : undefined;
  return [payload["pid"], window?.["pid"]].some((value) => typeof value === "number" && value !== pid)
    || [payload["window_id"], window?.["window_id"], window?.["id"]].some((value) => typeof value === "number" && value !== windowId);
}

function failedActionObservation(payload: Record<string, unknown>, pid: number, windowId: number, screenshot: boolean): boolean {
  if (windowObservationMismatch(payload, pid, windowId) || (screenshot && failedScreenshotObservation(payload, true))) {
    return true;
  }
  const hasElements = Array.isArray(payload["elements"]) && payload["elements"].length > 0;
  const hasTree = typeof payload["tree_markdown"] === "string" && payload["tree_markdown"].trim() !== "";
  return payload["frame_valid"] === false || (payload["degraded"] === true && !hasElements && !hasTree);
}

function failedScreenshotObservation(payload: Record<string, unknown>, requested: boolean): boolean {
  const error = payload["screenshot_error"];
  return (error !== undefined && error !== null && error !== false && error !== "")
    || (requested && payload["screenshot_frame_valid"] === false);
}

function invalidateWindowObservation(
  entry: SessionEntry,
  arguments_: Readonly<Record<string, unknown>>
): void {
  const processId = arguments_["pid"];
  const windowId = arguments_["window_id"];
  if (typeof processId === "number" && typeof windowId === "number") {
    entry.snapshots.invalidate(processId, windowId);
    entry.zooms.forget(windowId);
  }
}

function staleSnapshotResult(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>
): ComputerToolCallResult | undefined {
  if (
    !ELEMENT_ACTION_TOOLS.has(name)
    || (typeof arguments_["element_index"] !== "number"
      && typeof arguments_["element_token"] !== "string"
      && typeof arguments_["snapshot_id"] !== "string")
  ) {
    return undefined;
  }
  const token = arguments_["element_token"];
  const element = typeof token === "string" ? entry.snapshots.element(token) : undefined;
  const snapshotId = arguments_["snapshot_id"] ?? element?.snapshotId;
  if (typeof snapshotId !== "string" || (typeof token === "string" && element === undefined)) {
    return errorToolResult("STALE_SNAPSHOT", { reason: "unknown_snapshot" });
  }
  if (
    element !== undefined
    && (entry.snapshots.reference(snapshotId)?.snapshotId !== element.snapshotId
      || (arguments_["element_index"] !== undefined && arguments_["element_index"] !== element.index))
  ) {
    return errorToolResult("STALE_SNAPSHOT", { reason: "window_mismatch" });
  }
  const processId = arguments_["pid"];
  const windowId = arguments_["window_id"];
  if (typeof processId !== "number") return undefined;
  const verdict = entry.snapshots.validate(
    snapshotId,
    processId,
    typeof windowId === "number" ? windowId : undefined
  );
  if (verdict.ok) return undefined;
  return errorToolResult("STALE_SNAPSHOT", {
    tool: name,
    snapshot_id: snapshotId,
    reason: verdict.reason,
    ...(verdict.latestSnapshotId === undefined ? {} : { latest_snapshot_id: verdict.latestSnapshotId }),
    hint: "This snapshot is no longer usable for the requested window. Call get_window_state again for this pid/window_id and retry using the fresh observation."
  });
}

function jsonToolResult<T extends object>(value: T): ComputerToolCallResult {
  const record = { ...value } as Readonly<Record<string, unknown>>;
  return {
    content: [{ type: "text", text: JSON.stringify(record) }],
    structuredContent: record,
    isError: false
  };
}

function errorToolResult(code: string, data: Readonly<Record<string, unknown>>): ComputerToolCallResult {
  const value = { ok: false, errorCode: code, data };
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError: true
  };
}

function splitTextChunks(value: string): readonly string[] {
  const characters = Array.from(value);
  if (characters.length <= 400) return [value];
  const chunks: string[] = [];
  for (let offset = 0; offset < characters.length; offset += 400) {
    chunks.push(characters.slice(offset, offset + 400).join(""));
  }
  return chunks;
}

// The Windows driver returns a single plain-text MCP error for a missing or reassigned HWND.
function driverTextFailure(result: ComputerToolCallResult): { message: string } | undefined {
  if (!result.isError || !Array.isArray(result.content) || result.content.length !== 1) return;
  const item: unknown = result.content[0];
  if (isRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
    return { message: boundedText(item["text"], 1024) };
  }
  return;
}

function driverResultPayload(result: ComputerToolCallResult): Record<string, unknown> | undefined {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  if (!Array.isArray(result.content)) return undefined;
  for (const item of result.content) {
    if (!isRecord(item) || item["type"] !== "text" || typeof item["text"] !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(item["text"]);
      if (isRecord(parsed)) return parsed;
    } catch {
      // A non-JSON text block is still a valid driver result.
    }
  }
  return undefined;
}

function readInsertedCharacters(result: ComputerToolCallResult): number | undefined {
  const payload = driverResultPayload(result);
  const value = payload?.["inserted"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function aggregateTypeTextResult(
  inserted: number,
  chunks: number,
  confirmed: boolean
): ComputerToolCallResult {
  return jsonToolResult({
    ok: true,
    inserted,
    chars: inserted,
    chunks,
    outcome: confirmed
      ? { status: "confirmed", next_step: "done" }
      : { status: "unknown", next_step: "verify_state" }
  });
}

function driverResultFailed(result: ComputerToolCallResult, payload = driverResultPayload(result)): boolean {
  if (result.isError === true) return true;
  return payload?.["ok"] === false || payload?.["isError"] === true || payload?.["effect"] === "refused"
    || payload?.["effect"] === "partial" || textInputError(payload) !== undefined;
}

function withoutStepAdvice(data: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { hint: _hint, next_call: _nextCall, ...rest } = data;
  return rest;
}

function computerOutcome(
  name: string,
  value?: Record<string, unknown>
): { status: "confirmed" | "unknown" | "failed"; next_step: "verify_state" | "fresh_state" | "done" } {
  if (outcomeUnknown(value)) {
    return { status: "unknown", next_step: "fresh_state" };
  }
  if (value?.["ok"] === false || value?.["isError"] === true || value?.["effect"] === "refused") {
    return { status: "failed", next_step: "fresh_state" };
  }
  if (name === "verify_state") {
    const confirmed = value?.["status"] === "satisfied" && value["stable"] !== false;
    return {
      status: confirmed ? "confirmed" : value?.["status"] === "unsatisfied" ? "failed" : "unknown",
      next_step: confirmed ? "done" : "fresh_state"
    };
  }
  const confirmed = value?.["effect"] === "confirmed" && !isSelectionOnlyClick(name, value);
  return { status: confirmed ? "confirmed" : "unknown", next_step: "verify_state" };
}

function readDriverSnapshotId(result: ComputerToolCallResult): string | undefined {
  const payload = driverResultPayload(result);
  const direct = payload?.["snapshot_id"];
  if (typeof direct === "string" && direct.trim() !== "") return direct;
  const elements = payload?.["elements"];
  if (!Array.isArray(elements)) return undefined;
  for (const element of elements) {
    if (!isRecord(element) || typeof element["element_token"] !== "string") continue;
    const separator = element["element_token"].indexOf(":");
    if (separator > 0) return element["element_token"].slice(0, separator);
  }
  return undefined;
}

function elementCenter(frame: unknown): ComputerScreenPoint | undefined {
  if (!isRecord(frame)) return undefined;
  const { x, y, w, h } = frame;
  if (typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number" || w <= 0 || h <= 0) {
    return undefined;
  }
  const center = { x: x + w / 2, y: y + h / 2 };
  return Number.isFinite(center.x) && Number.isFinite(center.y) ? center : undefined;
}

const KEY_MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  command: "cmd",
  meta: "cmd",
  super: "win",
  windows: "win",
  control: "ctrl",
  option: "alt",
  opt: "alt"
};

function isTextEntryStep(name: ComputerPublicToolName, arguments_: Readonly<Record<string, unknown>>, windows: boolean): boolean {
  if (name === "type_text" || name === "set_value" || (name === "press_key" && isPrintableKeyPress(arguments_))) return true;
  const keys = shortcutKeys(name, arguments_);
  if ((keys.includes("v") && (keys.includes("cmd") || keys.includes("ctrl")))
    || (keys.includes("insert") && keys.includes("shift"))) return true;
  return windows && name === "hotkey" && keys.some(key => isPrintableKeyPress({ key, modifiers: keys }));
}

function isPrintableKeyPress(arguments_: Readonly<Record<string, unknown>>): boolean {
  const key = typeof arguments_["key"] === "string" ? arguments_["key"] : "";
  if (key.length === 0) return false;
  const modifiers = Array.isArray(arguments_["modifiers"])
    ? arguments_["modifiers"]
        .filter((modifier): modifier is string => typeof modifier === "string")
        .map((modifier) => {
          const normalized = modifier.trim().toLowerCase();
          return KEY_MODIFIER_ALIASES[normalized] ?? normalized;
        })
    : [];
  if (modifiers.includes("cmd") || modifiers.includes("win")) return false;
  if (modifiers.includes("ctrl") && !modifiers.includes("alt")) return false;
  return Array.from(key).length === 1 || key.trim().toLowerCase() === "space";
}

function isSecureElementMetadata(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw["is_password"] === true || raw["isPassword"] === true || raw["secure"] === true || raw["is_secure"] === true) {
    return true;
  }
  for (const field of [raw["role"], raw["subrole"], raw["control_type"], raw["input_type"]]) {
    if (typeof field !== "string") continue;
    const lower = field.toLowerCase();
    if (lower.includes("securetext") || lower.includes("password")) return true;
  }
  return false;
}

function stampSnapshotId(
  result: ComputerToolCallResult,
  snapshotId: string,
  snapshots: ComputerWindowSnapshotTracker,
  trackElementPoints: boolean,
  retainElements: boolean
): ComputerToolCallResult {
  const payload = driverResultPayload(result);
  const stamped: Record<string, unknown> = { ...(payload ?? {}), snapshot_id: snapshotId };
  if (Array.isArray(payload?.["elements"])) {
    const elements = payload["elements"] as unknown[];
    const counts = new Map<string, number>();
    let sawFocus = false;
    let secureFocus = false;
    let secureMissingFocus = false;
    for (const element of elements) {
      if (isRecord(element) && typeof element["element_token"] === "string") {
        const token = element["element_token"];
        counts.set(token, (counts.get(token) ?? 0) + 1);
      }
    }
    stamped["elements"] = elements.map((element) => {
      if (!isRecord(element)) return element;
      const index = typeof element["element_index"] === "number" ? element["element_index"] : undefined;
      const point = trackElementPoints ? elementCenter(element["frame"]) : undefined;
      const secure = isSecureElementMetadata(element);
      const states = [element["focused"], element["is_focused"], element["isFocused"]];
      if (states.includes(true)) {
        sawFocus = true;
        if (secure) secureFocus = true;
      } else if (secure && !states.includes(false)) secureMissingFocus = true;
      // Record index membership even when this platform does not need coordinates.
      if (index !== undefined) snapshots.recordElementPoint(snapshotId, index, point);
      if (secure && index !== undefined) snapshots.recordSecureElement(snapshotId, index);
      if (typeof element["element_token"] !== "string") return element;
      const token = element["element_token"];
      const accepted = counts.get(token) === 1 ? snapshots.registerElement(snapshotId, token, index, point, secure) : undefined;
      const output = { ...element };
      delete output["element_token"];
      return accepted === undefined ? output : { ...output, element_token: accepted };
    });
    if (secureFocus) snapshots.recordSecureFocus(snapshotId, "focused");
    else if (!sawFocus && secureMissingFocus) snapshots.recordSecureFocus(snapshotId, "uncertain");
  }
  // Register all tokens and secure indices before removing duplicate UI metadata.
  return replaceJsonResultPayload(result, retainElements ? stamped : compactWindowTree(stamped));
}

function replaceJsonResultPayload(
  result: ComputerToolCallResult,
  payload: Readonly<Record<string, unknown>>
): ComputerToolCallResult {
  let replaced = false;
  const content = Array.isArray(result.content)
    ? result.content.map((item) => {
        if (replaced || !isRecord(item) || item["type"] !== "text" || typeof item["text"] !== "string") return item;
        try {
          const parsed: unknown = JSON.parse(item["text"]);
          if (!isRecord(parsed)) return item;
          replaced = true;
          return { ...item, text: JSON.stringify(payload) };
        } catch {
          return item;
        }
      })
    : [];
  if (!replaced) content.push({ type: "text", text: JSON.stringify(payload) });
  return { ...result, content, structuredContent: payload };
}

async function endDriverSessionQuietly(entry: SessionEntry, signal?: AbortSignal): Promise<void> {
  if (entry.transportEpoch < 1 || entry.connection.disconnected?.aborted || signal?.aborted) return;
  const stop = new AbortController();
  try {
    const call = entry.connection.callTool("end_session", { session: driverSessionId(entry) }, anySignal(stop.signal, signal));
    await controlledPromise(call, END_SESSION_TIMEOUT_MS, signal);
  } catch {
    // Cleanup is best effort. Closing the transport below must still run.
  } finally {
    stop.abort();
  }
}

function releaseRuntimeSession(entry: SessionEntry, runtime: ComputerRuntime): void {
  if (!entry.runtimeHeld) return;
  entry.runtimeHeld = false;
  runtime.releaseDriverSession();
}

function validateSessionId(value: string): void {
  if (value.trim() === "" || value.length > 1_024 || value.includes("\0")) {
    throw new ComputerToolProviderError("invalid_session");
  }
}

function validateFence(fence: ComputerSessionFence): void {
  validateSessionId(fence.sessionId);
  if (!Number.isSafeInteger(fence.generation) || fence.generation < 1) {
    throw new ComputerToolProviderError("stale_session");
  }
  boundedToken(fence.token);
}

function boundedToken(value: string): string {
  if (value.trim() === "" || value.length > 1_024 || value.includes("\0")) {
    throw new ComputerToolProviderError("invalid_session");
  }
  return value;
}

function validateToolName(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(value)) {
    throw new ComputerToolProviderError("unknown_tool");
  }
}

function boundedCursor(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (value.length > 8_192 || value.includes("\0")) throw new ComputerToolProviderError("catalog_too_large");
  return value;
}

function boundedText(value: string, maximumLength: number): string {
  return value.replace(/\0/gu, "").slice(0, maximumLength);
}

function argumentLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 4 * 1024 * 1024) {
    throw new RangeError("Computer tool argument limit must be between one byte and four MiB.");
  }
  return value;
}

function providerTimeout(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 60 * 60 * 1_000) {
    throw new RangeError(`${label} must be between one millisecond and one hour.`);
  }
  return value;
}

function anySignal(sessionSignal: AbortSignal, requestSignal: AbortSignal | undefined): AbortSignal {
  return requestSignal === undefined
    ? sessionSignal
    : AbortSignal.any([sessionSignal, requestSignal]);
}

class ComputerDeadlineError extends Error {}

async function controlledPromise<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted === true) throw abortError();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ComputerDeadlineError("Computer automation connection timed out.")), timeoutMs);
  });
  const aborted = signal === undefined ? undefined : new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race(aborted === undefined ? [promise, timeout] : [promise, timeout, aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort)).catch(() => undefined);
  });
}

async function closeQuietly(connection: ComputerMcpConnection): Promise<void> {
  await connection.close().catch(() => undefined);
}

function abortError(): Error {
  return new DOMException("The computer automation request was cancelled.", "AbortError");
}

function isAbortError(value: unknown): boolean {
  return value instanceof Error && value.name === "AbortError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function providerErrorMessage(code: ComputerToolProviderError["code"], toolName?: string): string {
  if (code === "invalid_session") return "Computer automation Session ID is invalid.";
  if (code === "stale_session") return "Computer automation Session is closed or fenced.";
  if (code === "connect_failed") return "Computer automation transport could not connect.";
  if (code === "transport_failed") return "Computer automation transport failed.";
  if (code === "action_outcome_unknown") {
    return "Computer automation input outcome is unknown. The input was not replayed; observe before continuing.";
  }
  if (code === "unknown_tool") return toolName === undefined
    ? "Computer automation tool name is invalid."
    : `Computer automation tool '${toolName}' is unavailable.`;
  if (code === "catalog_too_large") return "Computer automation tool catalog exceeded its bound.";
  if (code === "driver_incompatible") {
    return "The installed computer driver does not accept this operation's contract. No action was dispatched.";
  }
  if (code === "stale_snapshot") return "Computer automation window snapshot is stale.";
  return "Computer automation tool arguments are invalid.";
}
