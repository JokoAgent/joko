import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableProcessOwner } from "@joko/runtime-governance";
import { describe, expect, it, vi } from "vitest";
import { StdioJsonRpcTransport, type JsonRpcRecordChannelHandlers, type JsonRpcRecordWriteAdmission } from "./transport.js";
import { AppServerHost } from "./host.js";
import { TransportFault } from "./errors.js";

vi.mock(import("node:child_process"), { spy: true });

const fixture = fileURLToPath(new URL("./fixtures/fake-app-server.mjs", import.meta.url));

describe("StdioJsonRpcTransport", () => {
  it("cannot start a local child when closed during process-owner preparation", async () => {
    const rootDirectory = await mkdtemp(join(tmpdir(), "joko-codex-start-close-"));
    const owner = new DurableProcessOwner({ rootDirectory, instanceId: "codex-instance", generation: 1, recoverStale: false,
      supervisor: { capture: async () => undefined, captureSync: () => undefined, terminate: async () => "unconfirmed" } });
    let prepared!: () => void;
    const prepare = vi.spyOn(owner, "prepare").mockImplementation(() => new Promise(resolve => { prepared = resolve; }));
    const claim = vi.spyOn(owner, "claimSync");
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: [fixture], processOwner: owner });
    try {
      const starting = transport.start({ onNotification() {}, onRequest() {}, onExit() {} });
      expect(prepare).toHaveBeenCalledOnce();
      await transport.close();
      prepared();
      await expect(starting).rejects.toMatchObject({ code: "closed" });
      expect(transport.running).toBe(false);
      expect(claim).not.toHaveBeenCalled();
    } finally {
      await transport.forceClose();
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });

  it("observes a closed app-server input stream without an unhandled stream error", async () => {
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: [fixture] });
    const onExit = vi.fn();
    try {
      await transport.start({ onNotification() {}, onRequest() {}, onExit });
      const child = vi.mocked(spawn).mock.results.at(-1)!.value;
      child.stdin.destroy(Object.assign(new Error("Input closed"), { code: "EPIPE" }));
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "process_exited" })));
      expect(transport.running).toBe(false);
    } finally { await transport.forceClose(); }
  });

  it.each(["exact", "other-thread", "wrong-code", "with-data", "other-method", "extra-text"] as const)(
    "retains only the exact archived resume classification and redacts remote error data (%s)", async outcome => {
      let handlers!: JsonRpcRecordChannelHandlers, running = false;
      const message = `session thread-one is archived. Run \`codex unarchive thread-one\` to unarchive it first.`;
      const transport = new StdioJsonRpcTransport({ channelFactory: () => ({
        get running() { return running; },
        async start(value) { handlers = value; running = true; },
        async write(bytes, admission) {
          if (admission?.beforeWrite && !await admission.beforeWrite()) return;
          if (admission?.finalBeforeWrite?.() === false) return;
          const value = JSON.parse(bytes.toString("utf8")) as { id: number };
          handlers.onData(`${JSON.stringify({ id: value.id, error: { code: outcome === "wrong-code" ? -32602 : -32600,
            message: `${message}${outcome === "extra-text" ? " private credential" : ""}`,
            ...(outcome === "with-data" ? { data: "private credential" } : {}) } })}\n`);
        },
        async close() { running = false; }
      }) });
      try {
        await transport.start({ onNotification() {}, onRequest() {}, onExit() {} });
        const error = await transport.request(outcome === "other-method" ? "thread/read" : "thread/resume",
          { threadId: outcome === "other-thread" ? "thread-two" : "thread-one" }).catch((error: unknown) => error);
        expect(error).toMatchObject({ message: "The Codex app-server rejected the request.",
          archivedResumeThreadId: outcome === "exact" ? "thread-one" : undefined });
        expect(JSON.stringify(error)).not.toContain("private credential");
        expect(String(error)).not.toContain("is archived");
      } finally { await transport.close(); }
    }
  );
  it.each(["tamper", "revoke", "cancel", "timeout"] as const)("checks queued asynchronous proof and final synchronous ownership after %s", async boundary => {
    let handlers: JsonRpcRecordChannelHandlers | undefined, running = false;
    let releasePrior!: () => void, releaseProof!: () => void, entered!: () => void;
    const prior = new Promise<void>(resolve => { releasePrior = resolve; }), proof = new Promise<void>(resolve => { releaseProof = resolve; });
    const atProof = new Promise<void>(resolve => { entered = resolve; });
    const records: { readonly method: string; readonly id?: number }[] = [];
    let contentCurrent = true, ownerCurrent = true, proofStarted = false;
    const channel = {
      get running() { return running; },
      async start(next: JsonRpcRecordChannelHandlers) { handlers = next; running = true; },
      async write(record: Buffer, admission?: JsonRpcRecordWriteAdmission) {
        if (admission?.beforeWrite !== undefined && await admission.beforeWrite() === false) return;
        if (admission?.finalBeforeWrite?.() === false) return;
        const envelope = JSON.parse(record.toString("utf8")) as { readonly method: string; readonly id?: number };
        records.push(envelope);
        if (envelope.method === "held-write") await prior;
        if (envelope.id !== undefined) handlers!.onData(`${JSON.stringify({ id: envelope.id, result: {} })}\n`);
      },
      async close() { running = false; }
    };
    const transport = new StdioJsonRpcTransport({ channelFactory: () => channel }), cancellation = new AbortController();
    try {
      await transport.start({ onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined });
      const held = transport.notify("held-write", {});
      const pending = transport.request("turn/start", {}, { mutation: true, signal: cancellation.signal,
        timeoutMs: boundary === "timeout" ? 80 : 2_000,
        beforeDispatchAsync: async () => {
          proofStarted = true; entered(); await proof;
          if (!contentCurrent) throw new Error("Immutable content changed");
        },
        beforeDispatch: () => { if (!ownerCurrent) throw new Error("Original admission retired"); }
      }).catch((error: unknown) => error);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(proofStarted).toBe(false);
      if (boundary === "tamper") contentCurrent = false;
      releasePrior(); await held; await atProof;
      if (boundary === "revoke") ownerCurrent = false;
      if (boundary === "cancel") cancellation.abort();
      if (boundary === "tamper" || boundary === "revoke") releaseProof();
      const failure = await pending;
      if (boundary === "tamper" || boundary === "revoke") expect(failure).toMatchObject({ message: boundary === "tamper" ? "Immutable content changed" : "Original admission retired" });
      else expect(failure).toMatchObject({ code: boundary === "cancel" ? "closed" : "request_timeout", stateMayHaveChanged: false });
      // A cancelled proof that ignores its signal cannot hold subsequent writes.
      await expect(transport.request("read", {})).resolves.toEqual({});
      releaseProof(); await new Promise<void>(resolve => setImmediate(resolve));
      expect(records.map(record => record.method)).toEqual(["held-write", "read"]);
    } finally { releasePrior(); releaseProof(); await transport.close(); }
  });

  it.each(["revoke", "cancel", "timeout"] as const)("carries original admission to the channel's actual queue head after %s", async boundary => {
    let handlers: JsonRpcRecordChannelHandlers | undefined, running = false;
    let entered!: () => void, release!: () => void;
    const atChannel = new Promise<void>(resolve => { entered = resolve; });
    const queued = new Promise<void>(resolve => { release = resolve; });
    const records: string[] = [], proof = vi.fn(async () => undefined);
    let current = true;
    const channel = {
      get running() { return running; },
      async start(next: JsonRpcRecordChannelHandlers) { handlers = next; running = true; },
      async write(record: Buffer, admission?: JsonRpcRecordWriteAdmission) {
        const envelope = JSON.parse(record.toString("utf8")) as { readonly method: string; readonly id: number };
        if (envelope.method === "turn/start") { entered(); await queued; }
        if (admission?.beforeWrite !== undefined && await admission.beforeWrite() === false) return;
        if (admission?.finalBeforeWrite?.() === false) return;
        records.push(envelope.method);
        handlers!.onData(`${JSON.stringify({ id: envelope.id, result: {} })}\n`);
      },
      async close() { running = false; }
    };
    const transport = new StdioJsonRpcTransport({ channelFactory: () => channel }), cancellation = new AbortController();
    try {
      await transport.start({ onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined });
      const pending = transport.request("turn/start", {}, { mutation: true, signal: cancellation.signal,
        timeoutMs: boundary === "timeout" ? 40 : 2_000, beforeDispatchAsync: proof,
        beforeDispatch: () => { if (!current) throw new Error("The original Resource Queue owner retired"); }
      }).catch((error: unknown) => error);
      await atChannel;
      expect(proof).not.toHaveBeenCalled();
      if (boundary === "revoke") current = false;
      if (boundary === "cancel") cancellation.abort();
      if (boundary === "timeout") expect(await pending).toMatchObject({ code: "request_timeout", stateMayHaveChanged: false });
      release();
      expect(await pending).toMatchObject(boundary === "revoke"
        ? { message: "The original Resource Queue owner retired" }
        : { code: boundary === "cancel" ? "closed" : "request_timeout", stateMayHaveChanged: false });
      await expect(transport.request("read", {})).resolves.toEqual({});
      expect(records).toEqual(["read"]);
      expect(proof).not.toHaveBeenCalled();
    } finally { release(); await transport.close(); }
  });

  it("keeps the bounded JSON-RPC engine authoritative over an alternate record channel", async () => {
    let handlers: JsonRpcRecordChannelHandlers | undefined;
    let running = false;
    const writes: string[] = [];
    const channel = {
      get running() { return running; },
      async start(next: JsonRpcRecordChannelHandlers) { handlers = next; running = true; },
      async write(record: Buffer, admission?: JsonRpcRecordWriteAdmission) {
        if (admission?.beforeWrite !== undefined && await admission.beforeWrite() === false) return;
        if (admission?.finalBeforeWrite?.() === false) return;
        writes.push(record.toString("utf8"));
        const request = JSON.parse(record.toString("utf8")) as { readonly id: number; readonly method: string };
        if (request.method === "disconnect") {
          running = false;
          await handlers?.onExit(new TransportFault("process_exited", "fixture channel exited.", { stateMayHaveChanged: true }));
          return;
        }
        handlers?.onData(`${JSON.stringify({ id: request.id, result: { method: request.method } })}\n`);
      },
      async close() { running = false; }
    };
    const transport = new StdioJsonRpcTransport({ channelFactory: () => channel });
    await transport.start({ onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined });
    await expect(transport.request("read", {})).resolves.toEqual({ method: "read" });
    await expect(transport.request("disconnect", {}, { mutation: true })).rejects.toMatchObject({
      code: "process_exited",
      stateMayHaveChanged: true
    });
    expect(writes).toHaveLength(2);
    expect(writes.every((record) => record.endsWith("\n"))).toBe(true);
    await transport.close();
    expect(running).toBe(false);
  });

  it("does not mix an alternate record channel with local process authority", () => {
    expect(() => new StdioJsonRpcTransport({
      channelFactory: () => ({ running: false, start: async () => undefined, write: async () => undefined, close: async () => undefined }),
      command: process.execPath
    })).toThrow(TypeError);
  });

  it.each(["cancel", "timeout", "stale"] as const)("does not write a queued mutation after %s while the prior write is blocked", async (boundary) => {
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: [fixture], requestTimeoutMs: 2_000 });
    const cancellation = new AbortController();
    const dispatch = vi.fn();
    let current = true;
    try {
      await transport.start({ onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined });
      await transport.request("pause-input", {});
      const padding = transport.notify("backpressure-padding", { value: "x".repeat(8 * 1024 * 1024) });
      let paddingWritten = false;
      void padding.then(() => { paddingWritten = true; });
      const pending = transport.request(boundary === "stale" ? "thread/fork" : "turn/steer", {}, {
        mutation: true,
        signal: cancellation.signal,
        timeoutMs: boundary === "timeout" ? 20 : 2_000,
        beforeDispatch: () => {
          if (!current) throw new Error("The captured history changed.");
        },
        onDispatch: dispatch
      }).catch((error: unknown) => error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(paddingWritten).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      if (boundary === "cancel") cancellation.abort();
      if (boundary === "stale") current = false;
      const failure = await pending;
      if (boundary === "stale") expect(failure).toMatchObject({ message: "The captured history changed." });
      else expect(failure).toMatchObject({ code: boundary === "cancel" ? "closed" : "request_timeout", stateMayHaveChanged: false });
      await padding;
      expect(dispatch).not.toHaveBeenCalled();
      const received = await transport.request("received-methods", {}, { onDispatch: dispatch });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(received).toContain("received-methods");
      expect(received).not.toContain("thread/fork");
      expect(received).not.toContain("turn/steer");
    } finally {
      await transport.close();
    }
  });

  it("observes the exact thread history revision before a response while notification delivery is blocked", async () => {
    const host = new AppServerHost({ transport: { command: process.execPath, args: [fixture], requestTimeoutMs: 1_500 } });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const delivered: string[] = [];
    const handlers = {
      onNotification: async (method: string) => {
        if (method === "fixture/held") await held;
        delivered.push(method);
      },
      onRequest: async () => undefined,
      onDisconnect: () => undefined
    };
    try {
      const generation = await host.ensureStarted();
      const subscription = await host.subscribe("history-thread", generation, handlers);
      const initial = host.historyRevision("history-thread", generation);
      expect(initial).toBeTypeOf("bigint");
      expect(host.hasPendingThreadNotifications("history-thread", generation)).toBe(false);
      await host.request("notifications-before-response", { notifications: [
        { method: "fixture/held", params: { threadId: "history-thread" } },
        { method: "thread/tokenUsage/updated", params: { threadId: "history-thread" } },
        { method: "thread/reverted", params: { threadId: "foreign-thread" } }
      ] });
      expect(delivered).toEqual([]);
      expect(host.hasPendingThreadNotifications("history-thread", generation)).toBe(true);
      expect(host.historyRevision("history-thread", generation)).toBe(initial);
      expect(host.historyRevision("foreign-thread", generation)).toBeUndefined();
      expect(host.historyRevision("history-thread", generation + 1)).toBeUndefined();
      for (const method of ["thread/reverted", "turn/completed", "item/agentMessage/delta"]) {
        const before = host.historyRevision("history-thread", generation);
        await host.request("notifications-before-response", { notifications: [{ method, params: { threadId: "history-thread" } }] });
        expect(host.historyRevision("history-thread", generation)).not.toBe(before);
        expect(delivered).toEqual([]);
      }
      const cancellation = new AbortController();
      const cancelledWait = host.waitForThreadNotifications("history-thread", generation, cancellation.signal).catch((error: unknown) => error);
      cancellation.abort();
      expect(await cancelledWait).toMatchObject({ code: "closed" });
      const retiredWait = host.waitForThreadNotifications("history-thread", generation, new AbortController().signal).catch((error: unknown) => error);
      await subscription.release({ unsubscribe: false });
      expect(await retiredWait).toMatchObject({ code: "process_exited" });
      expect(host.historyRevision("history-thread", generation)).toBeUndefined();
      await host.subscribe("history-thread", generation, handlers);
      expect(host.historyRevision("history-thread", generation)).not.toBe(initial);
      release();
    } finally {
      release();
      await host.shutdown();
    }
  });

  it("keeps descendant arrival pending through ownership registration and asynchronous delivery", async () => {
    const host = new AppServerHost({ transport: { command: process.execPath, args: [fixture], requestTimeoutMs: 1_500 } });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      const generation = await host.ensureStarted();
      await host.subscribe("pending-root", generation, {
        onNotification: () => undefined, onRequest: async () => undefined, onDisconnect: () => undefined,
        onDescendantThreadStarted: () => undefined,
        onDescendantNotification: async () => held
      });
      await host.request("notifications-before-response", { notifications: [{ method: "thread/started", params: { thread: { id: "pending-child", parentThreadId: "pending-root" } } }] });
      expect(host.hasPendingThreadNotifications("pending-root", generation)).toBe(true);
      await host.registerDescendantThread("pending-child", "pending-root", generation);
      expect(host.hasPendingThreadNotifications("pending-root", generation)).toBe(false);
      await host.request("notifications-before-response", { notifications: [{ method: "turn/started", params: { threadId: "pending-child", turn: { id: "child-turn" } } }] });
      expect(host.hasPendingThreadNotifications("pending-root", generation)).toBe(true);
      let settled = false;
      const pendingDrain = host.waitForThreadNotifications("pending-root", generation, new AbortController().signal).then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      release();
      await pendingDrain;
      expect(host.hasPendingThreadNotifications("pending-root", generation)).toBe(false);
    } finally {
      release(); await host.shutdown();
    }
  });

  it("settles the undelivered descendant notifications after the first handler rejects", async () => {
    const host = new AppServerHost({ transport: { command: process.execPath, args: [fixture], requestTimeoutMs: 1_500 } });
    const notification = { method: "thread/started", params: { thread: { id: "failed-child", parentThreadId: "original-root" } } };
    const start = vi.fn(() => { throw new Error("Cannot accept the descendant start."); });
    try {
      const generation = await host.ensureStarted();
      await host.subscribe("original-root", generation, {
        onNotification: () => undefined, onRequest: async () => undefined, onDisconnect: () => undefined,
        onDescendantThreadStarted: start
      });
      await host.request("notifications-before-response", { notifications: [notification, notification] });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(host.hasPendingThreadNotifications("original-root", generation)).toBe(true);
      await expect(host.registerDescendantThread("failed-child", "original-root", generation))
        .rejects.toThrow("Cannot accept the descendant start.");
      expect(start).toHaveBeenCalledOnce();
      expect(host.hasPendingThreadNotifications("original-root", generation)).toBe(false);
    } finally { await host.shutdown(); }
  });

  it("limits the default child environment and preserves an explicitly supplied environment", async () => {
    const unrelatedName = "JOKO_CODEX_UNRELATED_TEST_VALUE";
    const originalUnrelated = process.env[unrelatedName];
    const originalApiKey = process.env.OPENAI_API_KEY;
    process.env[unrelatedName] = "ambient-value-must-not-cross";
    process.env.OPENAI_API_KEY = "allowed-api-value";
    const handlers = {
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: () => undefined
    };
    const bounded = new StdioJsonRpcTransport({ command: process.execPath, args: [fixture] });
    const explicit = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      env: { JOKO_EXPLICIT_CHILD_VALUE: "explicit-value" }
    });

    try {
      await bounded.start(handlers);
      await expect(bounded.request("read-environment", {
        names: [unrelatedName, "OPENAI_API_KEY"]
      })).resolves.toEqual({
        [unrelatedName]: null,
        OPENAI_API_KEY: "allowed-api-value"
      });

      await explicit.start(handlers);
      await expect(explicit.request("read-environment", {
        names: [unrelatedName, "OPENAI_API_KEY", "JOKO_EXPLICIT_CHILD_VALUE"]
      })).resolves.toEqual({
        [unrelatedName]: null,
        OPENAI_API_KEY: null,
        JOKO_EXPLICIT_CHILD_VALUE: "explicit-value"
      });
    } finally {
      await bounded.close().catch(() => undefined);
      await explicit.close().catch(() => undefined);
      restoreEnvironment(unrelatedName, originalUnrelated);
      restoreEnvironment("OPENAI_API_KEY", originalApiKey);
    }
  });

  it("uses bounded JSONL and ignores a late response through its timeout tombstone", async () => {
    const exits: string[] = [];
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_000,
      maxLineBytes: 8_192,
      maxBufferedBytes: 16_384
    });
    await transport.start({
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: (fault) => { exits.push(fault.code); }
    });

    await expect(transport.request("echo", { value: 1 })).resolves.toEqual({
      method: "echo",
      params: { value: 1 }
    });
    await expect(transport.request("late", {}, { timeoutMs: 10, mutation: true })).rejects.toMatchObject({
      code: "request_timeout",
      stateMayHaveChanged: true
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(transport.request("after-late", {})).resolves.toMatchObject({ method: "after-late" });
    expect(exits).toEqual([]);
    await transport.close();
  });

  it("fails closed when one JSONL record exceeds the configured line bound", async () => {
    const exits: string[] = [];
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_500,
      maxLineBytes: 1_024,
      maxBufferedBytes: 2_048
    });
    await transport.start({
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: (fault) => { exits.push(fault.code); }
    });
    await expect(transport.request("oversize", {})).rejects.toMatchObject({ code: "buffer_overflow" });
    expect(exits).toEqual(["buffer_overflow"]);
    await transport.close();
  });

  it("settles a complete terminal record received after local process exit before reporting disconnect", async () => {
    const first = `${JSON.stringify({ method: "item/completed", params: { threadId: "thread" } })}\n`;
    const terminal = `${JSON.stringify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } })}\n`;
    const prefix = first + terminal.slice(0, 32);
    const prefixBytes = Buffer.byteLength(prefix);
    const child = `process.stdin.once('data', () => {
      process.stdout.write(${JSON.stringify(terminal.slice(32))}, () => process.exit(7));
    });
    setTimeout(() => process.exit(8), 4_000).unref();
    process.stdout.write(${JSON.stringify(prefix)});`;
    const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    let resolvePrefixRead!: () => void;
    let resolveTerminalRead!: () => void;
    const prefixRead = new Promise<void>((resolve) => { resolvePrefixRead = resolve; });
    const terminalRead = new Promise<void>((resolve) => { resolveTerminalRead = resolve; });
    let childExited = false;
    const spawnSpy = vi.mocked(spawn).mockImplementationOnce((command, args, options) => {
      const childProcess = realSpawn(command, args, options);
      const stdout = childProcess.stdout;
      if (stdout === null) throw new Error("The Codex exit fixture requires a stdout pipe.");
      let received = 0;
      const readPrefix = (chunk: Buffer): void => {
        received += chunk.byteLength;
        if (received < prefixBytes) return;
        stdout.off("data", readPrefix);
        // Read the remaining bytes from the same pipe after the real exit event.
        stdout.pause();
        resolvePrefixRead();
      };
      stdout.on("data", readPrefix);
      childProcess.once("exit", () => {
        childExited = true;
        stdout.resume();
      });
      return childProcess;
    });
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ["-e", child] });
    const delivered: string[] = [];
    let resolveDisconnected!: () => void;
    const disconnected = new Promise<void>((resolve) => { resolveDisconnected = resolve; });
    try {
      await transport.start({
        onNotificationObserved: ({ method }) => {
          if (method !== "turn/completed") return;
          expect(childExited).toBe(true);
          resolveTerminalRead();
        },
        onNotification: async ({ method }) => {
          if (method === "item/completed") await terminalRead;
          delivered.push(method);
          if (method === "turn/completed") expect(() => transport.notify("write-after-exit")).toThrow();
        },
        onRequest: () => undefined,
        onExit: fault => { delivered.push(fault.code); resolveDisconnected(); }
      });
      await Promise.race([prefixRead, disconnected.then(() => {
        throw new Error("The Codex fixture exited before the stdout prefix was read.");
      })]);
      await transport.notify("fixture/finish");
      await disconnected;
      expect(delivered).toEqual(["item/completed", "turn/completed", "process_exited"]);
      expect(transport.running).toBe(false);
    } finally {
      spawnSpy.mockReset();
      resolveTerminalRead();
      await transport.forceClose();
    }
  });

  it("serializes asynchronous notification handlers in wire order", async () => {
    const delivered: number[] = [];
    let release: (() => void) | undefined;
    const complete = new Promise<void>((resolve) => { release = resolve; });
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_500
    });
    await transport.start({
      onNotification: async (notification) => {
        const sequence = (notification.params as { sequence?: number }).sequence;
        if (sequence === 1) await new Promise((resolve) => setTimeout(resolve, 20));
        if (sequence !== undefined) delivered.push(sequence);
        if (delivered.length === 2) release?.();
      },
      onRequest: () => undefined,
      onExit: () => undefined
    });
    await transport.request("ordered-notifications", {});
    await complete;
    expect(delivered).toEqual([1, 2]);
    await transport.close();
  });

  it("fails closed when parsed inbound handler work exceeds its bound", async () => {
    const exits: string[] = [];
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_500,
      maxInboundHandlerEntries: 1
    });
    await transport.start({
      onNotification: async () => new Promise((resolve) => setTimeout(resolve, 50)),
      onRequest: () => undefined,
      onExit: (fault) => { exits.push(fault.code); }
    });
    await expect(transport.request("ordered-notifications", {})).rejects.toMatchObject({ code: "buffer_overflow" });
    expect(exits).toEqual(["buffer_overflow"]);
    await transport.close();
  });

  it("rejects oversized outbound records without losing the buffer taxonomy", async () => {
    const exits: string[] = [];
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_000,
      maxOutboundBytes: 256
    });
    await transport.start({
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: (fault) => { exits.push(fault.code); }
    });
    await expect(transport.request("echo", { value: "x".repeat(1_000) }, { mutation: true }))
      .rejects.toMatchObject({ code: "buffer_overflow", stateMayHaveChanged: false });
    await expect(transport.request("echo", { value: 1 })).resolves.toMatchObject({ method: "echo" });
    expect(exits).toEqual([]);
    await transport.close();
  });

  it("marks a malformed mutation response as an unknown native outcome", async () => {
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_000
    });
    await transport.start({
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: () => undefined
    });
    await expect(transport.request("malformed-response", {}, { mutation: true })).rejects.toMatchObject({
      code: "protocol_violation",
      stateMayHaveChanged: true
    });
    await expect(transport.request("echo", { value: 1 })).resolves.toMatchObject({ method: "echo" });
    await transport.close();
  });

  it.skipIf(process.platform === "win32")("escalates a graceful close to SIGKILL and confirms the child is gone", async () => {
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      requestTimeoutMs: 1_000,
      shutdownTimeoutMs: 20
    });
    let pid: number | undefined;
    try {
      await transport.start({
        onNotification: () => undefined,
        onRequest: () => undefined,
        onExit: () => undefined
      });
      const result = await transport.request("hang-on-close", {}) as { readonly pid: number };
      pid = result.pid;

      await expect(transport.close()).resolves.toBeUndefined();
      expect(processExists(pid)).toBe(false);
    } finally {
      if (pid !== undefined && processExists(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* The fixture already exited. */ }
      }
    }
  });

  it("retires a stale exact process owner before spawning and removes the current owner after exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-codex-owner-"));
    const staleDirectory = join(root, "3");
    const staleOwnerToken = "11111111-1111-4111-8111-111111111111";
    await mkdir(staleDirectory);
    await writeFile(join(staleDirectory, `owner-${staleOwnerToken}.json`), JSON.stringify({
      format: 1,
      instanceId: "codex-instance",
      generation: 3,
      ownerToken: staleOwnerToken,
      pid: 4242,
      processIdentity: "stale-process-identity"
    }));
    const terminate = vi.fn(async () => "terminated" as const);
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      processOwner: {
        rootDirectory: root,
        instanceId: "codex-instance",
        generation: 4,
        recoverStale: true,
        supervisor: {
          capture: async (pid) => `current-${pid}`,
          captureSync: (pid) => `current-${pid}`,
          terminate
        }
      }
    });
    try {
      await transport.start({
        onNotification: () => undefined,
        onRequest: () => undefined,
        onExit: () => undefined
      });
      expect(terminate).toHaveBeenCalledExactlyOnceWith(4242, "stale-process-identity", 2_000);
      expect(await readdir(root)).toEqual(["4"]);
      await transport.close();
      expect(await readdir(root)).toEqual([]);
    } finally {
      await transport.forceClose().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("projects only the exact shared app-server lease through the host", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-codex-inspection-"));
    const inspect = vi.fn(async (roots: readonly { readonly pid: number }[]) => roots.map(({ pid }) => ({
      pid,
      cpuPercent: 6.5,
      memoryKb: 8_192,
      processCount: 2
    })));
    const host = new AppServerHost({
      transport: {
        command: process.execPath,
        args: [fixture],
        processOwner: {
          rootDirectory: root,
          instanceId: "codex-instance",
          generation: 4,
          recoverStale: false,
          supervisor: {
            capture: async (pid) => `current-${pid}`,
            captureSync: (pid) => `current-${pid}`,
            inspect,
            terminate: async (pid) => {
              try { process.kill(pid, "SIGKILL"); } catch { /* The fixture already exited. */ }
              return "terminated";
            }
          }
        }
      }
    });
    try {
      await host.ensureStarted();
      expect(host.processInspectionSupported).toBe(true);
      const usage = await host.inspectProcessUsage();
      expect(usage).toEqual([expect.objectContaining({
        ownerToken: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        pid: expect.any(Number),
        cpuPercent: 6.5,
        memoryKb: 8_192,
        processCount: 2
      })]);
      expect(inspect).toHaveBeenCalledWith([{
        pid: usage[0]!.pid,
        expectedIdentity: `current-${usage[0]!.pid}`
      }]);
    } finally {
      await host.forceShutdown().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps an unconfirmed stale owner fenced and refuses to spawn a second app-server", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-codex-owner-unconfirmed-"));
    const staleDirectory = join(root, "7");
    const staleOwnerToken = "22222222-2222-4222-8222-222222222222";
    await mkdir(staleDirectory);
    await writeFile(join(staleDirectory, `owner-${staleOwnerToken}.json`), JSON.stringify({
      format: 1,
      instanceId: "codex-instance",
      generation: 7,
      ownerToken: staleOwnerToken,
      pid: 4343,
      processIdentity: "unconfirmed-process-identity"
    }));
    const transport = new StdioJsonRpcTransport({
      command: process.execPath,
      args: [fixture],
      shutdownTimeoutMs: 5,
      processOwner: {
        rootDirectory: root,
        instanceId: "codex-instance",
        generation: 8,
        recoverStale: true,
        supervisor: {
          capture: async () => undefined,
          captureSync: () => undefined,
          terminate: async () => "unconfirmed"
        }
      }
    });
    try {
      await expect(transport.start({
        onNotification: () => undefined,
        onRequest: () => undefined,
        onExit: () => undefined
      })).rejects.toThrow("could not be retired");
      expect(await readdir(root)).toEqual(["7"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips non-object JSON lines from app-server stdout without breaking subsequent requests", async () => {
    let handlers!: JsonRpcRecordChannelHandlers, running = false;
    const onNotification = vi.fn(), onRequest = vi.fn(), onExit = vi.fn();
    const transport = new StdioJsonRpcTransport({ channelFactory: () => ({
      get running() { return running; },
      async start(value) { handlers = value; running = true; },
      async write(bytes, admission) {
        if (admission?.beforeWrite && !await admission.beforeWrite()) return;
        if (admission?.finalBeforeWrite?.() === false) return;
        const value = JSON.parse(bytes.toString("utf8")) as { id: number };
        handlers.onData("null\n123\n[]\n\"status\"\n");
        handlers.onData(`${JSON.stringify({ id: value.id, result: { ok: true } })}\n`);
      },
      async close() { running = false; }
    }) });
    try {
      await transport.start({ onNotification, onRequest, onExit });
      await expect(transport.request("echo", {})).resolves.toEqual({ ok: true });
      expect(onNotification).not.toHaveBeenCalled();
      expect(onRequest).not.toHaveBeenCalled();
      expect(onExit).not.toHaveBeenCalled();
    } finally { await transport.close(); }
  });

  it("rejects invalid transport bounds before spawning a process", () => {
    expect(() => new StdioJsonRpcTransport({ tombstoneTtlMs: 0 })).toThrow(TypeError);
    expect(() => new StdioJsonRpcTransport({ shutdownTimeoutMs: Number.NaN })).toThrow(TypeError);
    expect(() => new StdioJsonRpcTransport({ maxInboundHandlerEntries: 1.5 })).toThrow(TypeError);
  });
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
