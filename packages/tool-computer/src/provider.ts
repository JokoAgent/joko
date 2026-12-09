import { randomUUID } from "node:crypto";
import { constants as fileConstants, promises as fileSystem, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  COMPUTER_PUBLIC_TOOLS,
  COMPUTER_POSTCHECK_ACTIONS,
  ComputerToolArgumentError,
  isComputerPublicToolName,
  normalizeComputerToolArguments,
  computerPublicTool,
  type ComputerPublicToolName
} from "./catalog.js";
import { safeComputerEnvironment } from "./process-runner.js";
import { ComputerRuntime } from "./runtime.js";
import { ComputerWindowSnapshotTracker, type ComputerScreenPoint, type ComputerWindowObservationScope } from "./snapshot-tracker.js";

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
  /** Product-owned admission for every physical primitive, including text
   * chunks and replay steps. Never supplied by native tool arguments. */
  readonly assertInputCurrent?: () => void;
  /** Prepare the exact captured PNG for the current tool result before its snapshot is published. */
  readonly prepareObservationImage?: (png: Uint8Array, assertCurrent: () => void) => Promise<void>;
}

export interface ComputerMcpToolPage {
  readonly tools: readonly ComputerToolDescriptor[];
  readonly nextCursor?: string;
}

export interface ComputerMcpConnection {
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
  readonly checkSecureInputTarget?: (target: ComputerSecureInputTarget, signal: AbortSignal, assertCurrent: () => void) => Promise<boolean>;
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

interface SessionEntry {
  readonly fence: ComputerSessionFence;
  connection: ComputerMcpConnection;
  readonly abort: AbortController;
  tail: Promise<void>;
  closed: boolean;
  transportEpoch: number;
  readonly snapshots: ComputerWindowSnapshotTracker;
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

type FollowupObservation = "automatic" | { readonly screenshot?: ManagedWindowScreenshot };
type WindowObservationArguments = Record<string, unknown> & { readonly pid: number; readonly window_id: number };

const MAXIMUM_TOOL_PAGES = 16;
const MAXIMUM_TOOLS = 2_048;
const PUBLIC_POSIX_INSTALL_URL = "https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh";
const PUBLIC_WINDOWS_INSTALL_URL = "https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.ps1";
const LIGHTWEIGHT_REQUEST_TIMEOUT_MS = 10_000;
const LIGHTWEIGHT_TIMEOUT_RETRY_TOOLS = new Set<ComputerPublicToolName>([
  "get_screen_size",
  "get_cursor_position",
  "get_agent_cursor_state",
  "move_cursor"
]);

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
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #openings = new Map<string, Promise<SessionEntry>>();
  readonly #closings = new Map<string, Promise<void>>();
  readonly #generations = new Map<string, number>();
  #closingAll: Promise<void> | undefined;
  #namedRunSequence = 0;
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
    this.#checkSecureInputTarget = (options.platform ?? process.platform) === "darwin" ? options.checkSecureInputTarget : undefined;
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
    if (existing !== undefined && !existing.closed) return existing.fence;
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
    const entry = this.#requireSession(fence);
    this.#sessionGoals.delete(fence.sessionId);
    this.#sessions.delete(fence.sessionId);
    entry.closed = true;
    entry.abort.abort();
    const closing = entry.tail.catch(() => undefined).then(async () => {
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
    const retirement = opening.then(async opened => {
      if (this.#sessions.get(sessionId) === opened) await this.closeSession(opened.fence);
    }, () => undefined);
    this.#closings.set(sessionId, retirement);
    try { await retirement; }
    finally { if (this.#closings.get(sessionId) === retirement) this.#closings.delete(sessionId); }
  }

  async #closeAllNow(): Promise<void> {
    await Promise.all([...this.#openings.values()].map((opening) => opening.catch(() => undefined)));
    const entries = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const entry of entries) {
      entry.closed = true;
      entry.abort.abort();
    }
    await Promise.all(entries.map(async (entry) => {
      await entry.tail.catch(() => undefined);
      await endDriverSessionQuietly(entry);
      await closeQuietly(entry.connection);
      releaseRuntimeSession(entry, this.#runtime);
    }));
    await Promise.all([...this.#closings.values()].map((closing) => closing.catch(() => undefined)));
  }

  async #createSession(fence: ComputerSessionFence, signal: AbortSignal | undefined): Promise<SessionEntry> {
    const connection = this.#newConnection(fence.sessionId);
    try {
      await connection.connect(signal);
      signal?.throwIfAborted();
    } catch (error) {
      await closeQuietly(connection);
      if (isAbortError(error)) throw error;
      throw new ComputerToolProviderError("connect_failed");
    }
    this.#runtime.retainDriverSession();
    return {
      fence,
      connection,
      abort: new AbortController(),
      tail: Promise.resolve(),
      closed: false,
      transportEpoch: 1,
      snapshots: new ComputerWindowSnapshotTracker(this.#idFactory),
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

  #requireSession(fence: ComputerSessionFence): SessionEntry {
    validateFence(fence);
    const entry = this.#sessions.get(fence.sessionId);
    if (
      entry === undefined
      || entry.closed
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
      if (error instanceof ComputerToolProviderError) throw error;
      const stale = isStaleComputerTransportError(error);
      const timedOut = isComputerTimeoutError(error);
      if (options.mutation === true) {
        if (options.retainOnUnknownAction !== true) this.#retireSessionEntry(entry);
        throw new ComputerToolProviderError("action_outcome_unknown");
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
      if (error instanceof ComputerToolProviderError) throw error;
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
      await replacement.connect(signal);
      this.#assertCurrent(entry);
      signal.throwIfAborted();
    } catch (error) {
      if (replacement !== undefined) await closeQuietly(replacement);
      if (isAbortError(error) || error instanceof ComputerToolProviderError) throw error;
      throw new ComputerToolProviderError("connect_failed", undefined, error);
    }
    entry.connection = replacement;
    entry.transportEpoch += 1;
    entry.snapshots.resetTransportReferences();
    entry.driverTools = undefined;
    entry.cursorMotion = "pending";
    entry.cursorStyle = "pending";
    return replacement;
  }

  #retireSessionEntry(entry: SessionEntry): void {
    if (this.#sessions.get(entry.fence.sessionId) === entry) {
      this.#sessions.delete(entry.fence.sessionId);
    }
    entry.closed = true;
    entry.abort.abort();
    releaseRuntimeSession(entry, this.#runtime);
    void endDriverSessionQuietly(entry).finally(() => closeQuietly(entry.connection));
  }

  async #callPublicTool(
    entry: SessionEntry,
    name: ComputerPublicToolName,
    arguments_: Record<string, unknown>,
    signal: AbortSignal | undefined,
    context: ComputerToolCallContext = {},
    followup?: FollowupObservation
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
      return this.#replayTrajectory(entry, arguments_, signal, workspaceRoot, assertInputCurrent);
    }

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
    if (expected !== undefined && typeof arguments_["window_id"] !== "number") return errorToolResult("INVALID_ARGS", { message: "Postcondition requires an exact window." });
    let observationArgs: WindowObservationArguments | undefined;
    if (isRecord(observe)) {
      const pid = arguments_["pid"];
      const windowId = arguments_["window_id"];
      if (typeof pid !== "number" || typeof windowId !== "number") {
        return errorToolResult("INVALID_ARGS", { message: "Observe requires an exact window or a fresh element snapshot identifying it." });
      }
      observationArgs = { ...entry.snapshots.observationScope(pid, windowId), ...observe, pid, window_id: windowId,
        include_screenshot: observe["include_screenshot"] === true };
    }
    if (name === "verify_state") invalidateWindowObservation(entry, name, arguments_);

    const isTextInput = name === "type_text"
      || name === "set_value"
      || (name === "press_key" && isPrintableKeyPress(arguments_));
    if (isTextInput) {
      const index = typeof arguments_["element_index"] === "number" ? arguments_["element_index"] : element?.index;
      const observedSecure = element?.secure === true
        || (typeof snapshot === "string" && typeof index === "number" && entry.snapshots.isSecureElement(snapshot, index));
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
          ? entry.snapshots.elementPoint(snapshot, index) : undefined);
        if (point !== undefined) secureTarget = { pid, point };
      }
    }

    const chunks = name === "type_text" && typeof arguments_["text"] === "string"
      ? splitTextChunks(arguments_["text"])
      : undefined;
    let nextChunk = 0;
    let inserted = 0;
    let refusedSecureInput = false;
    let dispatched = false;
    const managedScreenshot = name === "get_window_state" && arguments_["include_screenshot"] !== false
      && typeof arguments_["screenshot_out_file"] !== "string";

    let result: ComputerToolCallResult;
    try {
      result = await this.#withReconnect<ComputerToolCallResult>(entry, signal, async (connection, operationSignal) => {
        entry.driverTools ??= await this.#readToolCatalog(connection, operationSignal);
        if (this.#decorateCursor) await initializeCursorDecoration(entry, connection, name, operationSignal);
        if (managedScreenshot) return this.#callManagedWindowScreenshot(entry, connection, arguments_, operationSignal, context);
        const dispatch = async (prepared: Record<string, unknown>): Promise<ComputerToolCallResult> => {
          if (observationArgs !== undefined || followup !== undefined && followup !== "automatic") {
            operationSignal.throwIfAborted();
            this.#assertCurrent(entry);
          }
          assertInputCurrent?.();
          if (secureTarget !== undefined && checkSecureInputTarget !== undefined) {
            const assertCurrent = () => {
              if (operationSignal.aborted) throw abortError();
              assertInputCurrent?.();
            };
            if (operationSignal.aborted) throw abortError();
            const secure = await checkSecureInputTarget(secureTarget, operationSignal, assertCurrent).catch(() => false);
            assertCurrent();
            if (secure) {
              refusedSecureInput = true;
              return errorToolResult("SECURE_FIELD", {
                tool: name,
                message: "The target is a password field.",
                hint: "Use request_input_handoff with this process and window so the owner can fill it. Leave the window alone until the handoff ends.",
                ...(chunks !== undefined && inserted > 0
                  ? { inserted_chars: inserted, remaining_chars: Array.from(arguments_["text"] as string).length - inserted } : {})
              });
            }
          }
          dispatched = true;
          return callDriverTool(connection, name, prepared, operationSignal);
        };
        if (chunks === undefined || chunks.length === 1) {
          const prepared = prepareDriverArguments(entry, name, arguments_);
          const response = await dispatch(prepared);
          const stale = staleToolResult(response);
          if (stale !== undefined) throw new StaleTransportError(stale);
          if (chunks !== undefined && !driverResultFailed(response)) {
            const characterCount = readInsertedCharacters(response) ?? Array.from(chunks[0] ?? "").length;
            return aggregateTypeTextResult(characterCount, 1, Array.from(arguments_["text"] as string).length);
          }
          return response;
        }
        while (nextChunk < chunks.length) {
          const chunk = chunks[nextChunk]!;
          const prepared = prepareDriverArguments(entry, name, {
            ...arguments_,
            text: chunk
          });
          const response = await dispatch(prepared);
          const stale = staleToolResult(response);
          if (stale !== undefined) throw new StaleTransportError(stale);
          if (driverResultFailed(response)) return response;
          inserted += readInsertedCharacters(response) ?? Array.from(chunk).length;
          nextChunk += 1;
          if ((readInsertedCharacters(response) ?? Array.from(chunk).length) < Array.from(chunk).length) {
            return aggregateTypeTextResult(inserted, nextChunk, Array.from(arguments_["text"] as string).length);
          }
        }
        return aggregateTypeTextResult(inserted, chunks.length, Array.from(arguments_["text"] as string).length);
      }, {
        mutation: computerPublicTool(name)?.annotations?.["readOnlyHint"] !== true,
        retryTimeout: LIGHTWEIGHT_TIMEOUT_RETRY_TOOLS.has(name),
        retainOnUnknownAction: observationArgs !== undefined,
        singleRead: followup !== undefined && followup !== "automatic",
        beforeReconnect: async (error) => {
          const fallback = await this.#fallbackAfterFailure(name, arguments_, error, signal);
          return fallback === undefined
            ? { handled: false }
            : { handled: true, value: fallback };
        }
      });
      if (managedScreenshot) {
        signal?.throwIfAborted();
        this.#assertCurrent(entry);
        assertInputCurrent?.();
      }
    } catch (error) {
      invalidateWindowObservation(entry, name, arguments_);
      if (observationArgs !== undefined && dispatched) invalidateWindowObservation(entry, "get_window_state", observationArgs);
      if (error instanceof ComputerToolProviderError && error.code === "action_outcome_unknown") {
        const unknown = { ...jsonToolResult({ ok: false, errorCode: "ACTION_OUTCOME_UNKNOWN",
          outcome: { status: "unknown", next_step: "fresh_state" },
          ...(chunks !== undefined && inserted > 0 ? { inserted_chars: inserted, remaining_chars: Array.from(arguments_["text"] as string).length - inserted } : {}) }), isError: true };
        if (observationArgs !== undefined) {
          if (dispatched) return this.#observeAfterAction(entry, observationArgs, unknown, signal, context, true);
          if (!entry.closed) this.#retireSessionEntry(entry);
          return unknown;
        }
        return this.#postcheck(entry, name, arguments_, expected, unknown, signal);
      }
      const fallback = await this.#fallbackAfterFailure(name, arguments_, error, signal);
      if (fallback !== undefined) return fallback;
      throw error;
    }

    if (driverResultFailed(result)) {
      if (!refusedSecureInput || inserted > 0) invalidateWindowObservation(entry, name, arguments_);
      return { ...result, isError: true };
    }
    if (observationArgs !== undefined) return this.#observeAfterAction(entry, observationArgs, result, signal, context);
    if (name === "verify_state") {
      const payload = driverResultPayload(result);
      const confirmed = payload?.["status"] === "satisfied" && payload["stable"] !== false;
      return { ...result, isError: !confirmed, structuredContent: { ...payload, ok: confirmed } };
    }
    if (name === "list_windows") {
      const payload = driverResultPayload(result);
      if (payload === undefined) return result;
      if (payload["source"] === "win32_fallback") return result;
      const enriched = await this.#runtime.enrichWindows(payload, arguments_, { signal });
      return replaceJsonResultPayload(result, enriched);
    }
    if (name !== "get_window_state") {
      const payload = driverResultPayload(result);
      const declaredUnknown = (typeof payload?.["effect"] === "string" && payload["effect"] !== "confirmed")
        || (isRecord(payload?.["outcome"]) && payload["outcome"]["status"] === "unknown");
      return COMPUTER_POSTCHECK_ACTIONS.has(name) && (expected !== undefined || declaredUnknown)
        ? this.#postcheck(entry, name, arguments_, expected, result, signal)
        : result;
    }
    const processId = arguments_["pid"];
    const windowId = arguments_["window_id"];
    if (typeof processId !== "number" || typeof windowId !== "number") return result;
    const payload = driverResultPayload(result);
    if (followup !== undefined && followup !== "automatic") {
      const screenshot = followup.screenshot;
      if (payload === undefined || failedActionObservation(payload, processId, windowId, screenshot !== undefined)) {
        entry.snapshots.invalidate(processId, windowId);
        return errorToolResult("OBSERVATION_UNAVAILABLE", {});
      }
      return this.#attachWindowScreenshot(entry, result, screenshot, signal, context);
    }
    if (payload === undefined || windowObservationMismatch(payload, processId, windowId)) {
      entry.snapshots.invalidate(processId, windowId);
      return errorToolResult("OBSERVATION_UNAVAILABLE", {});
    }
    if (payload["degraded"] === true || payload["frame_valid"] === false ||
        failedScreenshotObservation(payload, arguments_["include_screenshot"] !== false)) {
      entry.snapshots.invalidate(processId, windowId);
      return { ...result, isError: true };
    }
    if (followup === "automatic") {
      entry.snapshots.invalidate(processId, windowId);
      return result;
    }
    return this.#registerWindowObservation(entry, result, { ...arguments_, pid: processId, window_id: windowId });
  }

  async #callManagedWindowScreenshot(entry: SessionEntry, connection: ComputerMcpConnection, arguments_: Record<string, unknown>,
    signal: AbortSignal, context: ComputerToolCallContext): Promise<ComputerToolCallResult> {
    const screenshot = await createManagedWindowScreenshot();
    try {
      const prepared = prepareDriverArguments(entry, "get_window_state", { ...arguments_, screenshot_out_file: screenshot.path });
      signal.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
      const original = await callDriverTool(connection, "get_window_state", prepared, signal);
      const stale = staleToolResult(original);
      if (stale !== undefined) throw new StaleTransportError(stale);
      const payload = driverResultPayload(original);
      if (payload === undefined) return original;
      const { screenshot_file_path: reportedScreenshot, ...safePayload } = payload;
      const result = Object.hasOwn(payload, "screenshot_file_path") ? replaceJsonResultPayload(original, safePayload) : original;
      if (driverResultFailed(result) || payload["degraded"] === true || payload["frame_valid"] === false
        || failedScreenshotObservation(payload, true)) return result;
      const { pid, window_id: windowId } = arguments_;
      if (typeof pid === "number" && typeof windowId === "number" && windowObservationMismatch(payload, pid, windowId)) {
        return errorToolResult("OBSERVATION_UNAVAILABLE", {});
      }
      return await this.#attachWindowScreenshot(entry, result, screenshot, signal, context, typeof reportedScreenshot !== "string");
    } finally {
      await removeManagedWindowScreenshot(screenshot);
    }
  }

  async #attachWindowScreenshot(entry: SessionEntry, result: ComputerToolCallResult, screenshot: ManagedWindowScreenshot | undefined,
    signal: AbortSignal | undefined, context: ComputerToolCallContext, allowMissing = false): Promise<ComputerToolCallResult> {
    const assertCurrent = () => {
      signal?.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
    };
    assertCurrent();
    if (screenshot === undefined) return result;
    const png = await readManagedWindowScreenshot(screenshot, allowMissing);
    assertCurrent();
    if (png === undefined) return result;
    if (context.prepareObservationImage === undefined) return { ...result, observationImage: png };
    await context.prepareObservationImage(png, assertCurrent);
    assertCurrent();
    return result;
  }

  #registerWindowObservation(entry: SessionEntry, result: ComputerToolCallResult, args: WindowObservationArguments): ComputerToolCallResult {
    const driverSnapshotId = readDriverSnapshotId(result);
    const snapshotId = entry.snapshots.record(args.pid, args.window_id, driverSnapshotId, windowObservationScope(args));
    if (driverSnapshotId !== undefined) entry.snapshots.registerAlias(snapshotId, driverSnapshotId);
    return stampSnapshotId(result, snapshotId, entry.snapshots, this.#checkSecureInputTarget !== undefined);
  }

  async #observeAfterAction(entry: SessionEntry, arguments_: WindowObservationArguments, result: ComputerToolCallResult,
    signal: AbortSignal | undefined, context: ComputerToolCallContext, reconnect = false): Promise<ComputerToolCallResult> {
    invalidateWindowObservation(entry, "get_window_state", arguments_);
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
      if (arguments_["include_screenshot"] === true) screenshot = await createManagedWindowScreenshot();
      const readArgs = { ...arguments_, ...(screenshot === undefined ? {} : { screenshot_out_file: screenshot.path }) };
      observed = await this.#callPublicTool(entry, "get_window_state", readArgs, readSignal, context,
        screenshot === undefined ? {} : { screenshot });
    } catch {
      if (needsReconnect && !entry.closed) this.#retireSessionEntry(entry);
      if (signal?.aborted === true) throw abortError();
    } finally {
      if (screenshot !== undefined) await removeManagedWindowScreenshot(screenshot);
    }
    try {
      readSignal.throwIfAborted();
      this.#assertCurrent(entry);
      context.assertInputCurrent?.();
    } catch {
      observed = undefined;
    }
    if (signal?.aborted === true) throw abortError();
    const state = observed === undefined || observed.isError === true ? undefined
      : driverResultPayload(this.#registerWindowObservation(entry, observed, arguments_));
    const snapshotId = state?.["snapshot_id"];
    const data = state === undefined ? undefined : { ...state };
    if (data !== undefined && screenshot !== undefined) delete data["screenshot_file_path"];
    const observation = typeof snapshotId === "string" && data !== undefined
      ? { ok: true, tool: "get_window_state", snapshot_id: snapshotId, data }
      : { ok: false, tool: "get_window_state", errorCode: "OBSERVATION_UNAVAILABLE", next_step: "get_window_state" };
    const payload: Record<string, unknown> = driverResultPayload(result) ?? { result: result.toolResult ?? result.content ?? null };
    const image = typeof snapshotId === "string" ? observed?.observationImage : undefined;
    return { ...jsonToolResult({ ...payload, outcome: payload["outcome"] ?? computerOutcome("action", payload), observation }),
      isError: result.isError === true, ...(image === undefined ? {} : { observationImage: image }) };
  }

  async #postcheck(entry: SessionEntry, name: ComputerPublicToolName, arguments_: Record<string, unknown>,
    expected: unknown, result: ComputerToolCallResult, signal?: AbortSignal): Promise<ComputerToolCallResult> {
    if (!COMPUTER_POSTCHECK_ACTIONS.has(name) || signal?.aborted === true) return result;
    const pid = arguments_["pid"];
    const window = arguments_["window_id"];
    const tool = typeof pid !== "number" || typeof window !== "number" ? "list_windows"
      : expected === undefined ? "get_window_state" : "verify_state";
    const readArgs: Record<string, unknown> = tool === "list_windows" ? { ...(typeof pid === "number" ? { pid } : {}) }
      : { pid, window_id: window, include_screenshot: false,
        ...(expected === undefined ? {} : { expect: expected, timeout_ms: 1_500, stable_samples: 2 }) };
    let checked: ComputerToolCallResult;
    try {
      signal?.throwIfAborted();
      const reader = entry.closed ? this.#requireSession(await this.openSession(entry.fence.sessionId, signal)) : entry;
      invalidateWindowObservation(reader, "get_window_state", readArgs);
      checked = await controlledPromise(this.#callPublicTool(reader, tool, readArgs,
        AbortSignal.any([reader.abort.signal, ...(signal === undefined ? [] : [signal]), AbortSignal.timeout(2_000)]),
        {}, "automatic"), 2_000, signal);
      // Automatic evidence never becomes a reusable element observation.
      invalidateWindowObservation(reader, "get_window_state", readArgs);
    } catch (error) {
      if (isAbortError(error) && signal !== undefined && Boolean(signal.aborted)) throw error;
      checked = errorToolResult("POSTCHECK_UNAVAILABLE", {});
    }
    const payload = driverResultPayload(result) ?? {};
    let data: Record<string, unknown> = driverResultPayload(checked) ?? {};
    if (tool === "get_window_state" && checked.isError !== true) {
      const { snapshot_id: _snapshotId, elements: _elements, ...sanitized } = data;
      data = sanitized;
    }
    const checkOutcome = computerOutcome("verify_state", data);
    const outcome = expected !== undefined && payload["errorCode"] !== "ACTION_OUTCOME_UNKNOWN"
      && !(typeof payload["remaining_chars"] === "number" && payload["remaining_chars"] > 0)
      ? checkOutcome : computerOutcome(name, payload);
    const final = jsonToolResult({ ...payload, outcome,
      postcheck: {
        ok: checked.isError !== true,
        tool,
        data,
        reusable_snapshot: false,
        next_step: "get_window_state",
        ...(tool === "get_window_state" && checked.isError !== true
          ? { hint: "Post-action evidence only; snapshot_id is omitted because this read is not reusable for element actions. Pass observe:{} on the action or call get_window_state for fresh element tokens." }
          : {})
      } });
    return { ...final, isError: result.isError === true || (expected !== undefined && outcome.status !== "confirmed") };
  }

  async #fallbackAfterFailure(
    name: ComputerPublicToolName,
    arguments_: Readonly<Record<string, unknown>>,
    error: unknown,
    signal: AbortSignal | undefined
  ): Promise<ComputerToolCallResult | undefined> {
    try {
      if (
        (name === "get_screen_size" || name === "get_cursor_position")
        && shouldUseCliFallbackAfterError(error)
      ) {
        const fallback = await this.#runtime.callCliFallback(name, { signal });
        return fallback === undefined ? undefined : jsonToolResult(fallback);
      }
      if (
        (name === "list_windows" || name === "list_apps")
        && this.#runtime.platformSummary().platform === "win32"
        && shouldUseWindowsFallbackAfterError(error)
      ) {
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
    } catch (fallbackError) {
      if (isAbortError(fallbackError)) throw fallbackError;
    }
    return undefined;
  }

  async #replayTrajectory(
    entry: SessionEntry,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    workspaceRoot: string | undefined,
    assertInputCurrent?: () => void
  ): Promise<ComputerToolCallResult> {
    const prepared = await prepareTrajectory(arguments_, signal, workspaceRoot);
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
      let result: ComputerToolCallResult;
      try {
        result = await this.#callPublicTool(entry, action.tool, action.arguments, signal, { workspaceRoot, assertInputCurrent });
      } catch (error) {
        if (isAbortError(error)) throw error;
        result = errorToolResult("COMPUTER_DRIVER_ERROR", { message: "Recorded action failed." });
      }
      const summaryBudget = Math.max(0, Math.min(2_048, 64 * 1024 - summaryCharacters));
      const summary = summarizeToolResult(result, summaryBudget);
      summaryCharacters += summary.length;
      const ok = !driverResultFailed(result);
      turns.push({ turn: action.turn, tool: action.tool, ok, result_summary: summary });
      if (ok) {
        succeeded += 1;
      } else {
        failed += 1;
        firstFailure ??= { turn: action.turn, tool: action.tool, error: summary };
        if (prepared.stopOnError) break;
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

function callDriverTool(
  connection: ComputerMcpConnection,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>,
  signal: AbortSignal
): Promise<ComputerToolCallResult> {
  const call = connection.callTool(name, arguments_, signal);
  return LIGHTWEIGHT_TIMEOUT_RETRY_TOOLS.has(name)
    ? controlledPromise(call, LIGHTWEIGHT_REQUEST_TIMEOUT_MS, signal)
    : call;
}

class SdkComputerMcpConnection implements ComputerMcpConnection {
  readonly #input: ComputerMcpConnectionFactoryInput;
  readonly #transport: StdioClientTransport;
  readonly #client: Client;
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
  }

  async connect(signal?: AbortSignal): Promise<void> {
    await controlledPromise(
      this.#client.connect(this.#transport),
      this.#input.startupTimeoutMs,
      signal
    );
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
  get_window_state: ["screenshot_out_file"],
  click: ["debug_image_out"],
  start_recording: ["output_dir"]
};

async function prepareTrajectory(
  arguments_: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
  workspaceRoot: string | undefined
): Promise<PreparedTrajectory> {
  const directory = arguments_["dir"];
  if (typeof directory !== "string") return trajectoryValidationError("Trajectory directory is missing.");
  try {
    const trajectoryRoot = await fileSystem.realpath(directory);
    const actionPathRoot = workspaceRoot === undefined
      ? trajectoryRoot
      : await fileSystem.realpath(workspaceRoot);
    if (!pathWithin(trajectoryRoot, actionPathRoot)) {
      return trajectoryValidationError("Trajectory directory leaves the active workspace.");
    }
    const directoryStat = await fileSystem.lstat(trajectoryRoot);
    if (!directoryStat.isDirectory()) return trajectoryValidationError("Trajectory path is not a directory.");
    const turns: string[] = [];
    let entries = 0;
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
      if (!isComputerPublicToolName(decoded["tool"])) {
        return trajectoryValidationError("Recorded tool is not part of the public catalog.", turn);
      }
      const rawArguments = decoded["arguments"] ?? {};
      if (!isRecord(rawArguments)) return trajectoryValidationError("Recorded arguments must be an object.", turn);
      let normalized: Record<string, unknown>;
      try {
        normalized = normalizeComputerToolArguments(decoded["tool"], rawArguments);
      } catch {
        return trajectoryValidationError("Recorded arguments do not match the current schema.", turn);
      }
      const safeArguments = await constrainTrajectoryActionPaths(
        actionPathRoot,
        decoded["tool"],
        normalized
      );
      if (safeArguments === undefined) {
        return trajectoryValidationError("Recorded action path leaves the trajectory directory.", turn);
      }
      actions.push({ turn, tool: decoded["tool"], arguments: safeArguments });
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
      // The workspace root is canonical, while a recorded absolute path can
      // retain an equivalent symlink spelling (for example, a CI temp path).
      // The nearest-existing-ancestor check below is the authoritative
      // boundary: it accepts that alias but still rejects traversal and
      // existing or missing descendants reached through an escaping symlink.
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

function summarizeToolResult(result: ComputerToolCallResult, maximumCharacters: number): string {
  if (maximumCharacters <= 0) return "";
  const payload = driverResultPayload(result);
  let text = payload === undefined ? "" : JSON.stringify(payload);
  if (text === "" && Array.isArray(result.content)) {
    const item = result.content.find((candidate) => isRecord(candidate) && candidate["type"] === "text");
    if (isRecord(item) && typeof item["text"] === "string") text = item["text"];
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
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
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
  if (name === "get_agent_cursor_state") {
    prepared["cursor_id"] = session;
    delete prepared["session"];
  } else if (name === "move_cursor") {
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

function prepareDriverArguments(entry: SessionEntry, name: ComputerPublicToolName, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const schema = entry.driverTools?.find((tool) => tool.name === name)?.inputSchema;
  if (schema === undefined || !isRecord(schema["properties"])) throw new ComputerToolProviderError("driver_incompatible", name);
  const properties = schema["properties"];
  const prepared = driverDispatchArguments(name, input);
  // These are host-owned lifecycle identifiers, never caller-selected scopes.
  delete prepared["session"];
  delete prepared["cursor_id"];
  const scoped = withDriverSession(entry, name, prepared);
  for (const field of ["session", "cursor_id"]) if (Object.hasOwn(properties, field) && scoped[field] !== undefined) prepared[field] = scoped[field];
  if (Object.hasOwn(properties, "session")) prepared["session"] = driverSessionId(entry);
  if (name === "get_window_state") {
    if (!Object.hasOwn(properties, "include_screenshot")) throw new ComputerToolProviderError("driver_incompatible", name);
    prepared["include_screenshot"] ??= true;
    if (Object.hasOwn(properties, "max_elements")) prepared["max_elements"] ??= 200;
    if (Object.hasOwn(properties, "max_depth")) prepared["max_depth"] ??= 15;
    // Current drivers default to Markdown; registration needs the structured
    // rows as well as the model-facing tree from this exact observation.
    if (Object.hasOwn(properties, "tree_format")) prepared["tree_format"] = "both";
    else delete prepared["tree_format"];
    if (!Object.hasOwn(properties, "since")) delete prepared["since"];
  }
  const element = typeof input["element_token"] === "string" ? entry.snapshots.element(input["element_token"]) : undefined;
  const id = typeof input["snapshot_id"] === "string" ? input["snapshot_id"] : element?.snapshotId;
  const reference = id === undefined ? undefined : entry.snapshots.reference(id);
  if (element !== undefined) prepared["element_token"] = element.token;
  if (reference !== undefined) {
    prepared["window_id"] ??= reference.windowId;
    if (Object.hasOwn(properties, "snapshot_id") && reference.driverSnapshotId !== undefined) prepared["snapshot_id"] = reference.driverSnapshotId;
  }
  if (prepared["element_index"] !== undefined && !Object.hasOwn(properties, "element_index")
    && Object.hasOwn(properties, "element_token")) {
    if (prepared["element_token"] === undefined) {
      if (reference?.driverSnapshotId === undefined) throw new ComputerToolProviderError("driver_incompatible", name);
      prepared["element_token"] = `${reference.driverSnapshotId}:${prepared["element_index"]}`;
    }
    delete prepared["element_index"];
  }
  if (prepared["element_index"] !== undefined && Object.hasOwn(properties, "snapshot_id") && prepared["snapshot_id"] === undefined && prepared["element_token"] === undefined) {
    throw new ComputerToolProviderError("driver_incompatible", name);
  }
  for (const [key, value] of Object.entries(prepared)) {
    const property = properties[key];
    if (key === "delivery_mode" && property === undefined && schema["additionalProperties"] === false) {
      delete prepared[key];
      continue;
    }
    if (schema["additionalProperties"] === false && property === undefined) throw new ComputerToolProviderError("driver_incompatible", name);
    if (isRecord(property) && Array.isArray(property["enum"]) && !property["enum"].includes(value)) throw new ComputerToolProviderError("driver_incompatible", name);
  }
  for (const required of Array.isArray(schema["required"]) ? schema["required"] : []) {
    if (typeof required !== "string" || prepared[required] === undefined) throw new ComputerToolProviderError("driver_incompatible", name);
  }
  return prepared;
}

async function createManagedWindowScreenshot(): Promise<ManagedWindowScreenshot> {
  const directory = await fileSystem.mkdtemp(join(await fileSystem.realpath(tmpdir()), "joko-computer-observation-"));
  const directoryInfo = await fileSystem.lstat(directory);
  return { directory, directoryInfo, path: join(directory, "window.png") };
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
  if (!before.isFile() || before.nlink !== 1 || before.size <= pngSignature.length || before.size > maximumBytes
    || await fileSystem.realpath(output.path) !== output.path) throw unavailable();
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
    if (offset !== opened.size || !bytes.subarray(0, pngSignature.length).equals(pngSignature)
      || !sameScreenshotFile(opened, await handle.stat()) || !sameScreenshotFile(opened, await fileSystem.lstat(output.path))
      || !await isManagedScreenshotDirectory(output)) throw unavailable();
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function sameScreenshotFile(before: Stats, after: Stats): boolean {
  return after.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function isManagedScreenshotDirectory(output: ManagedWindowScreenshot): Promise<boolean> {
  const current = await fileSystem.lstat(output.directory);
  return current.isDirectory() && current.dev === output.directoryInfo.dev && current.ino === output.directoryInfo.ino
    && await fileSystem.realpath(output.directory) === output.directory;
}

async function removeManagedWindowScreenshot(output: ManagedWindowScreenshot): Promise<void> {
  if (!await isManagedScreenshotDirectory(output).catch(() => false)) return;
  await fileSystem.unlink(output.path).catch(() => undefined);
  await fileSystem.rmdir(output.directory).catch(() => undefined);
}

function windowObservationScope(args: Readonly<Record<string, unknown>>): ComputerWindowObservationScope {
  const { query, max_elements, max_depth } = args;
  return { ...(typeof query === "string" ? { query } : {}),
    ...(typeof max_elements === "number" ? { max_elements } : {}), ...(typeof max_depth === "number" ? { max_depth } : {}) };
}

function windowObservationMismatch(payload: Record<string, unknown>, pid: number, windowId: number): boolean {
  const window = isRecord(payload["window"]) ? payload["window"] : undefined;
  return [payload["pid"], window?.["pid"]].some(value => typeof value === "number" && value !== pid)
    || [payload["window_id"], window?.["window_id"], window?.["id"]].some(value => typeof value === "number" && value !== windowId);
}

function failedActionObservation(payload: Record<string, unknown>, pid: number, windowId: number, screenshot: boolean): boolean {
  if (windowObservationMismatch(payload, pid, windowId) || screenshot && failedScreenshotObservation(payload, true)) return true;
  const hasElements = Array.isArray(payload["elements"]) && payload["elements"].length > 0;
  const hasTree = typeof payload["tree_markdown"] === "string" && payload["tree_markdown"].trim() !== "";
  return payload["frame_valid"] === false || payload["degraded"] === true && !hasElements && !hasTree;
}

function failedScreenshotObservation(payload: Record<string, unknown>, requested: boolean): boolean {
  const error = payload["screenshot_error"];
  return (error !== undefined && error !== null && error !== false && error !== "") || (requested && payload["screenshot_frame_valid"] === false);
}

function invalidateWindowObservation(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>
): void {
  if (name !== "get_window_state" && name !== "verify_state") return;
  const processId = arguments_["pid"];
  const windowId = arguments_["window_id"];
  if (typeof processId === "number" && typeof windowId === "number") {
    entry.snapshots.invalidate(processId, windowId);
  }
}

function staleSnapshotResult(
  entry: SessionEntry,
  name: ComputerPublicToolName,
  arguments_: Readonly<Record<string, unknown>>
): ComputerToolCallResult | undefined {
  if (!ELEMENT_ACTION_TOOLS.has(name) || (typeof arguments_["element_index"] !== "number"
    && typeof arguments_["element_token"] !== "string" && typeof arguments_["snapshot_id"] !== "string")) return undefined;
  const token = arguments_["element_token"];
  const element = typeof token === "string" ? entry.snapshots.element(token) : undefined;
  const snapshotId = arguments_["snapshot_id"] ?? element?.snapshotId;
  if (typeof snapshotId !== "string" || (typeof token === "string" && element === undefined)) return errorToolResult("STALE_SNAPSHOT", { reason: "unknown_snapshot" });
  if (element !== undefined && (entry.snapshots.reference(snapshotId)?.snapshotId !== element.snapshotId || (arguments_["element_index"] !== undefined && arguments_["element_index"] !== element.index))) {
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
  requestedCharacters: number
): ComputerToolCallResult {
  return jsonToolResult({
    ok: true,
    inserted,
    chars: inserted,
    chunks,
    ...(inserted < requestedCharacters ? { remaining_chars: requestedCharacters - inserted } : {}),
    outcome: { status: "unknown", next_step: "verify_state" }
  });
}

function driverResultFailed(result: ComputerToolCallResult): boolean {
  if (result.isError === true) return true;
  const payload = driverResultPayload(result);
  return payload?.["ok"] === false || payload?.["isError"] === true || payload?.["effect"] === "refused";
}

function computerOutcome(name: string, value?: Record<string, unknown>): { status: "confirmed" | "unknown" | "failed"; next_step: "verify_state" | "fresh_state" | "done" } {
  if (value?.["errorCode"] === "ACTION_OUTCOME_UNKNOWN" || value?.["errorCode"] === "POSTCHECK_UNAVAILABLE") return { status: "unknown", next_step: "fresh_state" };
  if (value?.["ok"] === false || value?.["isError"] === true || value?.["effect"] === "refused") return { status: "failed", next_step: "fresh_state" };
  if (name === "verify_state") {
    const confirmed = value?.["status"] === "satisfied" && value["stable"] !== false;
    return { status: confirmed ? "confirmed" : value?.["status"] === "unsatisfied" ? "failed" : "unknown", next_step: confirmed ? "done" : "fresh_state" };
  }
  return { status: value?.["effect"] === "confirmed" ? "confirmed" : "unknown", next_step: "verify_state" };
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
  if (typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number" || w <= 0 || h <= 0) return undefined;
  const center = { x: x + w / 2, y: y + h / 2 };
  return Number.isFinite(center.x) && Number.isFinite(center.y) ? center : undefined;
}

const KEY_MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  command: "cmd",
  meta: "cmd",
  super: "win",
  windows: "win",
  control: "ctrl",
  option: "alt"
};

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

function stampSnapshotId(result: ComputerToolCallResult, snapshotId: string, snapshots: ComputerWindowSnapshotTracker, trackElementPoints: boolean): ComputerToolCallResult {
  const payload = driverResultPayload(result);
  const stamped: Record<string, unknown> = { ...(payload ?? {}), snapshot_id: snapshotId };
  if (Array.isArray(payload?.["elements"])) {
    const elements = payload["elements"] as unknown[];
    const counts = new Map<string, number>();
    for (const element of elements) if (isRecord(element) && typeof element["element_token"] === "string") {
      const token = element["element_token"];
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    stamped["elements"] = elements.map((element) => {
      if (!isRecord(element)) return element;
      const index = typeof element["element_index"] === "number" ? element["element_index"] : undefined;
      const point = trackElementPoints ? elementCenter(element["frame"]) : undefined;
      const secure = isSecureElementMetadata(element);
      if (trackElementPoints && index !== undefined) snapshots.recordElementPoint(snapshotId, index, point);
      if (secure && index !== undefined) snapshots.recordSecureElement(snapshotId, index);
      if (typeof element["element_token"] !== "string") return element;
      const token = element["element_token"];
      const accepted = counts.get(token) === 1 ? snapshots.registerElement(snapshotId, token, index, point, secure) : undefined;
      const output = { ...element };
      delete output["element_token"];
      return accepted === undefined ? output : { ...output, element_token: accepted };
    });
  }
  let replaced = false;
  const content = Array.isArray(result.content)
    ? result.content.map((item) => {
        if (replaced || !isRecord(item) || item["type"] !== "text" || typeof item["text"] !== "string") return item;
        try {
          const parsed: unknown = JSON.parse(item["text"]);
          if (!isRecord(parsed)) return item;
          replaced = true;
          return { ...item, text: JSON.stringify({ ...parsed, ...stamped }) };
        } catch {
          return item;
        }
      })
    : [];
  if (!replaced) content.push({ type: "text", text: JSON.stringify({ snapshot_id: snapshotId }) });
  return { ...result, content, structuredContent: stamped };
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
  return { ...result, content, structuredContent: payload };
}

async function endDriverSessionQuietly(entry: SessionEntry, signal?: AbortSignal): Promise<void> {
  if (entry.transportEpoch < 1) return;
  await entry.connection.callTool("end_session", { session: driverSessionId(entry) }, signal).catch(() => undefined);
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

async function controlledPromise<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted === true) throw abortError();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Computer automation connection timed out.")), timeoutMs);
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
  if (code === "action_outcome_unknown") return "Computer automation input outcome is unknown. The input was not replayed; observe before continuing.";
  if (code === "unknown_tool") return toolName === undefined
    ? "Computer automation tool name is invalid."
    : `Computer automation tool '${toolName}' is unavailable.`;
  if (code === "catalog_too_large") return "Computer automation tool catalog exceeded its bound.";
  if (code === "driver_incompatible") return "The installed computer driver does not accept this operation's contract. No action was dispatched.";
  if (code === "stale_snapshot") return "Computer automation window snapshot is stale.";
  return "Computer automation tool arguments are invalid.";
}
