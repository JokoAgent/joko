// @ts-nocheck
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as nativeSdk from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";

const PROTOCOL_VERSION = 1;
const MANAGER_VERSION = "0.1.0";
const SESSION_STORE_MODULE_BASE64 = "__JOKO_EMBEDDED_CLAUDE_SESSION_STORE_V1__";
const FRESH_CONTEXT_MODULE_BASE64 = "__JOKO_EMBEDDED_CLAUDE_FRESH_CONTEXT_OWNER_V1__";
const MANAGER_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_EVENTS = 4096;
const MAX_EVENT_BYTES = 32 * 1024 * 1024;
const MAX_INPUT_RECEIPTS = 4096;
const MAX_QUEUED_INPUTS = 256;
const MAX_QUEUED_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_TERMINAL_QUERIES = 128;
const QUERY_GROUP_ENV = "JOKO_CLAUDE_QUERY_GROUP";
const MAX_CALLBACKS_PER_CONNECTION = 256;
const CALLBACK_TIMEOUT_MS = 30 * 60_000;
const MAX_HOOK_PAYLOAD_BYTES = 1024 * 1024;
const MAX_MCP_PAYLOAD_BYTES = 24 * 1024 * 1024;
const MANAGED_AGENT_SERVER = "joko_managed_subagent";
const MANAGED_AGENT_TOOL = "delegate";
const MANAGED_AGENT_TOOL_NAME = `mcp__${MANAGED_AGENT_SERVER}__${MANAGED_AGENT_TOOL}`;
const REMOTE_HOOK_EVENTS = new Set(["PreToolUse", "PermissionDenied", "PostToolUse", "PostToolUseFailure"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const ENVIRONMENT_PREFIXES = ["ANTHROPIC_", "CLAUDE_", "AWS_", "GOOGLE_", "AZURE_", "CLOUD_ML_"];
const PATH_BACKED_CREDENTIALS = new Set([
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_CLIENT_CERTIFICATE_PATH",
  "AZURE_FEDERATED_TOKEN_FILE"
]);
const STORE_FAULT_CODES = new Set([
  "INVALID_AUTHORITY", "INVALID_ACCESS", "INVALID_KEY", "INVALID_ENTRY", "LIMIT_EXCEEDED",
  "NOT_FOUND", "CONFLICT", "OPERATION_NOT_READY", "CORRUPT", "STORAGE_UNAVAILABLE",
  "COMMIT_UNKNOWN", "RESERVATION_REQUIRED", "RESERVATION_FAILED",
  "invalid_request", "invalid_path", "invalid_store_authority", "invalid_store_access",
  "invalid_store_entry", "store_limit_exceeded", "store_unavailable", "reservation_rejected",
  "callback_unavailable", "callback_capacity", "callback_timeout", "callback_cancelled",
  "connection_closed", "method_unsupported"
]);

export function createManagerState(runtimeSdk = nativeSdk, options = {}) {
  return {
    generation: randomUUID(),
    sdk: runtimeSdk,
    queries: new Map(),
    starts: new Map(),
    startingQueries: new Set(),
    terminalOrder: [],
    sessionStoreModule: options.sessionStoreModule,
    sessionStoreModulePromise: undefined,
    sessionStoreRootDirectory: options.sessionStoreRootDirectory,
    freshContextModule: options.freshContextModule,
    freshContextModulePromise: undefined,
    freshContextRootDirectory: options.freshContextRootDirectory
  };
}

const state = createManagerState();

class InputQueue {
  values = [];
  bytes = 0;
  waiters = [];
  closed = false;
  error = undefined;

  constructor(beforeConsumed) { this.beforeConsumed = beforeConsumed; }

  push(value) {
    if (this.closed) throw fault("query_closed", true);
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    const waiter = this.waiters.shift();
    if (waiter) {
      try { this.beforeConsumed?.(false); }
      catch (error) {
        waiter.reject(error);
        this.close(error);
        throw error;
      }
      waiter.resolve({ value, done: false });
    }
    else {
      if (this.values.length >= MAX_QUEUED_INPUTS || this.bytes + bytes > MAX_QUEUED_INPUT_BYTES) {
        throw fault("input_queue_full", false);
      }
      this.values.push({ value, bytes });
      this.bytes += bytes;
    }
  }

  close(error) {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    this.values = [];
    this.bytes = 0;
    for (const waiter of this.waiters.splice(0)) {
      if (error) waiter.reject(error);
      else waiter.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator]() { return this; }

  next() {
    if (this.closed) return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true });
    const queued = this.values[0];
    if (queued !== undefined) {
      try { this.beforeConsumed?.(true); }
      catch (error) { this.close(error); return Promise.reject(error); }
      this.values.shift();
      this.bytes -= queued.bytes;
      return Promise.resolve({ value: queued.value, done: false });
    }
    return new Promise((resolvePromise, reject) => this.waiters.push({ resolve: resolvePromise, reject }));
  }
}

export class ManagerConnection {
  constructor(socket, managerState = state) {
    this.socket = socket;
    this.state = managerState;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.requestTail = Promise.resolve();
    this.writeTail = Promise.resolve();
    this.callbacks = new Map();
    this.controllers = new Set();
    socket.on("data", (chunk) => this.accept(chunk));
    socket.once("error", () => this.close());
    socket.once("close", () => this.close());
  }

  accept(chunk) {
    if (this.closed) return;
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.buffer.length + value.length > MAX_LINE_BYTES) return this.destroy(fault("frame_too_large", false));
    this.buffer = Buffer.concat([this.buffer, value]);
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) return;
      if (newline === 0 || newline > MAX_LINE_BYTES) return this.destroy(fault("protocol_error", false));
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      let message;
      try { message = JSON.parse(UTF8.decode(line)); }
      catch { return this.destroy(fault("protocol_error", false)); }
      if (record(message) && message.v === PROTOCOL_VERSION && (message.kind === "callback_result"
        || message.kind === "request" && ["query.mcpMessage", "query.mcpClose"].includes(message.method))) {
        void this.handle(message).catch(() => this.destroy(fault("protocol_error", true)));
        continue;
      }
      const operation = this.requestTail.then(() => this.handle(message));
      this.requestTail = operation.catch(() => this.destroy(fault("protocol_error", true)));
    }
  }

  async handle(message) {
    if (!record(message) || message.v !== PROTOCOL_VERSION) throw fault("protocol_error", false);
    if (message.kind === "callback_result") {
      const pending = this.callbacks.get(string(message.callbackId, "callbackId"));
      if (!pending) return;
      this.callbacks.delete(message.callbackId);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener("abort", pending.abort);
      if (message.ok === true) pending.resolve(message.value);
      else pending.reject(fault("callback_failed", false));
      return;
    }
    if (message.kind !== "request") throw fault("protocol_error", false);
    const id = boundedString(message.id, "request id", 512);
    try {
      const value = await dispatch(this, message.method, message.params);
      await this.send({ v: PROTOCOL_VERSION, kind: "response", id, ok: true, value });
    } catch (error) {
      const safe = normalizeFault(error);
      await this.send({
        v: PROTOCOL_VERSION,
        kind: "response",
        id,
        ok: false,
        error: { code: safe.code, stateMayHaveChanged: safe.stateMayHaveChanged }
      }).catch(() => undefined);
    }
  }

  send(value) {
    if (this.closed) return Promise.reject(fault("connection_closed", true));
    let bytes;
    try { bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8"); }
    catch { return Promise.reject(fault("invalid_response", true)); }
    if (bytes.length > MAX_LINE_BYTES) return Promise.reject(fault("frame_too_large", true));
    const operation = this.writeTail.then(() => new Promise((resolvePromise, reject) => {
      if (this.closed) return reject(fault("connection_closed", true));
      this.socket.write(bytes, (error) => error ? reject(fault("connection_closed", true)) : resolvePromise());
    }));
    this.writeTail = operation.catch(() => undefined);
    return operation;
  }

  callback(query, callback, value, signal) {
    if (this.closed || (query !== undefined && query.connection !== this)) {
      return Promise.reject(fault("callback_unavailable", false));
    }
    if (this.callbacks.size >= MAX_CALLBACKS_PER_CONNECTION) return Promise.reject(fault("callback_capacity", false));
    const callbackId = randomUUID();
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const pending = this.callbacks.get(callbackId);
        this.callbacks.delete(callbackId);
        pending?.signal?.removeEventListener("abort", abort);
        reject(fault("callback_timeout", false));
      }, CALLBACK_TIMEOUT_MS);
      timer.unref?.();
      const abort = () => {
        const pending = this.callbacks.get(callbackId);
        if (!pending) return;
        this.callbacks.delete(callbackId);
        clearTimeout(timer);
        void this.send({ v: PROTOCOL_VERSION, kind: "callback_cancel", callbackId }).catch(() => undefined);
        reject(fault("callback_cancelled", false));
      };
      this.callbacks.set(callbackId, { query, resolve: resolvePromise, reject, timer, abort, signal });
      signal?.addEventListener("abort", abort, { once: true });
      this.send({
        v: PROTOCOL_VERSION,
        kind: "callback",
        callbackId,
        ...(query === undefined ? {} : { queryId: query.id }),
        callback,
        value
      })
        .catch(() => abort());
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const query of this.state.queries.values()) {
      if (query.connection === this) {
        query.connection = undefined;
        for (const model of query.mcpModels.values()) if (model.connection === this) void model.close(false);
      }
    }
    for (const pending of this.callbacks.values()) {
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener("abort", pending.abort);
      pending.reject(fault("callback_unavailable", false));
    }
    this.callbacks.clear();
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  detachQuery(query) {
    for (const model of query.mcpModels.values()) if (model.connection === this) void model.close(false);
    if (query.connection === this) query.connection = undefined;
    for (const [callbackId, pending] of this.callbacks) {
      if (pending.query !== query) continue;
      this.callbacks.delete(callbackId);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener("abort", pending.abort);
      pending.reject(fault("callback_unavailable", false));
      void this.send({ v: PROTOCOL_VERSION, kind: "callback_cancel", callbackId }).catch(() => undefined);
    }
  }

  destroy() {
    this.close();
    this.socket.destroy();
  }
}

async function dispatch(connection, method, params) {
  if (method === "hello") return {
    protocolVersion: PROTOCOL_VERSION,
    managerVersion: MANAGER_VERSION,
    managerSha256: MANAGER_SHA256,
    managerGeneration: connection.state.generation
  };
  if (method === "owner.reconcile") return reconcileOwner(connection, params);
  if (method === "query.start") return startQuery(connection, params);
  if (method === "query.attach") return attachQuery(connection, params);
  if (method === "query.input") return queryInput(connection, params);
  if (method === "query.interrupt") return queryControl(connection, params, (query) => query.interrupt());
  if (method === "query.stopTask") return queryControl(connection, params, (query) => query.stopTask(boundedString(params.taskId, "task id", 512)));
  if (method === "query.setPermissionMode") return queryControl(connection, params, (query) => query.setPermissionMode(permissionMode(params.mode)));
  if (method === "query.setModel") return queryControl(connection, params, (query) => query.setModel(optionalString(params.model, "model", 512)));
  if (method === "query.applyFlagSettings") return queryControl(connection, params, (query) => query.applyFlagSettings(flagSettings(params.settings)));
  if (method === "query.initializationResult") return queryControl(connection, params, (query) => query.initializationResult());
  if (method === "query.supportedModels") return queryControl(connection, params, (query) => query.supportedModels());
  if (method === "query.accountInfo") return queryControl(connection, params, (query) => query.accountInfo());
  if (method === "query.mcpMessage" || method === "query.mcpClose") return mcpModelControl(connection, method, params);
  if (method === "query.retire") return retireQuery(connection, params);
  if (method === "query.retireOwned") return retireOwnedQuery(connection, params);
  if (typeof method === "string" && method.startsWith("store.")) {
    try { return await storeOperation(connection, method, params); }
    catch (error) { throw normalizeStoreFault(error); }
  }
  if (typeof method === "string" && method.startsWith("fresh.")) {
    try { return await freshContextOperation(connection, method, params); }
    catch (error) { throw normalizeStoreFault(error); }
  }
  if (method === "session.info") return sessionOperation(connection, params, (signal) => connection.state.sdk.getSessionInfo(
    uuid(params.sessionId), { dir: absolutePath(params.dir), signal }
  ));
  if (method === "session.messages") return sessionOperation(connection, params, (signal) => connection.state.sdk.getSessionMessages(
    uuid(params.sessionId), {
      dir: absolutePath(params.dir), signal,
      limit: boundedInteger(params.limit, "limit", 1, 10001),
      offset: boundedInteger(params.offset, "offset", 0, 1_000_000),
      includeSystemMessages: params.includeSystemMessages === true
    }
  ));
  if (method === "session.list") return sessionOperation(connection, params, () => connection.state.sdk.listSessions({
    dir: absolutePath(params.dir),
    limit: boundedInteger(params.limit, "limit", 1, 1000),
    offset: boundedInteger(params.offset, "offset", 0, 1_000_000),
    includeWorktrees: false,
    includeProgrammatic: true
  }));
  if (method === "session.delete") return sessionOperation(connection, params, (signal) => connection.state.sdk.deleteSession(
    uuid(params.sessionId), { dir: absolutePath(params.dir), signal }
  ));
  if (method === "session.fork") return sessionOperation(connection, params, (signal) => connection.state.sdk.forkSession(
    uuid(params.sessionId), {
      dir: absolutePath(params.dir), signal,
      ...(params.upToMessageId === undefined ? {} : { upToMessageId: uuid(params.upToMessageId) })
    }
  ));
  throw fault("method_unsupported", false);
}

async function freshContextOperation(connection, method, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const context = await remoteFreshContextContext(connection.state, params.authority);
  const owner = context.owner;
  if (method === "fresh.reserve") return owner.reserve(freshContextInput(params.identity));
  if (method === "fresh.getForBinding") return owner.getForBinding(freshContextInput(params.input));
  if (method === "fresh.getForOperation") return owner.getForOperation(boundedString(params.operationId, "operation id", 256));
  if (method === "fresh.hasPendingSource") return owner.hasPendingSource(freshContextInput(params.input));
  if (method === "fresh.markSourceRetired") {
    owner.markSourceRetired(freshContextInput(params.input));
    return { confirmed: true };
  }
  if (method === "fresh.claim") return owner.claim(freshContextInput(params.input), retirementProof(params.proof));
  if (method === "fresh.recover") return owner.recover(freshContextInput(params.identity), retirementProof(params.proof));
  if (method === "fresh.adopt") return owner.adopt(freshContextInput(params.identity), retirementProof(params.proof));
  if (method === "fresh.cleanup") return owner.cleanup(freshContextInput(params.identity), retirementProof(params.proof));
  if (method === "fresh.deleteEmptyBinding") return owner.deleteEmptyBinding(freshContextInput(params.input), retirementProof(params.proof));
  throw fault("method_unsupported", false);
}

function freshContextInput(value) {
  if (!record(value) || jsonBytes(value) > 48 * 1024) throw fault("invalid_request", false);
  return value;
}

function retirementProof(value) {
  if (!record(value) || value.retirementConfirmed !== true
    || Object.keys(value).some((key) => key !== "retirementConfirmed")) throw fault("invalid_request", false);
  return { retirementConfirmed: true };
}

async function remoteFreshContextContext(managerState, value) {
  const wire = storeAuthority(value);
  const configured = managerState.freshContextRootDirectory;
  const rootDirectory = configured === undefined
    ? join(absolutePath(process.env.JOKO_CLAUDE_RUNTIME_ROOT), "fresh-context")
    : configured;
  if (typeof rootDirectory !== "string" || rootDirectory.length === 0 || rootDirectory.includes("\0")
    || !isAbsolute(rootDirectory) || resolve(rootDirectory) !== rootDirectory
    || rootDirectory === managerState.sessionStoreRootDirectory) throw fault("store_unavailable", false);
  if (configured === undefined) {
    try { await mkdir(rootDirectory, { mode: 0o700 }); }
    catch (error) { if (error?.code !== "EEXIST") throw fault("store_unavailable", false); }
    try { await requirePrivateDirectory(rootDirectory); }
    catch { throw fault("store_unavailable", false); }
  }
  const module = await loadFreshContextModule(managerState);
  return { wire, owner: new module.ClaudeFreshContextOwner({ rootDirectory, namespace: wire.namespace, generation: wire.generation }) };
}

async function loadFreshContextModule(managerState) {
  if (managerState.freshContextModule !== undefined) return managerState.freshContextModule;
  if (managerState.freshContextModulePromise === undefined) {
    managerState.freshContextModulePromise = (async () => {
      if (FRESH_CONTEXT_MODULE_BASE64.length < 128 || FRESH_CONTEXT_MODULE_BASE64.includes("JOKO_EMBEDDED")
        || !/^[A-Za-z0-9+/]+={0,2}$/u.test(FRESH_CONTEXT_MODULE_BASE64)) throw fault("store_unavailable", false);
      try { return await import(`data:text/javascript;base64,${FRESH_CONTEXT_MODULE_BASE64}`); }
      catch { throw fault("store_unavailable", false); }
    })();
  }
  return await managerState.freshContextModulePromise;
}

async function storeOperation(connection, method, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const context = await remoteSessionStoreContext(connection.state, params.authority);
  const storeModule = context.module;
  if (method === "store.prepareImport") {
    return storeModule.prepareClaudeSessionStoreImport(context.authority, storeOperationInput(params.input));
  }
  if (method === "store.prepareDerivation") {
    return storeModule.prepareClaudeSessionStoreDerivation(context.authority, storeOperationInput(params.input));
  }
  if (method === "store.readOperation") {
    return storeModule.readClaudeSessionStoreOperation(context.authority, storeAccess(params.access));
  }
  if (method === "store.recoverOperation") {
    return storeModule.recoverClaudeSessionStoreOperation(context.authority, storeRecoveryInput(params.input));
  }
  if (method === "store.cleanupOperation") {
    return storeModule.cleanupClaudeSessionStoreOperation(
      context.authority,
      storeAccess(params.access),
      storeExpectedChildInput(params.input)
    );
  }
  if (method === "store.discardImport") {
    storeModule.discardClaudeSessionStoreImport(context.authority, storeAccess(params.access));
    return { discarded: true };
  }
  if (method === "store.adopt") {
    return storeModule.adoptClaudeSessionStoreChild(
      context.authority,
      storeAccess(params.access),
      uuid(params.sessionId)
    );
  }
  if (method === "store.claim") {
    return storeModule.claimClaudeSessionStoreSession(context.authority, storeSessionInput(params.input));
  }
  if (method === "store.rebind") {
    return storeModule.rebindClaudeSessionStoreGeneration(context.authority, storeRebindInput(params.input));
  }
  if (method === "store.import") {
    return sessionOperation(connection, params, async (signal) => {
      const access = storeAccess(params.access);
      const store = storeModule.createClaudeDurableSessionStore(context.authority, access);
      try {
        await connection.state.sdk.importSessionToStore(
          uuid(params.sessionId),
          sdkStoreBoundary(store, storeModule.CLAUDE_SESSION_STORE_LIMITS.maximumBatchBytes),
          { dir: absolutePath(params.dir), includeSubagents: false, batchSize: 500 }
        );
        storeModule.sealClaudeSessionStoreImport(context.authority, access);
        return { imported: true };
      } finally { store.close(); }
    });
  }
  if (method === "store.fork") {
    return sessionOperation(connection, params, async (signal) => {
      const access = storeAccess(params.access);
      const store = storeModule.createClaudeDurableSessionStore(context.authority, access, {
        onChildReserved: async (reservation) => {
          const result = await connection.callback(undefined, "storeChildReserved", reservation, signal);
          if (!record(result) || result.accepted !== true) throw fault("reservation_rejected", false);
        }
      });
      try {
        const sdkStore = sdkStoreBoundary(store, storeModule.CLAUDE_SESSION_STORE_LIMITS.maximumBatchBytes);
        sdkStore.append = store.appendFork.bind(store);
        return await connection.state.sdk.forkSession(uuid(params.sessionId), {
          dir: absolutePath(params.dir),
          signal,
          ...(params.upToMessageId === undefined ? {} : { upToMessageId: uuid(params.upToMessageId) }),
          sessionStore: sdkStore
        });
      } finally { store.close(); }
    });
  }
  if (method === "store.info") {
    return storedSessionOperation(connection, params, context, (sessionId, options) =>
      connection.state.sdk.getSessionInfo(sessionId, options));
  }
  if (method === "store.messages") {
    return storedSessionOperation(connection, params, context, (sessionId, options) =>
      connection.state.sdk.getSessionMessages(sessionId, {
        ...options,
        limit: boundedInteger(params.limit, "limit", 1, 10001),
        offset: boundedInteger(params.offset, "offset", 0, 1_000_000),
        includeSystemMessages: params.includeSystemMessages === true
      }));
  }
  if (method === "store.delete") {
    return storedSessionOperation(connection, params, context, (sessionId, options) =>
      connection.state.sdk.deleteSession(sessionId, options));
  }
  throw fault("method_unsupported", false);
}

async function storedSessionOperation(connection, params, context, operation) {
  return sessionOperation(connection, params, async (signal) => {
    const store = context.module.createClaudeDurableSessionStore(
      context.authority,
      storeAccess(params.access)
    );
    try {
      return await operation(uuid(params.sessionId), {
        dir: absolutePath(params.dir),
        signal,
        sessionStore: sdkStoreBoundary(store, context.module.CLAUDE_SESSION_STORE_LIMITS.maximumBatchBytes)
      });
    } finally { store.close(); }
  });
}

async function remoteSessionStoreContext(managerState, value) {
  const wire = storeAuthority(value);
  const rootDirectory = await ensureSessionStoreRoot(managerState);
  const module = await loadSessionStoreModule(managerState);
  return {
    module,
    authority: module.createClaudeSessionStoreAuthority({
      rootDirectory,
      namespace: wire.namespace,
      generation: wire.generation
    })
  };
}

async function ensureSessionStoreRoot(managerState) {
  const configured = managerState.sessionStoreRootDirectory;
  const root = configured === undefined
    ? join(absolutePath(process.env.JOKO_CLAUDE_RUNTIME_ROOT), "store")
    : configured;
  if (typeof root !== "string" || root.length === 0 || root.includes("\0") || resolve(root) !== root) {
    throw fault("store_unavailable", false);
  }
  try { await mkdir(root, { mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw fault("store_unavailable", false); }
  if (configured === undefined) {
    try { await requirePrivateDirectory(root); }
    catch { throw fault("store_unavailable", false); }
  }
  return root;
}

async function loadSessionStoreModule(managerState) {
  if (managerState.sessionStoreModule !== undefined) return managerState.sessionStoreModule;
  if (managerState.sessionStoreModulePromise === undefined) {
    managerState.sessionStoreModulePromise = (async () => {
      if (SESSION_STORE_MODULE_BASE64.length < 128
        || SESSION_STORE_MODULE_BASE64.includes("JOKO_EMBEDDED")
        || !/^[A-Za-z0-9+/]+={0,2}$/u.test(SESSION_STORE_MODULE_BASE64)) {
        throw fault("store_unavailable", false);
      }
      try {
        return await import(`data:text/javascript;base64,${SESSION_STORE_MODULE_BASE64}`);
      } catch { throw fault("store_unavailable", false); }
    })();
  }
  return await managerState.sessionStoreModulePromise;
}

function storeAuthority(value) {
  if (!record(value) || value.schemaVersion !== 1
    || !Object.keys(value).every((key) => ["schemaVersion", "namespace", "generation"].includes(key))
    || typeof value.namespace !== "string" || !/^backend-[0-9a-f]{64}$/u.test(value.namespace)
    || !Number.isSafeInteger(value.generation) || value.generation < 1) {
    throw fault("invalid_store_authority", false);
  }
  return { schemaVersion: 1, namespace: value.namespace, generation: value.generation };
}

function storeAccess(value) {
  if (!record(value) || jsonBytes(value) > 8 * 1024) throw fault("invalid_store_access", false);
  return value;
}

function storeOperationInput(value) {
  if (!record(value) || jsonBytes(value) > 4 * 1024) throw fault("invalid_request", false);
  return value;
}

function storeRecoveryInput(value) {
  if (!record(value) || jsonBytes(value) > 4 * 1024) throw fault("invalid_request", false);
  return value;
}

function storeExpectedChildInput(value) {
  if (value === undefined) return {};
  if (!record(value) || !Object.keys(value).every((key) => key === "expectedChildSessionId")) {
    throw fault("invalid_request", false);
  }
  return value.expectedChildSessionId === undefined ? {} : { expectedChildSessionId: uuid(value.expectedChildSessionId) };
}

function storeSessionInput(value) {
  if (!record(value)) throw fault("invalid_request", false);
  return { workspaceAuthority: boundedString(value.workspaceAuthority, "workspace authority", 256), sessionId: uuid(value.sessionId) };
}

function storeRebindInput(value) {
  if (!record(value)) throw fault("invalid_request", false);
  return {
    workspaceAuthority: boundedString(value.workspaceAuthority, "workspace authority", 256),
    sessionId: uuid(value.sessionId),
    expectedGeneration: boundedInteger(value.expectedGeneration, "expected generation", 1, Number.MAX_SAFE_INTEGER)
  };
}

function sdkStoreBoundary(store, maximumBatchBytes) {
  return {
    append: async (key, entries) => {
      const json = JSON.stringify(entries);
      if (Buffer.byteLength(json, "utf8") > maximumBatchBytes) throw fault("store_limit_exceeded", false);
      const normalized = JSON.parse(json);
      if (!Array.isArray(normalized)) throw fault("invalid_store_entry", false);
      await store.append(key, normalized);
    },
    load: async (key) => await store.load(key),
    listSessions: async (projectKey) => await store.listSessions(projectKey),
    delete: async (key) => await store.delete(key),
    listSubkeys: async (key) => await store.listSubkeys(key)
  };
}

function normalizeStoreFault(error) {
  if (error && typeof error.code === "string" && STORE_FAULT_CODES.has(error.code)) {
    return fault(error.code, error.stateMayHaveChanged === true);
  }
  return fault("store_operation_failed", true);
}

async function startQuery(connection, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const requestId = boundedString(params.requestId, "start request id", 512);
  const queryId = uuid(params.queryId);
  const afterSeq = boundedInteger(params.afterSeq ?? 0, "event cursor", 0, Number.MAX_SAFE_INTEGER);
  const fingerprint = digest(params);
  const managerState = connection.state;
  const prior = managerState.starts.get(requestId);
  if (prior) {
    if (prior.fingerprint !== fingerprint || prior.queryId !== queryId) throw fault("request_reused", true);
    await prior.ready;
    const existing = requiredQuery(managerState, queryId);
    return attach(existing, connection, afterSeq);
  }
  if (managerState.queries.has(queryId) || managerState.startingQueries.has(queryId)) throw fault("query_exists", true);
  const sessionId = uuid(params.sessionId);
  const ownerKey = ownerIdentity(params.ownerKey);
  const ownerGeneration = boundedString(params.ownerGeneration, "owner generation", 256);
  const queue = new InputQueue((wasQueued) => beforeFreshInputConsumed(queryRecord, wasQueued));
  const abortController = new AbortController();
  const queryRecord = {
    state: managerState,
    id: queryId,
    sessionId,
    ownerKey,
    ownerGeneration,
    query: undefined,
    queue,
    abortController,
    connection,
    mcpModels: new Map(),
    attachmentId: randomUUID(),
    events: [],
    eventBytes: 0,
    nextSeq: 1,
    inputs: new Map(),
    inputOrder: [],
    processes: [],
    consumeLoop: undefined,
    sessionStore: undefined,
    freshContextOwner: undefined,
    freshContextClaim: undefined,
    inputFailure: undefined,
    ended: false,
    retired: false,
    retiring: undefined
  };
  managerState.startingQueries.add(queryId);
  const ready = Promise.resolve().then(async () => {
    let options;
    try { options = await queryOptions(params.options, queryRecord); }
    catch (error) {
      queue.close(); abortController.abort(); closeQueryStore(queryRecord);
      managerState.starts.delete(requestId);
      throw error;
    }
    try {
      queryRecord.query = await Promise.resolve(managerState.sdk.query({ prompt: queue, options }));
      managerState.queries.set(queryId, queryRecord);
    } catch {
      queue.close(); abortController.abort(); closeQueryStore(queryRecord);
      if (queryRecord.processes.length > 0) {
        try { await retireExactQuery(queryRecord, 5_000); }
        catch {
          managerState.queries.set(queryId, queryRecord);
          throw fault("query_start_unknown", true);
        }
      }
      managerState.starts.delete(requestId);
      throw fault("query_start_failed", false);
    }
  }).finally(() => { managerState.startingQueries.delete(queryId); });
  managerState.starts.set(requestId, { fingerprint, queryId, ready });
  await ready;
  const response = attach(queryRecord, connection, afterSeq);
  queueMicrotask(() => {
    queryRecord.consumeLoop = pumpQuery(queryRecord);
  });
  return response;
}

function attachQuery(connection, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const query = requiredQuery(connection.state, uuid(params.queryId));
  if (query.ownerKey !== ownerIdentity(params.ownerKey)
    || query.ownerGeneration !== boundedString(params.ownerGeneration, "owner generation", 256)) {
    throw fault("query_owner_mismatch", true);
  }
  return attach(query, connection, boundedInteger(params.afterSeq ?? 0, "event cursor", 0, Number.MAX_SAFE_INTEGER));
}

function attach(query, connection, afterSeq) {
  const earliest = query.events[0]?.seq ?? query.nextSeq;
  if (afterSeq < earliest - 1) throw fault("replay_gap", true);
  if (query.connection && query.connection !== connection) query.connection.detachQuery(query);
  query.connection = connection;
  query.attachmentId = randomUUID();
  for (const event of query.events) {
    if (event.seq > afterSeq) void connection.send(event).catch(() => undefined);
  }
  return {
    queryId: query.id,
    sessionId: query.sessionId,
    attachmentId: query.attachmentId,
    lastSeq: query.nextSeq - 1,
    ended: query.ended,
    retired: query.retired
  };
}

function queryInput(connection, params) {
  const query = attachedQuery(connection, params);
  if (query.ended || query.retired) throw fault("query_closed", true);
  const requestId = boundedString(params.requestId, "input request id", 512);
  const message = userMessage(params.message, query.sessionId);
  if (message.uuid !== requestId) throw fault("input_receipt_mismatch", false);
  const fingerprint = digest(message);
  const previous = query.inputs.get(requestId);
  if (previous !== undefined) {
    if (previous !== fingerprint) throw fault("request_reused", true);
    return { accepted: true };
  }
  if (query.inputs.size >= MAX_INPUT_RECEIPTS) throw fault("input_receipt_limit", false);
  query.inputs.set(requestId, fingerprint);
  query.inputOrder.push(requestId);
  try { query.queue.push(message); }
  catch (error) {
    if (error?.stateMayHaveChanged !== true) {
      query.inputs.delete(requestId);
      query.inputOrder.pop();
    }
    throw error;
  }
  return { accepted: true };
}

async function queryControl(connection, params, operation) {
  const query = attachedQuery(connection, params);
  if (!query.query || query.retired) throw fault("query_closed", true);
  return await operation(query.query);
}

async function retireQuery(connection, params) {
  const query = requiredQuery(connection.state, uuid(params.queryId));
  if (query.ownerKey !== ownerIdentity(params.ownerKey)
    || query.ownerGeneration !== boundedString(params.ownerGeneration, "owner generation", 256)) {
    throw fault("query_owner_mismatch", true);
  }
  if (params.attachmentId !== query.attachmentId || query.connection !== connection) throw fault("attachment_stale", true);
  const timeoutMs = boundedInteger(params.timeoutMs, "retirement timeout", 100, 120_000);
  await ensureQueryRetired(query, timeoutMs);
  return { retired: true };
}

async function retireOwnedQuery(connection, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const queryId = uuid(params.queryId);
  const ownerKey = ownerIdentity(params.ownerKey);
  const ownerGeneration = boundedString(params.ownerGeneration, "owner generation", 256);
  const timeoutMs = boundedInteger(params.timeoutMs, "retirement timeout", 100, 120_000);
  const query = connection.state.queries.get(queryId);
  if (query) {
    if (query.ownerKey !== ownerKey || query.ownerGeneration !== ownerGeneration) throw fault("query_owner_mismatch", true);
    if (query.connection && query.connection !== connection) query.connection.detachQuery(query);
    query.connection = connection;
    query.attachmentId = randomUUID();
    await ensureQueryRetired(query, timeoutMs);
    return { retired: true };
  }
  const manifests = (await readProcessManifests(ownerKey)).filter((manifest) =>
    manifest.queryId === queryId && manifest.ownerGeneration === ownerGeneration);
  if (manifests.length === 0) throw fault("retirement_unconfirmed", true);
  for (const manifest of manifests) await retireManifest(manifest, timeoutMs);
  return { retired: true };
}

async function ensureQueryRetired(query, timeoutMs) {
  if (!query.retiring) {
    const attempt = retireExactQuery(query, timeoutMs);
    query.retiring = attempt;
    void attempt.catch(() => { if (query.retiring === attempt) query.retiring = undefined; });
  }
  await query.retiring;
}

async function retireExactQuery(query, timeoutMs) {
  if (query.retired) return;
  query.queue.close();
  try { query.query?.close(); } catch {}
  query.abortController.abort();
  const deadline = Date.now() + timeoutMs;
  const killReserve = Math.min(1000, Math.floor(timeoutMs / 3));
  const termReserve = Math.min(1000, Math.floor((timeoutMs - killReserve) / 2));
  for (const owned of query.processes) {
    if (owned.exited && !processGroupAlive(owned.child.pid)) continue;
    const gracefulWait = Math.max(0, (deadline - termReserve - killReserve) - Date.now());
    if (gracefulWait > 0 && await waitForExit(owned, gracefulWait)) continue;
    if (owned.exited && !processGroupAlive(owned.child.pid)) continue;
    signalOwnedProcessGroup(owned.fingerprint, owned.groupIdentity, "SIGTERM");
    const termWait = Math.min(1000, Math.max(0, (deadline - killReserve) - Date.now()));
    if (await waitForExit(owned, termWait)) continue;
    signalOwnedProcessGroup(owned.fingerprint, owned.groupIdentity, "SIGKILL");
    if (!(await waitForExit(owned, Math.min(1000, Math.max(0, deadline - Date.now()))))) {
      throw fault("retirement_unconfirmed", true);
    }
  }
  if (query.processes.length === 0) {
    const settled = query.consumeLoop !== undefined
      && await promiseSettledBefore(query.consumeLoop, Math.max(0, deadline - Date.now()));
    if (!settled || !query.ended) throw fault("retirement_unconfirmed", true);
  }
  await removeProcessManifests(query);
  closeQueryStore(query);
  query.retired = true;
  query.ended = true;
  emitEvent(query, "retired");
  rememberTerminal(query);
}

async function pumpQuery(query) {
  try {
    for await (const value of query.query) {
      if (query.inputFailure !== undefined) break;
      emitEvent(query, "message", value);
    }
    if (query.inputFailure !== undefined) return;
    query.ended = true;
    emitEvent(query, "end");
  } catch {
    if (query.inputFailure !== undefined) return;
    query.ended = true;
    emitEvent(query, "fault", undefined, true);
  } finally {
    closeQueryStore(query);
    rememberTerminal(query);
  }
}

function beforeFreshInputConsumed(query, wasQueued) {
  if (query.freshContextOwner === undefined || query.freshContextClaim?.dispatch === "dispatching") return;
  try { query.freshContextClaim = query.freshContextOwner.markDispatching(query.freshContextClaim); }
  catch (error) {
    const normalized = normalizeStoreFault(error);
    const failure = fault(normalized.code, wasQueued || normalized.stateMayHaveChanged);
    query.inputFailure = failure;
    query.ended = true;
    emitEvent(query, "fault", undefined, failure.stateMayHaveChanged);
    try { query.query?.close(); } catch {}
    query.abortController.abort();
    rememberTerminal(query);
    throw failure;
  }
}

function closeQueryStore(query) {
  for (const model of query.mcpModels.values()) void model.close(false);
  const store = query.sessionStore;
  query.sessionStore = undefined;
  try { store?.close(); } catch {}
}

async function promiseSettledBefore(operation, timeoutMs) {
  if (timeoutMs <= 0) return false;
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(operation).then(() => true, () => true),
      new Promise((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(false), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function emitEvent(query, event, value, stateMayHaveChanged = false) {
  const frame = {
    v: PROTOCOL_VERSION,
    kind: "event",
    queryId: query.id,
    seq: query.nextSeq,
    event,
    ...(value === undefined ? {} : { value }),
    ...(stateMayHaveChanged ? { stateMayHaveChanged: true } : {})
  };
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(frame), "utf8") + 1; }
  catch {
    query.ended = true;
    if (event !== "fault") return emitEvent(query, "fault", undefined, true);
    return;
  }
  if (bytes > MAX_LINE_BYTES) {
    query.ended = true;
    if (event !== "fault") return emitEvent(query, "fault", undefined, true);
    return;
  }
  query.nextSeq += 1;
  query.events.push(frame);
  query.eventBytes += bytes;
  while (query.events.length > MAX_EVENTS || query.eventBytes > MAX_EVENT_BYTES) {
    const removed = query.events.shift();
    if (removed) query.eventBytes -= Buffer.byteLength(JSON.stringify(removed), "utf8") + 1;
  }
  void query.connection?.send(frame).catch(() => undefined);
}

function rememberTerminal(query) {
  if (!query.ended && !query.retired) return;
  const managerState = query.state;
  if (!managerState.terminalOrder.includes(query.id)) managerState.terminalOrder.push(query.id);
  while (managerState.terminalOrder.length > MAX_TERMINAL_QUERIES) {
    const id = managerState.terminalOrder.shift();
    const candidate = managerState.queries.get(id);
    if (candidate?.ended || candidate?.retired) {
      managerState.queries.delete(id);
      for (const [requestId, start] of managerState.starts) {
        if (start.queryId === id) managerState.starts.delete(requestId);
      }
    }
  }
}

async function queryOptions(value, query) {
  if (!record(value)) throw fault("invalid_request", false);
  const remoteRoot = absolutePath(process.env.JOKO_CLAUDE_RUNTIME_ROOT);
  const configRoot = join(remoteRoot, "profile");
  const tmpRoot = join(remoteRoot, "tmp");
  const executable = absolutePath(process.env.JOKO_CLAUDE_EXECUTABLE);
  const env = remoteEnvironment(value.env, configRoot, tmpRoot);
  const hooks = hookOptions(value.hooks, query);
  const managedAgentServer = value.managedAgentTool === undefined
    ? undefined
    : value.managedAgentTool === true
      ? createManagedAgentServer(query)
      : invalid();
  const mcpServers = value.mcpServers === undefined ? {} : emptyRecord(value.mcpServers, "MCP servers");
  const modelIds = productMcpModelIds(value.productMcpModels);
  const productMcpServers = createProductMcpServers(value.productMcpTools, query, modelIds);
  for (const [name, server] of Object.entries(productMcpServers)) mcpServers[name] = server;
  for (const serverId of modelIds) {
    const name = `joko_${createHash("sha256").update(serverId).digest("hex").slice(0, 24)}`;
    if (name === MANAGED_AGENT_SERVER || Object.hasOwn(mcpServers, name)) throw fault("mcp_catalog_invalid", false);
    mcpServers[name] = { type: "sdk", name, instance: new RemoteModelMcpServer(name, serverId, query) };
  }
  if (managedAgentServer !== undefined) mcpServers[MANAGED_AGENT_SERVER] = managedAgentServer;
  const options = {
    abortController: query.abortController,
    additionalDirectories: stringArray(value.additionalDirectories, "additional directories", 64, 16_384).map(absolutePath),
    allowDangerouslySkipPermissions: value.allowDangerouslySkipPermissions === true,
    ...(value.agent === undefined ? {} : { agent: boundedString(value.agent, "agent", 256) }),
    ...(value.agents === undefined ? {} : { agents: emptyRecord(value.agents, "agents") }),
    canUseTool: async (toolName, input, options) => {
      try {
        const result = await query.connection?.callback(query, "canUseTool", {
          toolName,
          input,
          options: callbackOptions(options)
        }, options.signal);
        return permissionResult(result, input);
      } catch {
        return { behavior: "deny", message: "The remote approval authority is unavailable.", interrupt: true };
      }
    },
    cwd: absolutePath(value.cwd),
    env,
    ...(value.extraArgs === undefined ? {} : { extraArgs: nullableStringRecord(value.extraArgs, "extra arguments") }),
    ...(value.getOAuthToken === true ? { getOAuthToken: async (options) => {
      try {
        const result = await query.connection?.callback(query, "oauth", {}, options.signal);
        if (!record(result) || (result.value !== null && typeof result.value !== "string")) return null;
        if (result.declined === true) options.onDecline?.();
        return result.value;
      } catch { return null; }
    } } : {}),
    ...(value.effort === undefined ? {} : { effort: effort(value.effort) }),
    ...(value.forwardSubagentText === true ? { forwardSubagentText: true } : {}),
    ...(hooks === undefined ? {} : { hooks }),
    includePartialMessages: true,
    ...(value.disallowedTools === undefined ? {} : { disallowedTools: stringArray(value.disallowedTools, "disallowed tools", 256, 512) }),
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcpServers }),
    ...(value.model === undefined ? {} : { model: boundedString(value.model, "model", 512) }),
    pathToClaudeCodeExecutable: executable,
    permissionMode: permissionMode(value.permissionMode),
    persistSession: value.persistSession === true,
    spawnClaudeCodeProcess: (options) => spawnOwned(query, options),
    ...(value.resume === undefined ? {} : { resume: uuid(value.resume) }),
    ...(value.sessionId === undefined ? {} : { sessionId: uuid(value.sessionId) }),
    ...(value.settings === undefined ? {} : { settings: jsonObject(value.settings, "settings") }),
    settingSources: stringArray(value.settingSources, "setting sources", 3, 16)
      .map((source) => source === "user" || source === "project" || source === "local" ? source : invalid()),
    ...(value.skills === undefined ? {} : { skills: stringArray(value.skills, "skills", 256, 512) }),
    ...(value.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
    systemPrompt: systemPrompt(value.systemPrompt),
    ...(value.title === undefined ? {} : { title: boundedString(value.title, "title", 4096) }),
    ...(managedAgentServer === undefined
      ? {}
      : { toolAliases: { Agent: MANAGED_AGENT_TOOL_NAME, Task: MANAGED_AGENT_TOOL_NAME } }),
    tools: tools(value.tools)
  };
  if (options.additionalDirectories.length > 0) throw fault("remote_extra_directories_unsupported", false);
  if ((options.resume ?? options.sessionId) !== query.sessionId) throw fault("session_mismatch", false);
  if (value.freshContextClaim !== undefined || value.freshContextAuthority !== undefined) {
    if (value.freshContextClaim === undefined || value.freshContextAuthority === undefined
      || value.sessionStoreAuthority !== undefined || value.sessionStoreAccess !== undefined) throw fault("invalid_store_access", false);
    const claim = freshContextInput(value.freshContextClaim);
    const context = await remoteFreshContextContext(query.state, value.freshContextAuthority);
    if (!record(claim.binding) || claim.binding.nativeSessionId !== query.sessionId
      || claim.binding.opaqueRef !== `claude-code:session:${query.sessionId}` || claim.workspaceRoot !== options.cwd
      || claim.lifecycle !== "adopted" || claim.sourceRetired !== true || claim.backendGeneration !== context.wire.generation
      || (claim.dispatch !== "never_dispatched" && claim.dispatch !== "dispatching")
      || (options.sessionId !== undefined && (options.resume !== undefined || claim.dispatch !== "never_dispatched"))) {
      throw fault("invalid_store_access", false);
    }
    let actual;
    try { actual = context.owner.getForBinding(claim); }
    catch (error) { throw normalizeStoreFault(error); }
    if (!sameFreshContextClaim(actual, claim)) throw fault("invalid_store_access", false);
    query.freshContextOwner = context.owner;
    query.freshContextClaim = actual;
  }
  if (value.sessionStoreAuthority !== undefined || value.sessionStoreAccess !== undefined) {
    if (value.sessionStoreAuthority === undefined || value.sessionStoreAccess === undefined) {
      throw fault("invalid_store_access", false);
    }
    const access = storeAccess(value.sessionStoreAccess);
    if (access.kind !== "session" || access.sessionId !== query.sessionId) {
      throw fault("invalid_store_access", false);
    }
    const context = await remoteSessionStoreContext(query.state, value.sessionStoreAuthority);
    const store = context.module.createClaudeDurableSessionStore(context.authority, access);
    query.sessionStore = store;
    options.sessionStore = sdkStoreBoundary(store, context.module.CLAUDE_SESSION_STORE_LIMITS.maximumBatchBytes);
  }
  return options;
}

function sameFreshContextClaim(actual, claim) {
  return actual !== undefined && record(claim.sourceBinding)
    && ["operationId", "sourceSessionId", "sessionId", "targetId", "workspaceAuthority", "workspaceRoot",
      "backendGeneration", "lifecycle", "dispatch", "sourceRetired", "revision"].every((key) => actual[key] === claim[key])
    && ["opaqueRef", "nativeSessionId", "generation"].every((key) => actual.binding[key] === claim.binding[key]
      && actual.sourceBinding[key] === claim.sourceBinding[key]);
}

function productMcpModelIds(value) {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > 256) throw fault("mcp_catalog_invalid", false);
  const identities = new Set();
  for (const item of value) {
    if (!record(item) || Object.keys(item).length !== 1 || typeof item.serverId !== "string") throw fault("mcp_catalog_invalid", false);
    const id = boundedString(item.serverId, "MCP server", 512);
    if (identities.has(id)) throw fault("mcp_catalog_invalid", false);
    identities.add(id);
  }
  return identities;
}

/** The remote SDK retains its normal in-process MCP transport. Only standard
 * protocol frames cross the original owned Query channel. */
class RemoteModelMcpServer extends McpServer {
  constructor(name, serverId, query) { super({ name, version: "0.1.0" }); this.serverId = serverId; this.query = query; this.active = undefined; }
  async connect(transport) {
    await this.active?.close();
    const query = this.query, connection = query.connection, channelId = randomUUID(), serverId = this.serverId;
    if (!connection || query.ended || query.retired || query.mcpModels.size >= 256) throw fault("mcp_model_unavailable", false);
    let closed = false;
    const originalClose = transport.onclose;
    const port = { transport, connection, serverId,
      close: async (notify = true) => {
        if (closed) return; closed = true; query.mcpModels.delete(channelId);
        if (this.active === port) this.active = undefined;
        try { await transport.close(); } catch {}
        if (notify && query.connection === connection && !connection.closed) await connection.callback(query, "productMcpClose", { serverId, channelId }).catch(() => {});
      },
    };
    query.mcpModels.set(channelId, port); this.active = port;
    transport.onmessage = message => {
      if (closed || query.connection !== connection || query.ended || query.retired) return;
      try {
        const parsed = JSONRPCMessageSchema.parse(message);
        if (jsonBytes(parsed) > MAX_MCP_PAYLOAD_BYTES) throw fault("mcp_message_invalid", false);
        void connection.callback(query, "productMcpMessage", { serverId, channelId, message: parsed }, query.abortController.signal).catch(error => {
          transport.onerror?.(error); void port.close(false);
        });
      } catch (error) { transport.onerror?.(error); void port.close(false); }
    };
    transport.onclose = () => { originalClose?.(); void port.close(); };
    try {
      await connection.callback(query, "productMcpConnect", { serverId, channelId }, query.abortController.signal);
      if (closed || query.connection !== connection || query.ended || query.retired) throw fault("mcp_model_retired", false);
      await transport.start();
    } catch (error) { await port.close(false); throw error; }
  }
  async close() { await this.active?.close(); }
}

async function mcpModelControl(connection, method, params) {
  const query = attachedQuery(connection, params);
  if (query.ended || query.retired || !Object.keys(params).every(key => ["queryId", "attachmentId", "serverId", "channelId", ...(method === "query.mcpMessage" ? ["message"] : [])].includes(key))) throw fault("mcp_model_retired", false);
  const channelId = uuid(params.channelId), serverId = boundedString(params.serverId, "MCP server", 512), model = query.mcpModels.get(channelId);
  if (model === undefined && method === "query.mcpClose") return {};
  if (!model || model.connection !== connection || model.serverId !== serverId) throw fault("mcp_model_retired", false);
  if (method === "query.mcpClose") { await model.close(false); return {}; }
  const message = JSONRPCMessageSchema.parse(params.message);
  if (jsonBytes(message) > MAX_MCP_PAYLOAD_BYTES) throw fault("mcp_message_invalid", false);
  await model.transport.send(message);
  return {};
}

function createProductMcpServers(value, query, modelIds = new Set()) {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > 10_000 || jsonBytes(value) > MAX_MCP_PAYLOAD_BYTES) {
    throw fault("mcp_catalog_invalid", false);
  }
  const groups = new Map();
  const identities = new Set();
  for (const item of value) {
    if (!record(item) || !Object.keys(item).every((key) =>
      ["serverId", "name", "description", "inputSchema", "outputSchema"].includes(key))) {
      throw fault("mcp_catalog_invalid", false);
    }
    const serverId = boundedString(item.serverId, "MCP server", 512);
    const name = boundedString(item.name, "MCP tool", 512);
    const description = item.description;
    if (typeof description !== "string" || Buffer.byteLength(description, "utf8") > 16_384
      || /[\x00-\x1f\x7f]/u.test(description)
      || !record(item.inputSchema)
      || jsonBytes(item.inputSchema) > 1024 * 1024
      || (item.outputSchema !== undefined && (!record(item.outputSchema)
        || item.outputSchema.type !== "object" || jsonBytes(item.outputSchema) > 1024 * 1024))) {
      throw fault("mcp_catalog_invalid", false);
    }
    const identity = `${serverId}\0${name}`;
    if (identities.has(identity)) throw fault("mcp_catalog_invalid", false);
    identities.add(identity);
    const group = groups.get(serverId) ?? [];
    group.push({ serverId, name, description, inputSchema: item.inputSchema, outputSchema: item.outputSchema });
    groups.set(serverId, group);
  }
  const servers = Object.create(null);
  const validator = new AjvJsonSchemaValidator();
  for (const [serverId, entries] of groups) {
    if (modelIds.has(serverId)) continue;
    const name = `joko_${createHash("sha256").update(serverId).digest("hex").slice(0, 24)}`;
    if (name === MANAGED_AGENT_SERVER || Object.hasOwn(servers, name)) throw fault("mcp_catalog_invalid", false);
    const instance = new McpServer({ name, version: "0.1.0" });
    for (const tool of entries) {
      let checkInput;
      let checkOutput;
      try {
        checkInput = validator.getValidator(tool.inputSchema);
        checkOutput = tool.outputSchema === undefined ? undefined : validator.getValidator(tool.outputSchema);
      } catch { throw fault("mcp_catalog_invalid", false); }
      instance.registerTool(tool.name, {
        description: tool.description,
        inputSchema: z.object({}).passthrough(),
        ...(checkOutput === undefined ? {} : { outputSchema: z.object({}).passthrough() })
      }, async (args, extra) => {
        const toolUseId = record(extra?._meta) ? extra._meta["claudecode/toolUseId"] : undefined;
        if (typeof toolUseId !== "string" || toolUseId.length === 0 || toolUseId.length > 512
          || /[\x00-\x1f\x7f]/u.test(toolUseId) || !(extra.signal instanceof AbortSignal)
          || !checkInput(args).valid || jsonBytes(args) > MAX_MCP_PAYLOAD_BYTES) {
          throw fault("mcp_callback_invalid", false);
        }
        const result = await query.connection?.callback(query, "productMcpTool", {
          serverId, name: tool.name, arguments: args, toolUseId
        }, extra.signal);
        if (!record(result) || !Array.isArray(result.content) || typeof result.isError !== "boolean"
          || (result.structuredContent !== undefined && !record(result.structuredContent))
          || jsonBytes(result) > MAX_MCP_PAYLOAD_BYTES
          || (!result.isError && checkOutput !== undefined && !checkOutput(result.structuredContent).valid)) {
          throw fault("mcp_callback_invalid", false);
        }
        return {
          content: result.content,
          isError: result.isError,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
          ...(result.bridgeMetadata === undefined ? {} : { _meta: { jokoMcpBridge: result.bridgeMetadata } })
        };
      });
    }
    instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: entries.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema })
      }))
    }));
    servers[name] = { type: "sdk", name, instance };
  }
  return servers;
}

function createManagedAgentServer(query) {
  return query.state.sdk.createSdkMcpServer({
    name: MANAGED_AGENT_SERVER,
    version: "0.1.0",
    tools: [{
      name: MANAGED_AGENT_TOOL,
      description: "Run an exactly configured Joko-managed Claude subagent.",
      inputSchema: {
        description: z.string().trim().min(1).max(512),
        prompt: z.string().min(1).max(1024 * 1024),
        subagent_type: z.string().trim().min(1).max(256).optional(),
        model: z.string().trim().min(1).max(512).optional(),
        run_in_background: z.boolean().optional(),
        name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u).optional(),
        team_name: z.string().max(256).optional(),
        mode: z.string().max(64).optional(),
        isolation: z.enum(["worktree", "remote"]).optional(),
        cwd: z.string().max(16_384).optional()
      },
      handler: async (input, extra) => {
        if (!record(extra) || !record(extra._meta)
          || typeof extra._meta["claudecode/toolUseId"] !== "string"
          || !(extra.signal instanceof AbortSignal)) throw fault("callback_invalid", false);
        const toolUseId = boundedString(extra._meta["claudecode/toolUseId"], "tool use id", 512);
        const value = { input, toolUseId };
        if (jsonBytes(value) > MAX_HOOK_PAYLOAD_BYTES) throw fault("callback_invalid", false);
        const result = await query.connection?.callback(query, "managedAgentTool", value, extra.signal);
        if (!record(result) || typeof result.text !== "string"
          || Buffer.byteLength(result.text, "utf8") > 64 * 1024
          || (result.isError !== undefined && typeof result.isError !== "boolean")) {
          throw fault("callback_invalid", false);
        }
        return {
          content: [{ type: "text", text: result.text }],
          ...(result.isError === true ? { isError: true } : {})
        };
      }
    }]
  });
}

function hookOptions(value, query) {
  if (value === undefined) return undefined;
  if (!record(value) || Object.keys(value).length === 0 || Object.keys(value).length > REMOTE_HOOK_EVENTS.size) {
    throw fault("hook_manifest_invalid", false);
  }
  const output = {};
  let callbackCount = 0;
  for (const [event, rawMatchers] of Object.entries(value)) {
    if (!REMOTE_HOOK_EVENTS.has(event) || !Array.isArray(rawMatchers)
      || rawMatchers.length === 0 || rawMatchers.length > MAX_CALLBACKS_PER_CONNECTION) {
      throw fault("hook_manifest_invalid", false);
    }
    output[event] = rawMatchers.map((rawMatcher, matcherIndex) => {
      if (!record(rawMatcher)) throw fault("hook_manifest_invalid", false);
      const hookCount = boundedInteger(rawMatcher.hookCount, "hook count", 1, MAX_CALLBACKS_PER_CONNECTION);
      callbackCount += hookCount;
      if (callbackCount > MAX_CALLBACKS_PER_CONNECTION) throw fault("hook_manifest_invalid", false);
      const matcher = optionalString(rawMatcher.matcher, "hook matcher", 512);
      const timeout = rawMatcher.timeout === undefined
        ? undefined
        : boundedInteger(rawMatcher.timeout, "hook timeout", 1, 3_600);
      return {
        ...(matcher === undefined ? {} : { matcher }),
        hooks: Array.from({ length: hookCount }, (_, hookIndex) => async (input, toolUseID, options) => {
          try {
            const result = await query.connection?.callback(query, "hook", hookCallbackValue(
              event,
              matcherIndex,
              hookIndex,
              input,
              toolUseID
            ), options.signal);
            return hookResult(result);
          } catch {
            if (event !== "PreToolUse") query.abortController.abort();
            return failedHookResult(event);
          }
        }),
        ...(timeout === undefined ? {} : { timeout })
      };
    });
  }
  return output;
}

function hookCallbackValue(event, matcherIndex, hookIndex, input, toolUseId) {
  if (!record(input) || input.hook_event_name !== event
    || (toolUseId !== undefined && (typeof toolUseId !== "string" || toolUseId.length === 0
      || Buffer.byteLength(toolUseId, "utf8") > 512 || /[\u0000-\u001f\u007f]/u.test(toolUseId)))) {
    throw fault("callback_invalid", false);
  }
  const value = { event, matcherIndex, hookIndex, input, ...(toolUseId === undefined ? {} : { toolUseId }) };
  if (jsonBytes(value) > MAX_HOOK_PAYLOAD_BYTES) throw fault("callback_invalid", false);
  return value;
}

function hookResult(value) {
  if (!record(value) || jsonBytes(value) > MAX_HOOK_PAYLOAD_BYTES) throw fault("callback_invalid", false);
  return value;
}

function failedHookResult(event) {
  return event === "PreToolUse"
    ? {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "The remote delegated-model authority is unavailable."
        }
      }
    : { continue: true };
}

function spawnOwned(query, options) {
  const tracksGroupIdentity = process.platform === "linux" || process.platform === "darwin";
  const groupIdentity = tracksGroupIdentity ? randomUUID() : undefined;
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: groupIdentity === undefined ? options.env : { ...(options.env ?? process.env), [QUERY_GROUP_ENV]: groupIdentity },
    signal: options.signal,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true
  });
  child.stderr.resume();
  const owned = { child, exited: child.exitCode !== null || child.signalCode !== null, exit: undefined, groupIdentity };
  owned.exit = new Promise((resolvePromise) => child.once("exit", () => {
    owned.exited = true;
    resolvePromise();
  }));
  try { persistProcessManifest(query, owned, options.command); }
  catch {
    signalProcessGroup(child.pid, "SIGKILL");
    throw fault("process_manifest_failed", true);
  }
  query.processes.push(owned);
  return child;
}

async function waitForExit(owned, timeoutMs) {
  if ((owned.exited || owned.child.exitCode !== null || owned.child.signalCode !== null)
    && !processGroupAlive(owned.child.pid)) return true;
  if (timeoutMs <= 0) return false;
  const deadline = Date.now() + timeoutMs;
  let timer;
  try {
    return await Promise.race([
      owned.exit.then(async () => {
        while (processGroupAlive(owned.child.pid) && Date.now() < deadline) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
        }
        return !processGroupAlive(owned.child.pid);
      }),
      new Promise((resolvePromise) => { timer = setTimeout(() => resolvePromise(false), timeoutMs); timer.unref?.(); })
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function reconcileOwner(connection, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const ownerKey = ownerIdentity(params.ownerKey);
  const ownerGeneration = boundedString(params.ownerGeneration, "owner generation", 256);
  const timeoutMs = boundedInteger(params.timeoutMs, "retirement timeout", 100, 120_000);
  for (const query of connection.state.queries.values()) {
    if (query.ownerKey !== ownerKey || query.ownerGeneration === ownerGeneration || query.retired) continue;
    await ensureQueryRetired(query, timeoutMs);
  }
  const manifests = await readProcessManifests(ownerKey);
  for (const manifest of manifests) {
    if (manifest.ownerGeneration === ownerGeneration) continue;
    await retireManifest(manifest, timeoutMs);
  }
  return { reconciled: true };
}

function manifestsRoot() {
  return join(absolutePath(process.env.JOKO_CLAUDE_RUNTIME_ROOT), "run", "queries");
}

function persistProcessManifest(query, owned, executable) {
  if (!Number.isSafeInteger(owned.child.pid) || owned.child.pid < 1) throw fault("process_identity_unavailable", true);
  const expectedExecutable = absolutePath(process.env.JOKO_CLAUDE_EXECUTABLE);
  if (executable !== expectedExecutable) throw fault("process_identity_unavailable", true);
  const fingerprint = processFingerprintSync(owned.child.pid, { spawning: true });
  if (!fingerprint || (typeof process.getuid === "function" && fingerprint.uid !== process.getuid())) {
    throw fault("process_identity_unavailable", true);
  }
  owned.fingerprint = fingerprint;
  const root = manifestsRoot();
  requirePrivateDirectorySync(root);
  const path = join(root, `${query.id}-${owned.child.pid}.json`);
  const value = {
    schema: 1,
    queryId: query.id,
    ownerKey: query.ownerKey,
    ownerGeneration: query.ownerGeneration,
    pid: owned.child.pid,
    birth: fingerprint.birth,
    commandHash: fingerprint.commandHash,
    executableHash: fingerprint.executableHash,
    uid: fingerprint.uid,
    ...(owned.groupIdentity === undefined ? {} : { groupIdentity: owned.groupIdentity }),
    createdAt: Date.now()
  };
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { lstatSync(path); throw fault("process_manifest_failed", true); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    renameSync(temporaryPath, path);
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch {}
    throw error;
  }
  owned.manifestPath = path;
  owned.fingerprint = fingerprint;
}

async function removeProcessManifests(query) {
  await Promise.all(query.processes.map(async (owned) => {
    if (owned.manifestPath) await removeManifest(owned.manifestPath);
  }));
}

async function readProcessManifests(ownerKey) {
  const root = manifestsRoot();
  await requirePrivateDirectory(root);
  let names;
  try { names = await readdir(root); }
  catch { throw fault("process_manifest_invalid", true); }
  const values = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(root, name);
    try {
      const file = await lstat(path);
      if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size < 2 || file.size > 4096
        || (process.platform !== "win32" && (file.mode & 0o077) !== 0)
        || (typeof process.getuid === "function" && file.uid !== process.getuid())) {
        throw fault("process_manifest_invalid", true);
      }
      const value = JSON.parse(await readFile(path, "utf8"));
      const nameSession = name.split("-").slice(0, 5).join("-");
      if (!UUID.test(nameSession) || !record(value) || value.schema !== 1 || value.queryId !== nameSession
        || name !== `${value.queryId}-${value.pid}.json`
        || !sha256(value.ownerKey)
        || !UUID.test(value.queryId)
        || typeof value.ownerGeneration !== "string" || value.ownerGeneration.length === 0
        || value.ownerGeneration.length > 256 || /[\u0000-\u001f\u007f]/u.test(value.ownerGeneration)
        || !Number.isSafeInteger(value.pid) || value.pid < 1
        || typeof value.birth !== "string" || value.birth.length === 0 || value.birth.length > 512
        || !sha256(value.commandHash) || !sha256(value.executableHash)
        || !Number.isSafeInteger(value.uid) || value.uid < 0 || value.uid !== file.uid
        || (value.groupIdentity !== undefined && (typeof value.groupIdentity !== "string" || !UUID.test(value.groupIdentity)))
        || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) throw fault("process_manifest_invalid", true);
      if (value.ownerKey === ownerKey) values.push({ ...value, path });
    } catch (error) {
      if (error?.code === "process_manifest_invalid") throw error;
      throw fault("process_manifest_invalid", true);
    }
  }
  return values;
}

async function retireManifest(manifest, timeoutMs) {
  const expected = manifestFingerprint(manifest);
  signalOwnedProcessGroup(expected, manifest.groupIdentity, "SIGTERM");
  if (!(await waitGroupGone(manifest.pid, Math.min(timeoutMs, 2_000)))) {
    signalOwnedProcessGroup(expected, manifest.groupIdentity, "SIGKILL");
    if (!(await waitGroupGone(manifest.pid, Math.min(timeoutMs, 2_000)))) throw fault("retirement_unconfirmed", true);
  }
  await removeManifest(manifest.path);
}

async function removeManifest(path) {
  try { await unlink(path); }
  catch (error) {
    if (error?.code !== "ENOENT") throw fault("process_manifest_cleanup_failed", true);
  }
}

function linuxProcessStamp(pid, spawning) {
  const info = lstatSync(`/proc/${pid}`);
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  if (stat.length > 16 * 1024) return undefined;
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/u);
  if (!fields[19] || !/^[0-9]+$/u.test(fields[19])) return undefined;
  if (spawning && (fields[0] === "Z" || Number(fields[1]) !== process.pid
    || Number(fields[2]) !== pid || Number(fields[3]) !== pid || info.uid !== process.getuid())) return undefined;
  const executable = statSync(`/proc/${pid}/exe`, { bigint: true });
  return {
    pid,
    birth: `linux:${fields[19]}`,
    executableHash: createHash("sha256").update(`${executable.dev}:${executable.ino}`).digest("hex"),
    uid: info.uid
  };
}

function processFingerprintSync(pid, { spawning = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
  if (process.platform === "linux") {
    try {
      const stamp = linuxProcessStamp(pid, spawning);
      if (!stamp) return undefined;
      let command = readFileSync(`/proc/${pid}/cmdline`);
      // The exec pipe can close before Linux publishes argv. Only the synchronous
      // first capture of our detached child may wait for that same image.
      if (spawning && command.byteLength === 0) {
        const delay = new Int32Array(new SharedArrayBuffer(4));
        for (const ms of [1, 2, 4, 8, 16]) {
          Atomics.wait(delay, 0, 0, ms);
          command = readFileSync(`/proc/${pid}/cmdline`);
          const current = linuxProcessStamp(pid, true);
          if (!current || current.birth !== stamp.birth || current.uid !== stamp.uid
            || current.executableHash !== stamp.executableHash) return undefined;
          if (command.byteLength !== 0) break;
        }
      }
      if (command.byteLength === 0 || command.byteLength > 64 * 1024) return undefined;
      return { ...stamp, commandHash: createHash("sha256").update(command).digest("hex") };
    } catch { return undefined; }
  }
  if (process.platform === "win32") {
    const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($null -eq $p){exit 3}; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Out.Write(($p | Select-Object ProcessId,CreationDate,ExecutablePath,CommandLine | ConvertTo-Json -Compress))`;
    const observed = spawnSync("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script
    ], { encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 128 * 1024 });
    if (observed.status !== 0 || typeof observed.stdout !== "string" || observed.stdout.length === 0) return undefined;
    try {
      const value = JSON.parse(observed.stdout);
      if (value.ProcessId !== pid) return undefined;
      const executable = absolutePath(value.ExecutablePath, win32);
      const commandLine = boundedString(value.CommandLine, "process command", 64 * 1024);
      const birth = boundedString(value.CreationDate, "process birth", 512);
      return {
        pid,
        birth: `win32:${birth}`,
        commandHash: createHash("sha256").update(commandLine).digest("hex"),
        executableHash: createHash("sha256").update(executable.toLowerCase()).digest("hex"),
        uid: 0
      };
    } catch { return undefined; }
  }
  const started = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
  const command = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
  const executable = spawnSync("/bin/ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
  const owner = spawnSync("/bin/ps", ["-p", String(pid), "-o", "uid="], { encoding: "utf8" });
  const birth = started.status === 0 ? started.stdout.trim() : "";
  const commandLine = command.status === 0 ? command.stdout.trim() : "";
  const executablePath = executable.status === 0 ? executable.stdout.trim() : "";
  const uid = owner.status === 0 && /^[0-9]+$/u.test(owner.stdout.trim()) ? Number(owner.stdout.trim()) : -1;
  if (birth.length === 0 || commandLine.length === 0 || executablePath.length === 0
    || !Number.isSafeInteger(uid) || uid < 0 || Buffer.byteLength(commandLine, "utf8") > 64 * 1024) return undefined;
  return {
    pid,
    birth: `${process.platform}:${birth}`,
    commandHash: createHash("sha256").update(commandLine).digest("hex"),
    executableHash: createHash("sha256").update(executablePath).digest("hex"),
    uid
  };
}

function fingerprintsMatch(left, right) {
  return left !== undefined && right !== undefined
    && left.pid === right.pid
    && left.birth === right.birth
    && left.commandHash === right.commandHash
    && left.executableHash === right.executableHash
    && left.uid === right.uid;
}

function manifestFingerprint(value) {
  return {
    pid: value.pid,
    birth: value.birth,
    commandHash: value.commandHash,
    executableHash: value.executableHash,
    uid: value.uid
  };
}

function sha256(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function ownerIdentity(value) {
  if (!sha256(value)) throw fault("invalid_request", false);
  return value;
}

function requirePrivateDirectorySync(path) {
  try {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      || (typeof process.getuid === "function" && info.uid !== process.getuid())
      || !samePath(realpathSync(path), resolve(path))) throw fault("process_manifest_invalid", true);
  } catch (error) {
    if (error?.code === "process_manifest_invalid") throw error;
    throw fault("process_manifest_invalid", true);
  }
}

async function requirePrivateDirectory(path) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      || (typeof process.getuid === "function" && info.uid !== process.getuid())
      || !samePath(await realpath(path), resolve(path))) throw fault("process_manifest_invalid", true);
  } catch (error) {
    if (error?.code === "process_manifest_invalid") throw error;
    throw fault("process_manifest_invalid", true);
  }
}

function processGroupAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(process.platform === "win32" ? pid : -pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
}

function signalProcessGroup(pid, signal) {
  try { process.kill(process.platform === "win32" ? pid : -pid, signal); } catch {}
}

function linuxProcessGroupMember(pid, owner, identity) {
  const directory = `/proc/${pid}`;
  try {
    const state = readFileSync(`${directory}/stat`, "utf8");
    const fields = state.slice(state.lastIndexOf(")") + 2).trim().split(/\s+/u);
    if (fields[0] === "Z" || Number(fields[2]) !== owner.pid || Number(fields[3]) !== owner.pid
      || lstatSync(directory).uid !== owner.uid) return false;
    const file = openSync(`${directory}/environ`, "r");
    try {
      const buffer = Buffer.allocUnsafe(256 * 1024);
      const bytes = buffer.subarray(0, readSync(file, buffer, 0, buffer.byteLength, null));
      const field = Buffer.from(`${QUERY_GROUP_ENV}=${identity}\0`);
      const offset = bytes.indexOf(field);
      return offset >= 0 && (offset === 0 || bytes[offset - 1] === 0);
    } finally { closeSync(file); }
  } catch { return false; }
}

function darwinProcessGroupHasOwner(owner, identity) {
  if (process.arch !== "arm64" && process.arch !== "x64") return false;
  const listing = spawnSync("/bin/ps", ["-axo", "pid=,pgid=,uid="], { encoding: "utf8", timeout: 1_000, maxBuffer: 1024 * 1024 });
  if (listing.status !== 0) return false;
  const candidates = [];
  for (const line of listing.stdout.split("\n")) {
    const [pid, group, uid] = line.trim().split(/\s+/u).map(Number);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || group !== owner.pid || uid !== owner.uid) continue;
    const mib = Buffer.alloc(12);
    mib.writeInt32LE(1, 0); // CTL_KERN
    mib.writeInt32LE(49, 4); // KERN_PROCARGS2
    mib.writeInt32LE(pid, 8);
    candidates.push([pid, mib.toString("base64")]);
    if (candidates.length === 64) break;
  }
  if (candidates.length === 0) return false;
  const maximumArguments = 256 * 1024 + 4;
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(maximumArguments));
  // Match the inherited marker inside the original session. Return only the proof.
  const proof = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
    ObjC.import('Foundation');
    ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'unsigned long long', 'void *', 'int']]);
    ObjC.bindFunction('getpgid', ['int', ['int']]);
    ObjC.bindFunction('getsid', ['int', ['int']]);
    ObjC.bindFunction('sysctl', ['int', ['void *', 'unsigned int', 'void *', 'void *', 'void *', 'unsigned long']]);
    function decode(value) { return $.NSMutableData.alloc.initWithBase64EncodedStringOptions(value, 0); }
    function bytes(data) { return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSISOLatin1StringEncoding)); }
    function word(value, offset) {
      return (value.charCodeAt(offset) | value.charCodeAt(offset + 1) << 8 |
        value.charCodeAt(offset + 2) << 16 | value.charCodeAt(offset + 3) << 24) >>> 0;
    }
    function birth(pid) {
      if ($.getpgid(pid) !== ${owner.pid} || $.getsid(pid) !== ${owner.pid}) return null;
      var info = $.NSMutableData.dataWithLength(136);
      if ($.proc_pidinfo(pid, 3, 1, info.mutableBytes, 136) !== 136) return null;
      var state = bytes(info);
      if (!state || state.length !== 136 || word(state, 12) !== pid || word(state, 20) !== ${owner.uid} || word(state, 4) === 5) return null;
      return state.slice(120, 136);
    }
    function matches(value) {
      var nul = String.fromCharCode(0);
      var argc = word(value, 0);
      var start = value.indexOf(nul, 4) + 1;
      if (argc < 1 || argc > 4096 || start <= 4) return false;
      while (value.charAt(start) === nul) start++;
      for (var index = 0; index < argc; index++) {
        start = value.indexOf(nul, start) + 1;
        if (start === 0) return false;
      }
      return value.indexOf(${JSON.stringify(`\0${QUERY_GROUP_ENV}=${identity}\0`)}, start - 1) >= 0;
    }
    function run() {
      var args = $.NSMutableData.dataWithLength(${maximumArguments});
      return ${JSON.stringify(candidates)}.some(function(candidate) {
        var pid = candidate[0], first = birth(pid);
        if (!first) return false;
        var mib = decode(candidate[1]), length = decode('${size.toString("base64")}');
        if ($.sysctl(mib.bytes, 3, args.mutableBytes, length.mutableBytes, null, 0) !== 0) return false;
        var count = word(bytes(length), 0);
        return count >= 8 && count <= ${maximumArguments} && matches(bytes(args).slice(0, count)) && birth(pid) === first;
      });
    }`], { encoding: "utf8", timeout: 2_000, maxBuffer: 1024 });
  return proof.status === 0 && proof.stdout.trim() === "true";
}

function signalOwnedProcessGroup(owner, identity, signal) {
  const leader = processFingerprintSync(owner.pid);
  if (fingerprintsMatch(leader, owner)) { signalProcessGroup(owner.pid, signal); return; }
  if (!processGroupAlive(owner.pid)) return;
  // Only a live member of the original detached session may stand in
  // for its reaped leader. A reused group number grants no signal authority.
  if (leader === undefined && identity !== undefined && (
    process.platform === "linux" && readdirSync("/proc").some(name => /^[1-9][0-9]*$/u.test(name) && linuxProcessGroupMember(name, owner, identity))
    || process.platform === "darwin" && darwinProcessGroupHasOwner(owner, identity)
  )) {
    signalProcessGroup(owner.pid, signal);
    return;
  }
  if (processGroupAlive(owner.pid)) throw fault("retirement_unconfirmed", true);
}

async function waitGroupGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (processGroupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return !processGroupAlive(pid);
}

async function sessionOperation(connection, params, operation) {
  if (!record(params)) throw fault("invalid_request", false);
  const controller = new AbortController();
  connection.controllers.add(controller);
  try { return await operation(controller.signal); }
  finally { connection.controllers.delete(controller); }
}

function attachedQuery(connection, params) {
  if (!record(params)) throw fault("invalid_request", false);
  const query = requiredQuery(connection.state, uuid(params.queryId));
  if (query.connection !== connection || params.attachmentId !== query.attachmentId) throw fault("attachment_stale", true);
  return query;
}

function requiredQuery(managerState, id) {
  const query = managerState.queries.get(id);
  if (!query) throw fault("query_missing", true);
  return query;
}

function remoteEnvironment(value, configRoot, tmpRoot) {
  if (!record(value)) throw fault("invalid_environment", false);
  const output = {};
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ"]) {
    const item = process.env[name];
    if (typeof item === "string" && Buffer.byteLength(item, "utf8") <= 4096) output[name] = item;
  }
  for (const [key, raw] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key)) throw fault("invalid_environment", false);
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 1024 * 1024) throw fault("invalid_environment", false);
    const upperKey = key.toUpperCase();
    if (PATH_BACKED_CREDENTIALS.has(upperKey) && raw.length > 0) throw fault("path_credential_unsupported", false);
    if (key === upperKey && ENVIRONMENT_PREFIXES.some((prefix) => key.startsWith(prefix))) output[key] = raw;
  }
  delete output.CLAUDE_CODE_GIT_BASH_PATH;
  output.HOME = configRoot;
  output.PATH = fixedRuntimePath();
  output.TMPDIR = tmpRoot;
  output.TMP = tmpRoot;
  output.TEMP = tmpRoot;
  output.CLAUDE_CONFIG_DIR = configRoot;
  output.CLAUDE_CODE_TMPDIR = tmpRoot;
  output.CLAUDE_AGENT_SDK_CLIENT_APP = "joko/0.1.0";
  return output;
}

function userMessage(value, sessionId) {
  if (!record(value) || value.type !== "user" || !record(value.message) || value.message.role !== "user"
    || value.parent_tool_use_id !== null || !validInputOrigin(value.origin)
    || !UUID.test(value.uuid)) throw fault("invalid_input", false);
  const content = value.message.content;
  if (typeof content !== "string" && !Array.isArray(content)) throw fault("invalid_input", false);
  if (Buffer.byteLength(JSON.stringify(content), "utf8") > 24 * 1024 * 1024) throw fault("invalid_input", false);
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, origin: { ...value.origin }, uuid: value.uuid };
}

function validInputOrigin(value) {
  if (!record(value)) return false;
  if (value.kind === "human" || value.kind === "task-notification") return Object.keys(value).length === 1;
  if (value.kind !== "peer" || typeof value.from !== "string" || value.from.length === 0
    || Buffer.byteLength(value.from, "utf8") > 512 || /[\u0000-\u001f\u007f]/u.test(value.from)) return false;
  if (value.fromMode !== undefined && value.fromMode !== "bypass" && value.fromMode !== "prompting") return false;
  for (const key of ["senderTaskId", "body"]) {
    if (value[key] !== undefined && (typeof value[key] !== "string"
      || Buffer.byteLength(value[key], "utf8") > (key === "body" ? 1024 * 1024 : 512))) return false;
  }
  return Object.keys(value).every((key) => ["kind", "from", "fromMode", "senderTaskId", "body"].includes(key));
}

function callbackOptions(value) {
  return {
    ...(Array.isArray(value.suggestions) ? { suggestions: value.suggestions } : {}),
    ...(typeof value.blockedPath === "string" ? { blockedPath: value.blockedPath } : {}),
    ...(typeof value.decisionReason === "string" ? { decisionReason: value.decisionReason } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.displayName === "string" ? { displayName: value.displayName } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    toolUseID: boundedString(value.toolUseID, "tool use id", 512),
    ...(typeof value.agentID === "string" ? { agentID: boundedString(value.agentID, "agent id", 512) } : {}),
    requestId: boundedString(value.requestId, "callback request id", 512)
  };
}

function permissionResult(value, input) {
  if (!record(value)) return { behavior: "deny", message: "The remote approval response was invalid.", interrupt: true };
  if (value.behavior === "allow" && record(value.updatedInput)) {
    return {
      behavior: "allow",
      updatedInput: value.updatedInput,
      ...(Array.isArray(value.updatedPermissions) ? { updatedPermissions: value.updatedPermissions } : {})
    };
  }
  if (value.behavior === "deny" && typeof value.message === "string") {
    return { behavior: "deny", message: value.message, ...(value.interrupt === true ? { interrupt: true } : {}) };
  }
  return { behavior: "deny", message: "The remote approval response was invalid.", interrupt: true };
}

function permissionMode(value) {
  if (["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"].includes(value)) return value;
  throw fault("invalid_request", false);
}

function effort(value) {
  if (["low", "medium", "high", "xhigh", "max"].includes(value)) return value;
  throw fault("invalid_request", false);
}

function flagSettings(value) {
  if (!record(value)) throw fault("invalid_request", false);
  const output = {};
  if (value.effortLevel !== undefined) output.effortLevel = value.effortLevel === null ? null : effort(value.effortLevel);
  if (value.autoCompactWindow !== undefined) {
    output.autoCompactWindow = value.autoCompactWindow === null
      ? null
      : boundedInteger(value.autoCompactWindow, "auto compact window", 1, Number.MAX_SAFE_INTEGER);
  }
  if (value.fastMode !== undefined) {
    if (value.fastMode !== null && typeof value.fastMode !== "boolean") throw fault("invalid_request", false);
    output.fastMode = value.fastMode;
  }
  if (value.permissions !== undefined) {
    if (value.permissions !== null) {
      if (!record(value.permissions)) throw fault("invalid_request", false);
      const directories = stringArray(value.permissions.additionalDirectories ?? [], "additional directories", 64, 16_384);
      if (directories.length > 0) throw fault("remote_extra_directories_unsupported", false);
      output.permissions = { additionalDirectories: [] };
    } else output.permissions = null;
  }
  return output;
}

function systemPrompt(value) {
  if (!record(value) || value.type !== "preset" || value.preset !== "claude_code") throw fault("invalid_request", false);
  return { type: "preset", preset: "claude_code", ...(value.append === undefined ? {} : { append: boundedString(value.append, "system prompt", 1024 * 1024) }) };
}

function tools(value) {
  if (Array.isArray(value)) return stringArray(value, "tools", 256, 512);
  if (record(value) && value.type === "preset" && value.preset === "claude_code") return { type: "preset", preset: "claude_code" };
  throw fault("invalid_request", false);
}

function nullableStringRecord(value, label) {
  if (!record(value) || Object.keys(value).length > 256) throw fault("invalid_request", false);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [boundedString(key, label, 512), item === null ? null : boundedString(item, label, 4096)]));
}

function jsonObject(value) {
  if (!record(value) || Buffer.byteLength(JSON.stringify(value), "utf8") > 1024 * 1024) throw fault("invalid_request", false);
  return value;
}

function emptyRecord(value) {
  if (!record(value) || Object.keys(value).length !== 0) throw fault("invalid_request", false);
  return {};
}

function stringArray(value, label, maximum, itemBytes) {
  if (!Array.isArray(value) || value.length > maximum) throw fault("invalid_request", false);
  return value.map((item) => boundedString(item, label, itemBytes));
}

function uuid(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw fault("invalid_request", false);
  return value.toLowerCase();
}

function absolutePath(value, paths = process.env.JOKO_CLAUDE_LOCATOR_MODE === "device-peer" && process.platform === "win32"
    ? win32
    : posix) {
  if (typeof value !== "string" || value.length === 0 || value.length > 16_384 || value.includes("\0")
    || !paths.isAbsolute(value) || paths.resolve(value) !== value) {
    throw fault("invalid_path", false);
  }
  return value;
}

function samePath(left, right) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function runtimeSocketPath(runtimeRoot) {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\joko-claude-${createHash("sha256").update(runtimeRoot.toLowerCase()).digest("hex").slice(0, 32)}`
    : join(runtimeRoot, "run", "manager.sock");
}

function boundedString(value, label, maximumBytes) {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maximumBytes || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw fault("invalid_request", false);
  }
  return value;
}

function optionalString(value, label, maximumBytes) {
  return value === undefined ? undefined : boundedString(value, label, maximumBytes);
}

function boundedInteger(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw fault("invalid_request", false);
  return value;
}

function string(value) {
  return boundedString(value, "identity", 512);
}

function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function jsonBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
  catch { return Number.POSITIVE_INFINITY; }
}

function invalid() { throw fault("invalid_request", false); }

function fault(code, stateMayHaveChanged) {
  const error = new Error(code);
  error.code = code;
  error.stateMayHaveChanged = stateMayHaveChanged;
  return error;
}

function normalizeFault(error) {
  return error && typeof error.code === "string"
    ? { code: error.code, stateMayHaveChanged: error.stateMayHaveChanged === true }
    : { code: "operation_failed", stateMayHaveChanged: true };
}

async function readManagerLock(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1
      || (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      || (typeof process.getuid === "function" && info.uid !== process.getuid()) || info.size < 2 || info.size > 4096) {
      throw fault("manager_lock_invalid", true);
    }
    const value = JSON.parse(await readFile(path, "utf8"));
    if (!record(value) || value.schema !== 1 || !sha256(value.managerSha256)
      || !Number.isSafeInteger(value.pid) || value.pid < 1
      || typeof value.birth !== "string" || value.birth.length === 0 || value.birth.length > 512
      || !sha256(value.commandHash) || !sha256(value.executableHash)
      || !Number.isSafeInteger(value.uid) || value.uid < 0
      || (process.platform !== "win32" && value.uid !== info.uid)) {
      throw fault("manager_lock_invalid", true);
    }
    return manifestFingerprint(value);
  } catch (error) {
    if (error?.code === "ENOENT") throw error;
    if (error?.code === "manager_lock_invalid") throw error;
    throw fault("manager_lock_invalid", true);
  }
}

let managerFingerprint;

function windowsManagerBirth(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
  // Query the kernel through .NET. Serialize like the existing Win32_Process receipt.
  const script = `$ErrorActionPreference='Stop'; $p=[Diagnostics.Process]::GetProcessById(${pid}); $start=$p.StartTime; $date=$start.AddTicks(-($start.Ticks % 10)); [Console]::Out.Write(([pscustomobject]@{CreationDate=$date} | ConvertTo-Json -Compress))`;
  const observed = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script
  ], { encoding: "utf8", windowsHide: true, timeout: 8_000, maxBuffer: 4096 });
  if (observed.status !== 0 || !observed.stdout) return undefined;
  try { return `win32:${boundedString(JSON.parse(observed.stdout).CreationDate, "process birth", 512)}`; }
  catch { return undefined; }
}

function currentManagerFingerprint() {
  if (managerFingerprint) return managerFingerprint;
  if (process.platform !== "win32") return managerFingerprint ??= processFingerprintSync(process.pid);
  const birth = windowsManagerBirth(process.pid);
  if (birth === undefined) return undefined;
  const command = JSON.stringify([process.argv0, ...process.execArgv, ...process.argv.slice(1)]);
  const executable = absolutePath(process.execPath, win32).toLowerCase();
  return managerFingerprint = {
    pid: process.pid,
    birth,
    commandHash: createHash("sha256").update(command).digest("hex"),
    executableHash: createHash("sha256").update(executable).digest("hex"),
    uid: 0
  };
}

function managerOwnerMayBeAlive(owner) {
  if (process.platform === "win32") {
    const birth = owner.pid === process.pid ? currentManagerFingerprint()?.birth : windowsManagerBirth(owner.pid);
    if (birth !== undefined) {
      if (birth === owner.birth) return true;
      // Confirm a mismatch with the original probe for receipts written by earlier managers.
      const original = processFingerprintSync(owner.pid);
      if (original !== undefined) return original.birth === owner.birth;
    }
  } else {
    const current = owner.pid === process.pid ? currentManagerFingerprint() : processFingerprintSync(owner.pid);
    if (current !== undefined) return current.birth === owner.birth;
  }
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return error?.code !== "ESRCH"; }
}

async function removeEmptyManagerLock(path) {
  try { await rmdir(path); }
  catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error; }
}

async function reclaimManagerLock(path, info) {
  if (info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    || (typeof process.getuid === "function" && info.uid !== process.getuid())
    || !samePath(await realpath(path), resolve(path))) throw fault("manager_lock_invalid", true);
  if (info.isDirectory()) {
    const files = await readdir(path);
    if (files.length === 0) { await removeEmptyManagerLock(path); return true; }
    const [file] = files;
    if (files.length !== 1 || !/^owner-[0-9a-f-]{36}\.json$/u.test(file)) throw fault("manager_lock_invalid", true);
    const manifest = join(path, file);
    if (managerOwnerMayBeAlive(await readManagerLock(manifest))) return false;
    // Only the observed generation has this name. A successor can publish a
    // different owner before rmdir runs, which then leaves its directory intact.
    await unlink(manifest).catch(error => { if (error?.code !== "ENOENT") throw error; });
    await removeEmptyManagerLock(path);
    return true;
  }
  if (!info.isFile() || info.nlink !== 1) throw fault("manager_lock_invalid", true);
  if (info.size === 0) {
    // Earlier versions opened the file before writing the process identity.
    if (Date.now() - info.mtimeMs < 15_000) return false;
  } else if (managerOwnerMayBeAlive(await readManagerLock(path))) return false;
  const observed = lstatSync(path, { throwIfNoEntry: false });
  if (observed === undefined) return true;
  if (!observed.isFile() || observed.dev !== info.dev || observed.ino !== info.ino
    || observed.size !== info.size || observed.ctimeMs !== info.ctimeMs || observed.mtimeMs !== info.mtimeMs) return false;
  // unlink cannot remove another contender's published lock directory.
  try { unlinkSync(path); }
  catch (error) { if (!["ENOENT", "EISDIR", "EPERM"].includes(error?.code)) throw error; }
  return true;
}

export async function acquireManagerLock(path) {
  const owner = currentManagerFingerprint();
  if (!owner || (typeof process.getuid === "function" && owner.uid !== process.getuid())) throw fault("manager_lock_invalid", true);
  const nonce = randomUUID();
  const pendingDirectory = `${path}.pending-${nonce}`;
  const name = `owner-${nonce}.json`;
  const uncommitted = join(pendingDirectory, name);
  await mkdir(pendingDirectory, { mode: 0o700 });
  let published = false;
  try {
    await writeFile(uncommitted, `${JSON.stringify({ schema: 1, managerSha256: MANAGER_SHA256, ...owner })}\n`,
      { flag: "wx", mode: 0o600, flush: true });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await lstat(path).catch(error => { if (error?.code !== "ENOENT") throw error; });
      if (current) {
        try { if (!await reclaimManagerLock(path, current)) return undefined; }
        catch (error) {
          const observed = lstatSync(path, { throwIfNoEntry: false });
          if (error?.code === "ENOENT" || observed === undefined || observed.ino !== current.ino || observed.dev !== current.dev) continue;
          throw error;
        }
      }
      try { await rename(pendingDirectory, path); }
      catch (error) {
        if (["EEXIST", "ENOTEMPTY", "EISDIR", "ENOTDIR", "EPERM", "EACCES"].includes(error?.code)) continue;
        throw error;
      }
      published = true;
      return async () => {
        const manifest = join(path, name);
        if (!fingerprintsMatch(await readManagerLock(manifest), owner)) throw fault("manager_lock_changed", true);
        await unlink(manifest);
        await removeEmptyManagerLock(path);
      };
    }
    return undefined;
  } finally {
    if (!published) {
      await unlink(uncommitted).catch(error => { if (error?.code !== "ENOENT") throw error; });
      await removeEmptyManagerLock(pendingDirectory);
    }
  }
}

async function runDaemon(socketPath, runtimeRoot, executable) {
  runtimeRoot = absolutePath(runtimeRoot);
  executable = absolutePath(executable);
  const locatorMode = process.env.JOKO_CLAUDE_LOCATOR_MODE === "device-peer";
  const expectedSocket = runtimeSocketPath(runtimeRoot);
  if (socketPath !== expectedSocket) throw fault("runtime_layout_invalid", false);
  const expectedNode = process.platform === "win32"
    ? join(runtimeRoot, "current", "node", "node.exe")
    : join(runtimeRoot, "current", "node", "bin", "node");
  const expectedManager = join(runtimeRoot, "current", "manager.mjs");
  const executableRoot = join(runtimeRoot, "current", "node_modules", "@anthropic-ai");
  const executableRelative = relative(executableRoot, executable);
  if (locatorMode
    ? process.env.JOKO_CLAUDE_EXECUTABLE === undefined
      || !samePath(executable, absolutePath(process.env.JOKO_CLAUDE_EXECUTABLE))
    : !samePath(resolve(process.execPath), resolve(expectedNode))
      || !samePath(resolve(fileURLToPath(import.meta.url)), resolve(expectedManager))
      || executableRelative === "" || executableRelative === ".."
      || executableRelative.startsWith(`..${sep}`) || isAbsolute(executableRelative)
      || !["claude", "claude.exe"].includes(executable.slice(executable.lastIndexOf(sep) + 1).toLowerCase())) {
    throw fault("runtime_layout_invalid", false);
  }
  process.env.JOKO_CLAUDE_RUNTIME_ROOT = runtimeRoot;
  process.env.JOKO_CLAUDE_EXECUTABLE = executable;
  const profileRoot = join(runtimeRoot, "profile");
  const temporaryRoot = join(runtimeRoot, "tmp");
  if (process.env.HOME !== profileRoot || process.env.CLAUDE_CONFIG_DIR !== profileRoot
    || process.env.CLAUDE_CODE_TMPDIR !== temporaryRoot || process.env.TMPDIR !== temporaryRoot) {
    throw fault("runtime_environment_invalid", false);
  }
  const runRoot = join(runtimeRoot, "run");
  if (locatorMode) {
    for (const directory of [runtimeRoot, profileRoot, temporaryRoot, runRoot]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }
  }
  await requirePrivateDirectory(runtimeRoot);
  await requirePrivateDirectory(profileRoot);
  await requirePrivateDirectory(temporaryRoot);
  await requirePrivateDirectory(runRoot);
  const queriesRoot = join(runRoot, "queries");
  try { await mkdir(queriesRoot, { mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw fault("runtime_layout_invalid", false); }
  await requirePrivateDirectory(queriesRoot);
  const lockPath = join(runRoot, "manager.lock");
  let releaseManagerLock;
  try { releaseManagerLock = await acquireManagerLock(lockPath); }
  catch { process.exitCode = 74; return; }
  if (!releaseManagerLock) { process.exitCode = 73; return; }
  const existing = await connectSocket(socketPath).catch(() => undefined);
  if (existing) {
    existing.destroy();
    await releaseManagerLock();
    process.exitCode = 73;
    return;
  }
  if (process.platform !== "win32") await unlink(socketPath).catch(() => undefined);
  const managerState = createManagerState();
  const server = net.createServer((socket) => new ManagerConnection(socket, managerState));
  const finish = async () => {
    server.close();
    if (process.platform !== "win32") await unlink(socketPath).catch(() => undefined);
    await releaseManagerLock().catch(() => undefined);
  };
  process.once("SIGTERM", () => void finish().finally(() => process.exit(0)));
  process.once("SIGINT", () => void finish().finally(() => process.exit(0)));
  try {
    await new Promise((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolvePromise());
    });
  } catch (error) {
    await releaseManagerLock().catch(() => undefined);
    throw error;
  }
  if (process.platform !== "win32") await chmod(socketPath, 0o600);
}

async function connectSocket(socketPath) {
  return await new Promise((resolvePromise, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => resolvePromise(socket));
    socket.once("error", reject);
  });
}

async function ensureDaemon(socketPath, runtimeRoot, executable) {
  try { return await connectSocket(socketPath); } catch {}
  const managerPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [managerPath, "daemon", socketPath, runtimeRoot, executable], {
    detached: true,
    stdio: "ignore",
    env: daemonEnvironment(runtimeRoot, executable)
  });
  child.unref();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    try { return await connectSocket(socketPath); } catch {}
  }
  throw fault("daemon_unavailable", false);
}

function daemonEnvironment(runtimeRoot, executable) {
  const profile = join(runtimeRoot, "profile");
  const temporary = join(runtimeRoot, "tmp");
  const output = {
    HOME: profile,
    PATH: fixedRuntimePath(),
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    CLAUDE_CONFIG_DIR: profile,
    CLAUDE_CODE_TMPDIR: temporary,
    JOKO_CLAUDE_RUNTIME_ROOT: runtimeRoot,
    JOKO_CLAUDE_EXECUTABLE: executable,
    ...(process.env.JOKO_CLAUDE_LOCATOR_MODE === "device-peer"
      ? { JOKO_CLAUDE_LOCATOR_MODE: "device-peer" }
      : {}),
    ...(process.env.ELECTRON_RUN_AS_NODE === undefined
      ? {}
      : { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE })
  };
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ"]) {
    const item = process.env[name];
    if (typeof item === "string" && Buffer.byteLength(item, "utf8") <= 4096) output[name] = item;
  }
  return output;
}

function fixedRuntimePath() {
  const nodeDirectory = dirname(process.execPath);
  const inherited = typeof process.env.PATH === "string" ? process.env.PATH : "/usr/local/bin:/usr/bin:/bin";
  return `${nodeDirectory}${delimiter}${inherited}`;
}

async function runBridge(socketPath, runtimeRoot, executable) {
  const socket = await ensureDaemon(absolutePath(socketPath), absolutePath(runtimeRoot), absolutePath(executable));
  await Promise.race([
    pipeline(process.stdin, socket),
    pipeline(socket, process.stdout)
  ]).catch(() => undefined);
  socket.destroy();
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--version") {
    process.stdout.write(`${JSON.stringify({
      managerVersion: MANAGER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      managerSha256: MANAGER_SHA256
    })}\n`);
  } else if (command === "daemon" && args.length === 3) {
    await runDaemon(args[0], args[1], args[2]);
  } else if (command === "bridge" && (args.length === 3 || args.length === 2
    && process.env.JOKO_CLAUDE_LOCATOR_MODE === "device-peer"
    && process.env.JOKO_CLAUDE_EXECUTABLE !== undefined)) {
    await runBridge(args[0], args[1], args[2] ?? process.env.JOKO_CLAUDE_EXECUTABLE);
  } else {
    process.exitCode = 64;
  }
}
