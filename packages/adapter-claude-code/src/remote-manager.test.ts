import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ListResourcesRequestSchema, ListRootsRequestSchema, ListRootsResultSchema, ReadResourceRequestSchema, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireManagerLock, createManagerState, ManagerConnection } from "./remote-manager/manager.mjs";
import { deferred } from "./async-input-gate.js";
import * as sessionStoreModule from "./claude-session-store.js";
import * as freshContextModule from "./fresh-context-owner.js";

type ProcRead = (path: string, value: string | Buffer) => string | Buffer;
const procfs = vi.hoisted(() => ({ read: undefined as ProcRead | undefined }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync(...args: Parameters<typeof fs.readFileSync>) {
    const value = fs.readFileSync(...args);
    return procfs.read && typeof args[0] === "string" && /^\/proc\/\d+\/(?:stat|cmdline)$/u.test(args[0])
      ? procfs.read(args[0], value) : value;
  } };
});

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const QUERY_ID = "22222222-2222-4222-8222-222222222222";
const INPUT_ID = "33333333-3333-4333-8333-333333333333";
const FORK_ID = "44444444-4444-4444-8444-444444444444";
const PEER_INPUT_ID = "55555555-5555-4555-8555-555555555555";
const NOTIFICATION_INPUT_ID = "66666666-6666-4666-8666-666666666666";
const CALLBACK_TOKEN = "manager-callback-token";
const STORE_ENTRY_ID = "99999999-9999-4999-8999-999999999999";

interface TestSessionStore {
  append(key: { readonly projectKey: string; readonly sessionId: string }, entries: readonly Record<string, unknown>[]): Promise<void>;
  load(key: { readonly projectKey: string; readonly sessionId: string }): Promise<readonly Record<string, unknown>[] | null>;
  delete(key: { readonly projectKey: string; readonly sessionId: string }): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("remote Claude manager protocol", () => {
  it("publishes one owner when opening a runtime with a stale empty startup record", { timeout: 20_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-manager-lock-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "manager.lock");
    await writeFile(path, "", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);

    const claims = (await Promise.all([acquireManagerLock(path), acquireManagerLock(path)]))
      .filter((release): release is () => Promise<void> => release !== undefined);
    expect(claims).toHaveLength(1);
    expect(await readdir(path)).toEqual([expect.stringMatching(/^owner-[0-9a-f-]+\.json$/u)]);
    expect(await acquireManagerLock(path)).toBeUndefined();
    await claims[0]!();
    expect(await readdir(root)).toEqual([]);
  });

  it("carries bidirectional standard MCP outside a waiting Query control and retires the exact transport", async () => {
    const { connection, sdk, managerState } = await freshManagerFixture();
    const started = await connection.request("query.start", {
      requestId: QUERY_ID, queryId: QUERY_ID, sessionId: SESSION_ID, ownerKey: "a".repeat(64), ownerGeneration: "target:host:ssh:models", afterSeq: 0,
      options: { ...queryOptions(), managedAgentTool: undefined, productMcpModels: [{ serverId: "resources" }] },
    }, QUERY_ID) as { attachmentId: string };
    const source = new Server({ name: "original-resource-server", version: "1" }, { capabilities: { resources: {} }, instructions: "Original instructions" });
    source.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "data://fixture/roots", name: "Roots" }] }));
    source.setRequestHandler(ReadResourceRequestSchema, async request => {
      const roots = await source.request({ method: "roots/list" }, ListRootsResultSchema);
      return { contents: [{ uri: request.params.uri, mimeType: "text/plain", text: roots.roots[0]!.name! }] };
    });
    let owner: { channelId: string; serverId: string; transport: Transport } | undefined;
    connection.modelCallback = async (callback, value) => {
      const serverId = String(value["serverId"]), channelId = String(value["channelId"]);
      expect(serverId).toBe("resources");
      if (callback === "productMcpConnect") {
        const transport: Transport = { start: async () => {}, close: async () => { transport.onclose?.(); },
          send: async message => { await connection.request("query.mcpMessage", { queryId: QUERY_ID, attachmentId: started.attachmentId, serverId, channelId, message }); },
        };
        owner = { serverId, channelId, transport }; await source.connect(transport);
      } else {
        expect(owner?.channelId).toBe(channelId);
        if (callback === "productMcpMessage") owner!.transport.onmessage?.(JSONRPCMessageSchema.parse(value["message"]));
        else await source.close();
      }
      return {};
    };
    const servers = sdk.queries[0]!.options["mcpServers"] as Record<string, { instance: { connect(transport: Transport): Promise<void>; close(): Promise<void> } }>;
    const model = Object.values(servers)[0]!.instance, client = new Client({ name: "remote-native", version: "1" }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: "file:///fixture", name: "Native root" }] }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    cleanups.push(async () => { await Promise.allSettled([client.close(), model.close(), source.close()]); });
    await Promise.all([client.connect(a), model.connect(b)]);
    expect(client.getInstructions()).toBe("Original instructions"); expect(client.getServerCapabilities()).toEqual({ resources: {} });
    expect((await client.listResources()).resources).toHaveLength(1);
    let read = "";
    sdk.queries[0]!.setModel = async () => { const result = await client.readResource({ uri: "data://fixture/roots" }), content = result.contents[0]!; read = "text" in content ? content.text : ""; };
    await connection.request("query.setModel", { queryId: QUERY_ID, attachmentId: started.attachmentId, model: "selected-model" });
    expect(read).toBe("Native root");
    const privateOwner = owner!;
    await expect(connection.request("query.mcpMessage", { queryId: QUERY_ID, attachmentId: randomUUID(), serverId: privateOwner.serverId, channelId: privateOwner.channelId,
      message: { jsonrpc: "2.0", method: "notifications/roots/list_changed" } })).rejects.toHaveProperty("code", "attachment_stale");
    await client.close();
    await expect.poll(() => managerState.queries.get(QUERY_ID)?.mcpModels.size).toBe(0);
    await expect(connection.request("query.mcpMessage", { queryId: QUERY_ID, attachmentId: started.attachmentId, serverId: privateOwner.serverId, channelId: privateOwner.channelId,
      message: { jsonrpc: "2.0", method: "notifications/roots/list_changed" } })).rejects.toHaveProperty("code", "mcp_model_retired");
  });
  it.each(["waiting", "queued"] as const)("persists fresh dispatch before delivering to a %s SDK reader and recovers the same owner", async (timing) => {
    const fixture = await freshManagerFixture();
    const { connection, authority, identity, sdk, managerState } = fixture;
    await expect(connection.request("fresh.hasPendingSource", { authority, input: identity })).resolves.toBe(true);
    await expect(connection.request("fresh.markSourceRetired", { authority, input: identity })).resolves.toEqual({ confirmed: true });
    const claim = await connection.request("fresh.adopt", { authority, identity, proof: { retirementConfirmed: true } });
    await expect(connection.request("fresh.getForOperation", { authority, operationId: identity.operationId })).resolves.toEqual(claim);
    const start = await fixture.start(claim) as { readonly attachmentId: string };
    const nativeQuery = sdk.queries[0]!;
    const read = timing === "waiting" ? nativeQuery.read() : undefined;
    await expect(connection.request("query.input", {
      queryId: QUERY_ID, attachmentId: start.attachmentId, requestId: INPUT_ID, message: userMessage(INPUT_ID, "fresh input")
    })).resolves.toEqual({ accepted: true });
    if (timing === "queued") {
      await expect(connection.request("fresh.getForBinding", { authority, input: identity }))
        .resolves.toMatchObject({ dispatch: "never_dispatched" });
    }
    expect(await (read ?? nativeQuery.read())).toMatchObject({ done: false, value: { uuid: INPUT_ID } });
    await expect(connection.request("fresh.getForBinding", { authority, input: identity })).resolves.toMatchObject({ dispatch: "dispatching" });
    expect(await readdir(fixture.root)).toEqual(["fresh-owner"]);
    await expect(connection.request("query.retire", {
      queryId: QUERY_ID, attachmentId: managerState.queries.get(QUERY_ID)?.attachmentId,
      ownerKey: "a".repeat(64), ownerGeneration: "target:host:ssh:fresh", timeoutMs: 1_000
    })).resolves.toEqual({ retired: true });
    const next = { ...identity, binding: { ...identity.binding, generation: 3 } };
    const recovered = await fixture.restartedRequest("fresh.claim", {
      authority: { ...authority, generation: 2 }, input: next, proof: { retirementConfirmed: true }
    });
    expect(recovered).toMatchObject({ backendGeneration: 2, binding: { generation: 3 }, dispatch: "dispatching" });
    await expect(fixture.restartedRequest("query.start", {
      requestId: randomUUID(), queryId: randomUUID(), sessionId: identity.binding.nativeSessionId,
      ownerKey: "a".repeat(64), ownerGeneration: "target:host:ssh:restarted", afterSeq: 0,
      options: { ...queryOptions(), managedAgentTool: undefined, sessionId: identity.binding.nativeSessionId, freshContextClaim: recovered,
        freshContextAuthority: { ...authority, generation: 2 } }
    })).rejects.toMatchObject({ code: "invalid_store_access" });
    await expect(fixture.restartedRequest("fresh.deleteEmptyBinding", {
      authority: { ...authority, generation: 2 }, input: next, proof: { retirementConfirmed: true }
    })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it.each([
    { timing: "waiting", commitUnknown: false }, { timing: "waiting", commitUnknown: true },
    { timing: "queued", commitUnknown: false }, { timing: "queued", commitUnknown: true }
  ] as const)("blocks SDK delivery after fresh persistence failure ($timing, commit unknown $commitUnknown)", async ({ timing, commitUnknown }) => {
    const module = {
      ...freshContextModule,
      ClaudeFreshContextOwner: class extends freshContextModule.ClaudeFreshContextOwner {
        override markDispatching(claim: freshContextModule.ClaudeFreshContextSnapshot): freshContextModule.ClaudeFreshContextSnapshot {
          if (commitUnknown) super.markDispatching(claim);
          throw new freshContextModule.ClaudeFreshContextOwnerError(commitUnknown ? "COMMIT_UNKNOWN" : "STORAGE_UNAVAILABLE", commitUnknown);
        }
      }
    };
    const fixture = await freshManagerFixture(module);
    const { connection, authority, identity, sdk, managerState } = fixture;
    const claim = await connection.request("fresh.adopt", { authority, identity, proof: { retirementConfirmed: true } });
    const started = await fixture.start(claim) as { readonly attachmentId: string };
    const pending = timing === "waiting" ? sdk.queries[0]!.read().then(
      (value) => ({ value }), (error: unknown) => ({ error })
    ) : undefined;
    const input = connection.request("query.input", {
      queryId: QUERY_ID, attachmentId: started.attachmentId, requestId: INPUT_ID, message: userMessage(INPUT_ID, "never delivered")
    });
    if (timing === "waiting") await expect(input).rejects.toMatchObject({
      code: commitUnknown ? "COMMIT_UNKNOWN" : "STORAGE_UNAVAILABLE", stateMayHaveChanged: commitUnknown
    });
    else await expect(input).resolves.toEqual({ accepted: true });
    const consumed = await (pending ?? sdk.queries[0]!.read().then(
      (value) => ({ value }), (error: unknown) => ({ error })
    ));
    expect(consumed).toHaveProperty("error");
    expect(consumed).not.toHaveProperty("value");
    const failure = await connection.waitForEvent((event) => event["event"] === "fault");
    expect(failure["stateMayHaveChanged"] === true).toBe(commitUnknown || timing === "queued");
    const query = managerState.queries.get(QUERY_ID);
    expect(query?.ended).toBe(true);
    expect(query?.inputs.has(INPUT_ID)).toBe(commitUnknown || timing === "queued");
    expect(query?.events.filter((event: Record<string, unknown>) => event["event"] === "fault")).toHaveLength(1);
    const durable = await fixture.restartedRequest("fresh.getForBinding", { authority, input: identity });
    expect(durable).toMatchObject({ lifecycle: "adopted", dispatch: commitUnknown ? "dispatching" : "never_dispatched" });
  });

  it("rejects a fresh Query claim whose exact owner identity or revision has drifted", async () => {
    const fixture = await freshManagerFixture();
    const { connection, authority, identity } = fixture;
    const adopted = await connection.request("fresh.adopt", { authority, identity, proof: { retirementConfirmed: true } }) as Record<string, unknown>;
    for (const claim of [
      { ...adopted, revision: Number(adopted["revision"]) + 1 },
      { ...adopted, operationId: "other-operation" },
      { ...adopted, sourceSessionId: "session.other" },
      { ...adopted, targetId: "target.other" },
      { ...adopted, workspaceRoot: "/srv/other" },
      { ...adopted, backendGeneration: 2 }
    ]) await expect(fixture.start(claim)).rejects.toHaveProperty("stateMayHaveChanged", false);
    expect(fixture.sdk.queries).toHaveLength(0);
    await expect(connection.request("fresh.markDispatching", { authority, identity })).rejects.toHaveProperty("code", "method_unsupported");
    await expect(connection.request("fresh.cleanup", {
      authority, identity: { ...identity, sourceSessionId: "session.other" }, proof: { retirementConfirmed: true }
    })).rejects.toHaveProperty("code", "INVALID_ACCESS");
  });

  it("exposes only the frozen product catalog and returns structured calls through its exact Query callback", async () => {
    const previousRoot = process.env["JOKO_CLAUDE_RUNTIME_ROOT"];
    const previousExecutable = process.env["JOKO_CLAUDE_EXECUTABLE"];
    process.env["JOKO_CLAUDE_RUNTIME_ROOT"] = "/srv/joko-runtime";
    process.env["JOKO_CLAUDE_EXECUTABLE"] = "/srv/joko-runtime/current/claude";
    cleanups.push(async () => {
      restoreEnvironment("JOKO_CLAUDE_RUNTIME_ROOT", previousRoot);
      restoreEnvironment("JOKO_CLAUDE_EXECUTABLE", previousExecutable);
    });
    const sdk = new FakeSdk();
    const managerState = createManagerState(sdk as never);
    const server = net.createServer((socket) => new ManagerConnection(socket, managerState));
    const socketPath = await listen(server);
    const connection = await FrameClient.connect(socketPath);
    cleanups.push(() => connection.close());
    const productTool = {
      serverId: "approved-tools", name: "echo", description: "Echo approved data",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
      outputSchema: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false }
    };
    const params = {
      requestId: QUERY_ID, queryId: QUERY_ID, sessionId: SESSION_ID,
      ownerKey: "a".repeat(64), ownerGeneration: "target:host:ssh:one", afterSeq: 0,
      options: { ...queryOptions(), managedAgentTool: undefined, productMcpTools: [productTool] }
    };
    await connection.request("query.start", params, QUERY_ID);
    expect(sdk.queries).toHaveLength(1);
    const name = `joko_${createHash("sha256").update(productTool.serverId).digest("hex").slice(0, 24)}`;
    const mcpServers = sdk.queries[0]!.options["mcpServers"] as Record<string, { instance: {
      connect(transport: unknown): Promise<void>; close(): Promise<void>;
    } }>;
    expect(Object.keys(mcpServers)).toEqual([name]);
    expect(sdk.queries[0]!.options["strictMcpConfig"]).toBe(true);
    const client = new Client({ name: "remote-fixture", version: "1.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), mcpServers[name]!.instance.connect(serverTransport)]);
      expect((await client.listTools()).tools).toEqual([expect.objectContaining({
        name: productTool.name, description: productTool.description,
        inputSchema: productTool.inputSchema, outputSchema: productTool.outputSchema
      })]);
      expect(await client.callTool({
        name: "echo", arguments: { value: "hello" }, _meta: { "claudecode/toolUseId": "remote-root-one" }
      })).toMatchObject({
        content: [{ type: "text", text: "approved" }], structuredContent: { echoed: "approved" }, isError: false
      });
      expect(connection.callbackFrames).toEqual([expect.objectContaining({
        callback: "productMcpTool",
        value: { serverId: "approved-tools", name: "echo", arguments: { value: "hello" }, toolUseId: "remote-root-one" }
      })]);
      expect(await client.callTool({
        name: "echo", arguments: { value: "hello", extra: true }, _meta: { "claudecode/toolUseId": "remote-root-two" }
      })).toMatchObject({ isError: true });
      expect(connection.callbackFrames).toHaveLength(1);
    } finally {
      await Promise.allSettled([client.close(), mcpServers[name]!.instance.close()]);
    }
    await expect(connection.request("query.retire", {
      queryId: QUERY_ID, attachmentId: managerState.queries.get(QUERY_ID)?.attachmentId,
      ownerKey: "a".repeat(64), ownerGeneration: "target:host:ssh:one", timeoutMs: 1_000
    })).resolves.toEqual({ retired: true });
    await expect(connection.request("query.start", {
      ...params, requestId: randomUUID(), queryId: randomUUID(),
      options: { ...queryOptions(), mcpServers: { unapproved: { command: "secret" } } }
    })).rejects.toThrow("invalid_request");
  });

  it("owns one daemon generation across attach, replay, callbacks, controls, Session operations, and exact retirement", async () => {
    const previousRoot = process.env["JOKO_CLAUDE_RUNTIME_ROOT"];
    const previousExecutable = process.env["JOKO_CLAUDE_EXECUTABLE"];
    process.env["JOKO_CLAUDE_RUNTIME_ROOT"] = "/srv/joko-runtime";
    process.env["JOKO_CLAUDE_EXECUTABLE"] = "/srv/joko-runtime/current/claude";
    cleanups.push(async () => {
      restoreEnvironment("JOKO_CLAUDE_RUNTIME_ROOT", previousRoot);
      restoreEnvironment("JOKO_CLAUDE_EXECUTABLE", previousExecutable);
    });

    const sdk = new FakeSdk();
    let provideQuery!: () => void;
    let observedStart!: () => void;
    const provisioning = new Promise<void>(resolve => { provideQuery = resolve; });
    const startedQuery = new Promise<void>(resolve => { observedStart = resolve; });
    const managerState = createManagerState(new Proxy(sdk, {
      get(target, key, receiver) {
        if (key !== "query") return Reflect.get(target, key, receiver);
        return async (params: Parameters<FakeSdk["query"]>[0]) => {
          const query = sdk.query(params);
          observedStart();
          await provisioning;
          return query;
        };
      }
    }) as never);
    const server = net.createServer((socket) => new ManagerConnection(socket, managerState));
    const socketPath = await listen(server);

    const first = await FrameClient.connect(socketPath);
    cleanups.push(() => first.close());
    const hello = await first.request("hello", {}) as Record<string, unknown>;
    expect(hello).toMatchObject({
      protocolVersion: 1,
      managerVersion: "0.1.0",
      managerGeneration: managerState.generation
    });

    const startParams = {
      requestId: QUERY_ID,
      queryId: QUERY_ID,
      sessionId: SESSION_ID,
      ownerKey: "a".repeat(64),
      ownerGeneration: "target:host:ssh:one",
      afterSeq: 0,
      options: { ...queryOptions(), env: {
        CLAUDE_CODE_OAUTH_TOKEN: "startup-token",
        SystemRoot: "controller-system-root",
        no_proxy: "localhost"
      } }
    };
    const opening = first.request("query.start", startParams, QUERY_ID);
    await startedQuery;
    const competingRequest = { ...startParams, requestId: randomUUID() };
    const competingClient = await FrameClient.connect(socketPath);
    cleanups.push(() => competingClient.close());
    try { await expect(competingClient.request("query.start", competingRequest)).rejects.toThrow("query_exists"); }
    finally { provideQuery(); }
    const started = await opening as Record<string, unknown>;
    expect(started).toMatchObject({ queryId: QUERY_ID, sessionId: SESSION_ID });
    const firstAttachment = String(started["attachmentId"]);
    await first.waitForEvent((frame) => frame["event"] === "message");

    const replayedStart = await first.request("query.start", startParams, QUERY_ID) as Record<string, unknown>;
    expect(sdk.queryCalls).toBe(1);
    expect(replayedStart["attachmentId"]).not.toBe(firstAttachment);
    const attachment = String(replayedStart["attachmentId"]);
    expect(sdk.managedServerCalls).toHaveLength(1);
    expect(sdk.queries[0]?.options).toMatchObject({
      agent: "general-purpose",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "startup-token" },
      toolAliases: {
        Agent: "mcp__joko_managed_subagent__delegate",
        Task: "mcp__joko_managed_subagent__delegate"
      },
      mcpServers: { joko_managed_subagent: expect.any(Object) }
    });
    expect(sdk.queries[0]?.options["env"]).not.toHaveProperty("SystemRoot");
    expect(sdk.queries[0]?.options["env"]).not.toHaveProperty("no_proxy");

    const message = userMessage(INPUT_ID, "first input");
    await expect(first.request("query.input", {
      queryId: QUERY_ID,
      attachmentId: attachment,
      requestId: INPUT_ID,
      message
    }, INPUT_ID)).resolves.toEqual({ accepted: true });
    await first.waitForEvent((frame) => frame["event"] === "message"
      && (frame["value"] as Record<string, unknown> | undefined)?.["type"] === "assistant");
    await expect(first.request("query.input", {
      queryId: QUERY_ID,
      attachmentId: attachment,
      requestId: INPUT_ID,
      message
    }, INPUT_ID)).resolves.toEqual({ accepted: true });
    await waitUntil(() => sdk.queries[0]?.managedResults.length === 1);
    expect(sdk.queries[0]?.permissionResults).toEqual([{
      behavior: "allow",
      updatedInput: { path: "/srv/project/a.ts" }
    }]);
    expect(sdk.queries[0]?.oauthTokens).toEqual([CALLBACK_TOKEN]);
    expect(sdk.queries[0]?.hookResults).toEqual([{
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "fixture denied"
      }
    }]);
    expect(sdk.queries[0]?.managedResults).toEqual([{
      content: [{ type: "text", text: "delegated from host" }]
    }]);

    await expect(first.request("query.input", {
      queryId: QUERY_ID,
      attachmentId: attachment,
      requestId: PEER_INPUT_ID,
      message: userMessage(PEER_INPUT_ID, "peer input", {
        kind: "peer",
        from: SESSION_ID,
        fromMode: "prompting",
        senderTaskId: "managed-agent-parent",
        body: "peer input"
      })
    }, PEER_INPUT_ID)).resolves.toEqual({ accepted: true });
    await expect(first.request("query.input", {
      queryId: QUERY_ID,
      attachmentId: attachment,
      requestId: NOTIFICATION_INPUT_ID,
      message: userMessage(NOTIFICATION_INPUT_ID, "<task-notification>done</task-notification>", {
        kind: "task-notification"
      })
    }, NOTIFICATION_INPUT_ID)).resolves.toEqual({ accepted: true });
    await waitUntil(() => sdk.queries[0]?.inputs.length === 3);
    expect(sdk.queries[0]?.inputs.map((input) =>
      (input as Record<string, unknown>)["origin"])).toEqual([
      { kind: "human" },
      {
        kind: "peer",
        from: SESSION_ID,
        fromMode: "prompting",
        senderTaskId: "managed-agent-parent",
        body: "peer input"
      },
      { kind: "task-notification" }
    ]);

    await Promise.all([
      first.request("query.setModel", { queryId: QUERY_ID, attachmentId: attachment, model: "claude-fixture" }),
      first.request("query.setPermissionMode", { queryId: QUERY_ID, attachmentId: attachment, mode: "plan" }),
      first.request("query.applyFlagSettings", {
        queryId: QUERY_ID,
        attachmentId: attachment,
        settings: { effortLevel: "high", fastMode: true, autoCompactWindow: 128_000 }
      }),
      first.request("query.interrupt", { queryId: QUERY_ID, attachmentId: attachment })
    ]);
    expect(sdk.queries[0]?.controls).toEqual([
      ["model", "claude-fixture"],
      ["permission", "plan"],
      ["flags", { effortLevel: "high", fastMode: true, autoCompactWindow: 128_000 }],
      ["interrupt"]
    ]);

    const lastSeen = first.lastSequence;
    await first.close();
    sdk.queries[0]?.emit({ type: "assistant", uuid: randomUUID(), detached: true });
    await waitUntil(() => managerState.queries.get(QUERY_ID)?.nextSeq === lastSeen + 2);

    const second = await FrameClient.connect(socketPath);
    cleanups.push(() => second.close());
    const secondHello = await second.request("hello", {}) as Record<string, unknown>;
    expect(secondHello["managerGeneration"]).toBe(hello["managerGeneration"]);
    const attached = await second.request("query.attach", {
      queryId: QUERY_ID,
      ownerKey: "a".repeat(64),
      ownerGeneration: "target:host:ssh:one",
      afterSeq: lastSeen
    }) as Record<string, unknown>;
    expect(attached).toMatchObject({ queryId: QUERY_ID, sessionId: SESSION_ID });
    await expect(second.waitForEvent((frame) =>
      (frame["value"] as Record<string, unknown> | undefined)?.["detached"] === true
    )).resolves.toMatchObject({ seq: lastSeen + 1 });

    await expect(second.request("session.info", { sessionId: SESSION_ID, dir: "/srv/project" }))
      .resolves.toMatchObject({ sessionId: SESSION_ID, cwd: "/srv/project" });
    await expect(second.request("session.list", { dir: "/srv/project", limit: 10, offset: 0 }))
      .resolves.toHaveLength(1);
    await expect(second.request("session.messages", {
      sessionId: SESSION_ID,
      dir: "/srv/project",
      limit: 10,
      offset: 0,
      includeSystemMessages: true
    })).resolves.toEqual([]);
    await expect(second.request("session.fork", {
      sessionId: SESSION_ID,
      dir: "/srv/project"
    })).resolves.toEqual({ sessionId: FORK_ID });
    await expect(second.request("session.delete", { sessionId: FORK_ID, dir: "/srv/project" }))
      .resolves.toBeUndefined();

    await expect(second.request("query.retire", {
      queryId: QUERY_ID,
      attachmentId: attached["attachmentId"],
      ownerKey: "a".repeat(64),
      ownerGeneration: "target:host:ssh:one",
      timeoutMs: 1_000
    })).resolves.toEqual({ retired: true });
    expect(managerState.queries.get(QUERY_ID)?.retired).toBe(true);
  });

  it.skipIf(process.platform !== "darwin")("retires an owned macOS Query group after its leader exits", { timeout: 15_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-query-")));
    const executable = await realpath(process.execPath);
    await mkdir(join(root, "run", "queries"), { recursive: true, mode: 0o700 });
    const previousRoot = process.env["JOKO_CLAUDE_RUNTIME_ROOT"];
    const previousExecutable = process.env["JOKO_CLAUDE_EXECUTABLE"];
    process.env["JOKO_CLAUDE_RUNTIME_ROOT"] = root;
    process.env["JOKO_CLAUDE_EXECUTABLE"] = executable;
    cleanups.push(async () => {
      restoreEnvironment("JOKO_CLAUDE_RUNTIME_ROOT", previousRoot);
      restoreEnvironment("JOKO_CLAUDE_EXECUTABLE", previousExecutable);
      await rm(root, { recursive: true, force: true });
    });
    let leader: ChildProcessWithoutNullStreams | undefined;
    const sdk = new class extends FakeSdk {
      override query(params: Parameters<FakeSdk["query"]>[0]): FakeQuery {
        const spawnQuery = params.options["spawnClaudeCodeProcess"] as (options: {
          command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
        }) => ChildProcessWithoutNullStreams;
        leader = spawnQuery({ command: executable, cwd: root, env: params.options["env"] as NodeJS.ProcessEnv, args: ["-e", `
          const { spawn } = require('node:child_process');
          const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1_000);'],
            { stdio: ['ignore', 'pipe', 'ignore'] });
          child.stdout.once('data', () => process.stdout.write(String(child.pid)));
          process.stdin.resume();
          process.stdin.once('end', () => { child.stdout.destroy(); child.unref(); process.exit(0); });
        `] });
        return super.query(params);
      }
    }();
    const state = createManagerState(sdk as never);
    const server = net.createServer((socket) => new ManagerConnection(socket, state));
    const client = await FrameClient.connect(await listen(server));
    cleanups.push(() => client.close());
    let retired = false;
    const ownerKey = "a".repeat(64);
    const ownerGeneration = "target:host:ssh:original-group";
    try {
      const started = await client.request("query.start", { requestId: QUERY_ID, queryId: QUERY_ID, sessionId: SESSION_ID,
        ownerKey, ownerGeneration, afterSeq: 0, options: queryOptions() }) as Record<string, unknown>;
      expect(leader?.pid).toBeDefined();
      const processHandle = leader!;
      const ready = processHandle.stdout.read() ?? (await once(processHandle.stdout, "data"))[0];
      expect(Number(ready.toString())).toBeGreaterThan(0);
      const exited = once(processHandle, "exit");
      processHandle.stdin.end();
      expect(await exited).toEqual([0, null]);
      expect(() => process.kill(-processHandle.pid!, 0)).not.toThrow();
      await expect(client.request("query.retire", { queryId: QUERY_ID, attachmentId: started["attachmentId"],
        ownerKey, ownerGeneration, timeoutMs: 6_000 })).resolves.toEqual({ retired: true });
      retired = true;
      expect(await readdir(join(root, "run", "queries"))).toEqual([]);
    } finally {
      if (!retired && leader?.pid !== undefined) {
        try { process.kill(-leader.pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  });

  it("bridges the public SDK Store with durable reservation-before-ACK and stored Query resume", async () => {
    const previousRoot = process.env["JOKO_CLAUDE_RUNTIME_ROOT"];
    const previousExecutable = process.env["JOKO_CLAUDE_EXECUTABLE"];
    process.env["JOKO_CLAUDE_RUNTIME_ROOT"] = "/srv/joko-runtime";
    process.env["JOKO_CLAUDE_EXECUTABLE"] = "/srv/joko-runtime/current/claude";
    const storeRoot = await mkdtemp(join(tmpdir(), "joko-remote-manager-store-"));
    cleanups.push(async () => {
      restoreEnvironment("JOKO_CLAUDE_RUNTIME_ROOT", previousRoot);
      restoreEnvironment("JOKO_CLAUDE_EXECUTABLE", previousExecutable);
      await rm(storeRoot, { recursive: true, force: true });
    });
    const sdk = new FakeSdk();
    sdk.importEntryCount = 513;
    const managerState = createManagerState(sdk as never, {
      sessionStoreModule,
      sessionStoreRootDirectory: storeRoot
    });
    const server = net.createServer((socket) => new ManagerConnection(socket, managerState));
    const socketPath = await listen(server);
    const connection = await FrameClient.connect(socketPath);
    cleanups.push(() => connection.close());

    const authority = { schemaVersion: 1, namespace: `backend-${"a".repeat(64)}`, generation: 7 };
    const operationId = "77777777-7777-4777-8777-777777777777";
    const access = await connection.request("store.prepareImport", {
      authority,
      input: {
        operationId,
        sourceWorkspaceAuthority: "workspace-source",
        sourceSessionId: SESSION_ID,
        targetWorkspaceAuthority: "workspace-target"
      }
    }) as Record<string, unknown>;
    await expect(connection.request("store.import", {
      authority, access, sessionId: SESSION_ID, dir: "/srv/project"
    })).resolves.toEqual({ imported: true });
    await expect(connection.request("store.readOperation", { authority, access }))
      .resolves.toMatchObject({ state: "ready", sourceProjectKeyCaptured: true });

    const forked = await connection.request("store.fork", {
      authority, access, sessionId: SESSION_ID, dir: "/srv/project-derived"
    }) as { readonly sessionId: string };
    expect(forked).toEqual({ sessionId: FORK_ID });
    expect(connection.reservationFrames).toEqual([expect.objectContaining({
      callback: "storeChildReserved",
      value: expect.objectContaining({ operationId, sessionId: FORK_ID })
    })]);
    expect(connection.reservationFrames[0]).not.toHaveProperty("queryId");
    expect(sdk.forkAppendResolved).toBe(true);
    const sessionAccess = await connection.request("store.adopt", {
      authority, access, sessionId: FORK_ID
    }) as Record<string, unknown>;
    await expect(connection.request("store.cleanupOperation", {
      authority, access, input: { expectedChildSessionId: FORK_ID }
    })).resolves.toMatchObject({ state: "cleaned", childReservationConfirmed: true });
    await expect(connection.request("store.info", {
      authority, access: sessionAccess, sessionId: FORK_ID, dir: "/srv/project-derived"
    })).resolves.toMatchObject({ sessionId: FORK_ID, cwd: "/srv/project-derived" });
    const copied = await connection.request("store.messages", {
      authority,
      access: sessionAccess,
      sessionId: FORK_ID,
      dir: "/srv/project-derived",
      limit: 10,
      offset: 0,
      includeSystemMessages: true
    }) as Array<Record<string, unknown>>;
    expect(copied).toHaveLength(513);
    expect(copied.at(-1)).toMatchObject({ session_id: FORK_ID, message: { content: "stored source 512" } });

    const storedQueryId = "88888888-8888-4888-8888-888888888888";
    await connection.request("query.start", {
      requestId: storedQueryId,
      queryId: storedQueryId,
      sessionId: FORK_ID,
      ownerKey: "b".repeat(64),
      ownerGeneration: "target:host:ssh:derived",
      afterSeq: 0,
      options: {
        ...queryOptions(),
        cwd: "/srv/project-derived",
        sessionId: undefined,
        resume: FORK_ID,
        sessionStoreAuthority: authority,
        sessionStoreAccess: sessionAccess
      }
    }, storedQueryId);
    expect(sdk.queries.at(-1)?.options).toMatchObject({
      cwd: "/srv/project-derived",
      resume: FORK_ID,
      sessionStore: expect.any(Object)
    });
    const storedQuery = managerState.queries.get(storedQueryId);
    await expect(connection.request("query.retire", {
      queryId: storedQueryId,
      attachmentId: storedQuery?.attachmentId,
      ownerKey: "b".repeat(64),
      ownerGeneration: "target:host:ssh:derived",
      timeoutMs: 1_000
    })).resolves.toEqual({ retired: true });
    await expect(connection.request("store.delete", {
      authority, access: sessionAccess, sessionId: FORK_ID, dir: "/srv/project-derived"
    })).resolves.toBeUndefined();
    await expect(connection.request("store.info", {
      authority, access: sessionAccess, sessionId: FORK_ID, dir: "/srv/project-derived"
    })).resolves.toBeUndefined();
  });

  async function ownedCliFixture() {
    const { root, connection, sdk } = await freshManagerFixture();
    const cwd = await realpath(root), executable = await realpath(process.execPath);
    const previousMode = process.env["JOKO_CLAUDE_LOCATOR_MODE"];
    process.env["JOKO_CLAUDE_LOCATOR_MODE"] = "device-peer";
    process.env["JOKO_CLAUDE_RUNTIME_ROOT"] = cwd;
    process.env["JOKO_CLAUDE_EXECUTABLE"] = executable;
    cleanups.push(async () => restoreEnvironment("JOKO_CLAUDE_LOCATOR_MODE", previousMode));
    const manifests = join(cwd, "run", "queries");
    await mkdir(manifests, { recursive: true, mode: 0o700 });
    const owner = { ownerKey: "a".repeat(64), ownerGeneration: "target:host:stderr" };
    const start = await connection.request("query.start", {
      ...owner, requestId: QUERY_ID, queryId: QUERY_ID, sessionId: SESSION_ID,
      options: { ...queryOptions(), cwd, managedAgentTool: undefined }
    }) as { attachmentId: string };
    const options = sdk.queries[0]!.options;
    const spawnCli = options["spawnClaudeCodeProcess"] as (input: {
      command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
    }) => ChildProcessWithoutNullStreams;
    const launch = (read?: ProcRead) => {
      procfs.read = read;
      try {
        return spawnCli({ command: executable, cwd, env: options["env"] as NodeJS.ProcessEnv, args: ["-e",
          "process.stdin.once('data', () => process.stderr.write(Buffer.alloc(1024 * 1024), () => process.stdout.end('complete')))"
        ] });
      } finally { procfs.read = undefined; }
    };
    const retire = () => connection.request("query.retire", {
      ...owner, queryId: QUERY_ID, attachmentId: start.attachmentId, timeoutMs: 5_000
    });
    return { launch, manifests, owner, retire };
  }

  async function drainOwnedCli(read?: ProcRead) {
    const { launch, manifests, owner, retire } = await ownedCliFixture();
    const child = launch(read);
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
    try {
      if (read) {
        const command = await readFile(`/proc/${child.pid}/cmdline`);
        expect(command.byteLength).toBeGreaterThan(0);
        const manifest = JSON.parse(await readFile(join(manifests, `${QUERY_ID}-${child.pid}.json`), "utf8"));
        expect(manifest).toMatchObject({ ...owner, queryId: QUERY_ID, pid: child.pid, uid: process.getuid!(),
          commandHash: createHash("sha256").update(command).digest("hex") });
      }
      child.stdin.end("start");
      expect(await closed).toEqual([0, null]);
      expect(output).toBe("complete");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await expect(retire()).resolves.toEqual({ retired: true });
    expect(await readdir(manifests)).toEqual([]);
    return child.pid;
  }

  it("drains the owned CLI's stderr before its stdout and exit receipt", { timeout: 45_000 }, async () => {
    await drainOwnedCli();
  });

  it.skipIf(process.platform !== "linux")("waits for the same owned CLI's argv before publishing its manifest", { timeout: 45_000 }, async () => {
    const observed: string[] = [];
    const pid = await drainOwnedCli((path, value) => {
      if (!path.endsWith("/cmdline")) return value;
      observed.push(path);
      return observed.length <= 2 ? Buffer.alloc(0) : value;
    });
    expect(observed.length).toBeGreaterThanOrEqual(3);
    expect(new Set(observed)).toEqual(new Set([`/proc/${pid}/cmdline`]));
  });

  it.skipIf(process.platform !== "linux")("rejects absent argv or changed Linux birth without publishing an owner", async () => {
    const { launch, manifests, retire } = await ownedCliFixture();
    for (const changeBirth of [false, true]) {
      let reads = 0, changed = false;
      const read: ProcRead = (path, value) => {
        if (path.endsWith("/cmdline")) return ++reads === 1 || !changeBirth ? Buffer.alloc(0) : value;
        if (!changeBirth || reads === 0 || typeof value !== "string") return value;
        const start = value.lastIndexOf(")") + 2;
        const fields = value.slice(start).split(" ");
        fields[19] = String(BigInt(fields[19]!) + 1n);
        changed = true;
        return value.slice(0, start) + fields.join(" ");
      };
      // If the manager incorrectly accepts this child, stop it before failing.
      expect(() => launch(read).kill()).toThrow("process_manifest_failed");
      expect(changed).toBe(changeBirth);
      expect(reads).toBeGreaterThan(1);
      expect(reads).toBeLessThanOrEqual(6);
      expect(await readdir(manifests)).toEqual([]);
    }
    await expect(retire()).resolves.toEqual({ retired: true });
  });

  it("coalesces matching starts from two connections while the native Query options are pending", async () => {
    const { connection, sdk, managerState, authority, identity } = await freshManagerFixture();
    await connection.request("fresh.markSourceRetired", { authority, input: identity });
    const claim = await connection.request("fresh.adopt", { authority, identity, proof: { retirementConfirmed: true } });
    const optionsEntered = deferred<void>(), moduleReady = deferred<typeof freshContextModule>();
    Object.defineProperty(managerState, "freshContextModule", { get() {
      optionsEntered.resolve();
      return moduleReady.promise;
    } });
    const first = managerRequestClient(managerState), second = managerRequestClient(managerState);
    const params = {
      requestId: QUERY_ID, queryId: QUERY_ID, sessionId: FORK_ID,
      ownerKey: "a".repeat(64), ownerGeneration: "target:host:retry", afterSeq: 0,
      options: { ...queryOptions(), managedAgentTool: undefined, sessionId: FORK_ID, freshContextClaim: claim, freshContextAuthority: authority }
    };
    await expect(first("query.start", { ...params, afterSeq: -1 })).rejects.toMatchObject({ code: "invalid_request" });
    expect(sdk.queries).toHaveLength(0);
    const opening = first("query.start", params);
    await optionsEntered.promise;
    const starts = Promise.all([opening, second("query.start", params)]);
    expect(sdk.queries).toHaveLength(0);
    moduleReady.resolve(freshContextModule);
    const replies = await starts;
    for (const reply of replies) expect(reply).toMatchObject({ queryId: QUERY_ID, sessionId: FORK_ID });
    expect(sdk.queries).toHaveLength(1);
    expect(managerState.queries.size).toBe(1);
  });
});

class ControlledInputQuery implements AsyncIterable<unknown> {
  readonly #input: AsyncIterator<unknown>;
  readonly #output = new AsyncQueue<unknown>();
  readonly options: Record<string, unknown>;
  constructor(params: { readonly prompt: AsyncIterable<unknown>; readonly options?: Record<string, unknown> }) { this.#input = params.prompt[Symbol.asyncIterator](); this.options = params.options ?? {}; }
  [Symbol.asyncIterator](): AsyncIterator<unknown> { return this.#output; }
  read(): Promise<IteratorResult<unknown>> { return Promise.resolve(this.#input.next()); }
  close(): void { this.#output.close(); }
  async setModel(_model?: string): Promise<void> {}
}

class ControlledInputSdk {
  readonly queries: ControlledInputQuery[] = [];
  query(params: { readonly prompt: AsyncIterable<unknown>; readonly options?: Record<string, unknown> }): ControlledInputQuery {
    const query = new ControlledInputQuery(params);
    this.queries.push(query);
    return query;
  }
}

async function freshManagerFixture(module: typeof freshContextModule = freshContextModule) {
  const previousRoot = process.env["JOKO_CLAUDE_RUNTIME_ROOT"];
  const previousExecutable = process.env["JOKO_CLAUDE_EXECUTABLE"];
  process.env["JOKO_CLAUDE_RUNTIME_ROOT"] = "/srv/joko-runtime";
  process.env["JOKO_CLAUDE_EXECUTABLE"] = "/srv/joko-runtime/current/claude";
  const root = await mkdtemp(join(tmpdir(), "joko-remote-fresh-owner-"));
  cleanups.push(async () => {
    restoreEnvironment("JOKO_CLAUDE_RUNTIME_ROOT", previousRoot);
    restoreEnvironment("JOKO_CLAUDE_EXECUTABLE", previousExecutable);
    await rm(root, { recursive: true, force: true });
  });
  const sdk = new ControlledInputSdk();
  const stateOptions = { freshContextModule: module, freshContextRootDirectory: join(root, "fresh-owner"),
    sessionStoreRootDirectory: join(root, "sdk-store") };
  const managerState = createManagerState(sdk as never, stateOptions);
  const server = net.createServer((socket) => new ManagerConnection(socket, managerState));
  const socketPath = await listen(server);
  cleanups.push(async () => {
    for (const query of sdk.queries) query.close();
  });
  const connection = await FrameClient.connect(socketPath);
  cleanups.push(() => connection.close());
  const authority = { schemaVersion: 1, namespace: `backend-${"a".repeat(64)}`, generation: 1 };
  const identity = {
    operationId: "remote-fresh-start", sourceSessionId: "session.source",
    sourceBinding: { opaqueRef: `claude-code:session:${SESSION_ID}`, nativeSessionId: SESSION_ID, generation: 1 },
    sessionId: "session.child", binding: { opaqueRef: `claude-code:session:${FORK_ID}`, nativeSessionId: FORK_ID, generation: 2 },
    targetId: "target.remote", workspaceAuthority: "workspace.remote", workspaceRoot: "/srv/project"
  };
  await connection.request("fresh.reserve", { authority, identity });
  const restartedState = createManagerState({} as never, { ...stateOptions, freshContextModule });
  return { root, sdk, managerState, connection, authority, identity,
    start: (claim: unknown) => connection.request("query.start", {
      requestId: QUERY_ID, queryId: QUERY_ID, sessionId: FORK_ID,
      ownerKey: "a".repeat(64), ownerGeneration: "target:host:ssh:fresh", afterSeq: 0,
      options: { ...queryOptions(), managedAgentTool: undefined, sessionId: FORK_ID,
        freshContextClaim: claim, freshContextAuthority: authority }
    }),
    restartedRequest: managerRequestClient(restartedState)
  };
}

function managerRequestClient(state: ReturnType<typeof createManagerState>) {
  const frames = new Map<string, Record<string, unknown>>();
  const socket = { on: () => socket, once: () => socket, destroy: () => undefined,
    write: (bytes: Buffer, done: () => void) => {
      const frame = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
      if (frame["kind"] === "response") frames.set(String(frame["id"]), frame);
      done();
      return true;
    } };
  const client = new ManagerConnection(socket, state);
  return async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const id = randomUUID();
    await client.handle({ v: 1, kind: "request", id, method, params });
    const frame = frames.get(id)!;
    frames.delete(id);
    if (frame["ok"] !== true) throw Object.assign(new Error("Manager request failed."), frame["error"]);
    return frame["value"];
  };
}

class FakeSdk {
  queryCalls = 0;
  importEntryCount = 1;
  forkAppendResolved = false;
  readonly queries: FakeQuery[] = [];
  readonly managedServerCalls: Array<Record<string, unknown>> = [];
  readonly sessions = new Map<string, { sessionId: string; cwd: string }>([
    [SESSION_ID, { sessionId: SESSION_ID, cwd: "/srv/project" }]
  ]);

  query(params: { readonly prompt: AsyncIterable<unknown>; readonly options: Record<string, unknown> }): FakeQuery {
    this.queryCalls += 1;
    const query = new FakeQuery(params);
    this.queries.push(query);
    return query;
  }

  createSdkMcpServer(options: Record<string, unknown>): Record<string, unknown> {
    this.managedServerCalls.push(options);
    return { type: "sdk", name: options["name"], options };
  }

  async getSessionInfo(sessionId: string, options: { readonly dir: string; readonly sessionStore?: TestSessionStore }) {
    if (options.sessionStore !== undefined) {
      const entries = await options.sessionStore.load({ projectKey: "remote-target-project", sessionId });
      if (entries === null) return undefined;
    }
    const session = this.sessions.get(sessionId);
    return session === undefined ? undefined : {
      ...session,
      summary: "Remote fixture",
      lastModified: 1,
      cwd: options.dir
    };
  }

  async getSessionMessages(sessionId?: string, options?: { readonly sessionStore?: TestSessionStore }) {
    if (sessionId !== undefined && options?.sessionStore !== undefined) {
      return await options.sessionStore.load({ projectKey: "remote-target-project", sessionId }) ?? [];
    }
    return [];
  }

  async listSessions(options: { readonly dir: string }) {
    return [...this.sessions.values()].map((session) => ({
      ...session,
      summary: "Remote fixture",
      lastModified: 1,
      cwd: options.dir
    }));
  }

  async deleteSession(sessionId: string, options?: { readonly sessionStore?: TestSessionStore }) {
    if (options?.sessionStore !== undefined) {
      await options.sessionStore.delete({ projectKey: "remote-target-project", sessionId });
    }
    this.sessions.delete(sessionId);
  }

  async importSessionToStore(sessionId: string, store: TestSessionStore) {
    const key = { projectKey: "remote-source-project", sessionId };
    const entries = Array.from({ length: this.importEntryCount }, (_, index) => ({
      type: "user",
      uuid: index === 0 ? STORE_ENTRY_ID : randomUUID(),
      session_id: sessionId,
      message: { role: "user", content: this.importEntryCount === 1 ? "stored source" : `stored source ${index}` }
    }));
    for (let offset = 0; offset < entries.length; offset += 500) await store.append(key, entries.slice(offset, offset + 500));
  }

  async forkSession(sessionId = SESSION_ID, options?: { readonly dir?: string; readonly sessionStore?: TestSessionStore }) {
    if (options?.sessionStore !== undefined) {
      const entries = await options.sessionStore.load({ projectKey: "remote-target-project", sessionId });
      if (entries === null) throw new Error("Stored source is unavailable.");
      await options.sessionStore.append({ projectKey: "remote-target-project", sessionId: FORK_ID }, entries.map((entry) => ({
        ...entry,
        uuid: randomUUID(),
        session_id: FORK_ID
      })));
      this.forkAppendResolved = true;
    }
    this.sessions.set(FORK_ID, { sessionId: FORK_ID, cwd: options?.dir ?? "/srv/project" });
    return { sessionId: FORK_ID };
  }
}

class FakeQuery implements AsyncIterable<unknown> {
  readonly inputs: unknown[] = [];
  readonly permissionResults: unknown[] = [];
  readonly oauthTokens: unknown[] = [];
  readonly hookResults: unknown[] = [];
  readonly managedResults: unknown[] = [];
  readonly controls: unknown[][] = [];
  readonly #output = new AsyncQueue<unknown>();
  readonly #params: { readonly prompt: AsyncIterable<unknown>; readonly options: Record<string, unknown> };

  constructor(params: { readonly prompt: AsyncIterable<unknown>; readonly options: Record<string, unknown> }) {
    this.#params = params;
    this.emit({ type: "system", subtype: "init", session_id: SESSION_ID, cwd: "/srv/project" });
    void this.#consume();
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> { return this.#output; }

  get options(): Record<string, unknown> { return this.#params.options; }

  emit(value: unknown): void { this.#output.push(value); }

  async #consume(): Promise<void> {
    for await (const input of this.#params.prompt) {
      this.inputs.push(input);
      const canUseTool = this.#params.options["canUseTool"] as (
        tool: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>
      ) => Promise<unknown>;
      this.permissionResults.push(await canUseTool("Read", { path: "/srv/project/a.ts" }, {
        toolUseID: "tool-one",
        requestId: "permission-one",
        signal: new AbortController().signal
      }));
      const getOAuthToken = this.#params.options["getOAuthToken"] as (
        options: { readonly signal: AbortSignal; onDecline(): void }
      ) => Promise<unknown>;
      this.oauthTokens.push(await getOAuthToken({
        signal: new AbortController().signal,
        onDecline: () => undefined
      }));
      const hooks = this.#params.options["hooks"] as Record<string, Array<{
        hooks: Array<(input: Record<string, unknown>, toolUseId: string, options: { signal: AbortSignal }) => Promise<unknown>>;
      }>>;
      this.hookResults.push(await hooks["PreToolUse"]![0]!.hooks[0]!({
        hook_event_name: "PreToolUse",
        session_id: SESSION_ID,
        transcript_path: "/srv/private/transcript.jsonl",
        cwd: "/srv/project",
        tool_name: "Agent",
        tool_input: { model: "child-model" },
        tool_use_id: "agent-one"
      }, "agent-one", { signal: new AbortController().signal }));
      if (this.managedResults.length === 0) {
        const mcpServers = this.#params.options["mcpServers"] as Record<string, {
          readonly options: {
            readonly tools: Array<{
              readonly handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
            }>;
          };
        }>;
        const managedTool = mcpServers["joko_managed_subagent"]?.options.tools[0];
        if (managedTool === undefined) throw new Error("Managed Agent server was not installed.");
        this.managedResults.push(await managedTool.handler({
          description: "Remote inspector",
          prompt: "Inspect the remote Target.",
          subagent_type: "general-purpose",
          model: "claude-child"
        }, {
          _meta: { "claudecode/toolUseId": "agent-two" },
          signal: new AbortController().signal
        }));
      }
      this.emit({ type: "assistant", uuid: randomUUID() });
    }
    this.#output.close();
  }

  async interrupt() { this.controls.push(["interrupt"]); return { still_queued: [] }; }
  async stopTask(taskId: string) { this.controls.push(["stopTask", taskId]); }
  async setPermissionMode(mode: string) { this.controls.push(["permission", mode]); }
  async setModel(model?: string) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    this.controls.push(["model", model]);
  }
  async applyFlagSettings(settings: unknown) { this.controls.push(["flags", settings]); }
  async initializationResult() { return { models: [], account: {} }; }
  async supportedModels() { return []; }
  async accountInfo() { return {}; }
  close(): void { this.#output.close(); }
}

class AsyncQueue<T> implements AsyncIterableIterator<T> {
  readonly #values: T[] = [];
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;

  [Symbol.asyncIterator](): AsyncIterableIterator<T> { return this; }

  next(): Promise<IteratorResult<T>> {
    const value = this.#values.shift();
    if (value !== undefined) return Promise.resolve({ value, done: false });
    if (this.#closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  push(value: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#values.push(value);
    else waiter({ value, done: false });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }
}

class FrameClient {
  modelCallback?: (callback: string, value: Record<string, unknown>) => Promise<unknown>;
  readonly callbackFrames: Array<Record<string, unknown>> = [];
  readonly reservationFrames: Array<Record<string, unknown>> = [];
  readonly #socket: net.Socket;
  readonly #pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>();
  readonly #events: Array<Record<string, unknown>> = [];
  readonly #eventWaiters: Array<{
    readonly predicate: (frame: Record<string, unknown>) => boolean;
    readonly resolve: (frame: Record<string, unknown>) => void;
    readonly reject: (error: unknown) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }> = [];
  #buffer = "";
  #closed = false;
  lastSequence = 0;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#accept(chunk));
    socket.once("error", (error) => this.#fail(error));
    socket.once("close", () => this.#fail(new Error("Manager test connection closed.")));
  }

  static async connect(path: string): Promise<FrameClient> {
    const socket = net.createConnection(path);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return new FrameClient(socket);
  }

  request(method: string, params: Record<string, unknown>, id = randomUUID()): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Manager test client is closed."));
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.write(`${JSON.stringify({ v: 1, kind: "request", id, method, params })}\n`);
    });
  }

  waitForEvent(predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const existing = this.#events.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.#eventWaiters.indexOf(waiter);
          if (index >= 0) this.#eventWaiters.splice(index, 1);
          reject(new Error("Timed out waiting for a manager event."));
        }, 2_000)
      };
      this.#eventWaiters.push(waiter);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await new Promise<void>((resolve) => {
      this.#socket.once("close", resolve);
      this.#socket.end();
    });
  }

  #accept(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) return;
      const raw = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      const frame = JSON.parse(raw) as Record<string, unknown>;
      if (frame["kind"] === "response") {
        const id = String(frame["id"]);
        const pending = this.#pending.get(id);
        if (pending === undefined) continue;
        this.#pending.delete(id);
        if (frame["ok"] === true) pending.resolve(frame["value"]);
        else pending.reject(Object.assign(new Error(String((frame["error"] as Record<string, unknown>)?.["code"])), frame["error"]));
      } else if (frame["kind"] === "event") {
        this.lastSequence = Math.max(this.lastSequence, Number(frame["seq"]));
        this.#events.push(frame);
        for (const waiter of [...this.#eventWaiters]) {
          if (!waiter.predicate(frame)) continue;
          this.#eventWaiters.splice(this.#eventWaiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
        }
      } else if (frame["kind"] === "callback") {
        if (this.modelCallback && ["productMcpConnect", "productMcpMessage", "productMcpClose"].includes(String(frame["callback"]))) {
          void this.modelCallback(String(frame["callback"]), frame["value"] as Record<string, unknown>).then(
            value => this.#socket.write(`${JSON.stringify({ v: 1, kind: "callback_result", callbackId: frame["callbackId"], ok: true, value })}\n`),
            () => this.#socket.write(`${JSON.stringify({ v: 1, kind: "callback_result", callbackId: frame["callbackId"], ok: false })}\n`),
          );
          continue;
        }
        if (frame["callback"] === "productMcpTool") this.callbackFrames.push(frame);
        if (frame["callback"] === "storeChildReserved") this.reservationFrames.push(frame);
        const value = frame["callback"] === "canUseTool"
          ? { behavior: "allow", updatedInput: { path: "/srv/project/a.ts" } }
          : frame["callback"] === "hook"
            ? {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: "fixture denied"
                }
              }
            : frame["callback"] === "managedAgentTool"
              ? { text: "delegated from host" }
              : frame["callback"] === "productMcpTool"
                ? { content: [{ type: "text", text: "approved" }], structuredContent: { echoed: "approved" }, isError: false }
              : frame["callback"] === "storeChildReserved"
                ? { accepted: true }
                : { value: CALLBACK_TOKEN, declined: false };
        this.#socket.write(`${JSON.stringify({
          v: 1,
          kind: "callback_result",
          callbackId: frame["callbackId"],
          ok: true,
          value
        })}\n`);
      }
    }
  }

  #fail(error: unknown): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const waiter of this.#eventWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

function queryOptions(): Record<string, unknown> {
  return {
    additionalDirectories: [],
    allowDangerouslySkipPermissions: true,
    agent: "general-purpose",
    cwd: "/srv/project",
    env: { CLAUDE_CODE_OAUTH_TOKEN: "startup-token" },
    extraArgs: { "replay-user-messages": null },
    getOAuthToken: true,
    hooks: { PreToolUse: [{ matcher: "Agent", hookCount: 1 }] },
    managedAgentTool: true,
    includePartialMessages: true,
    mcpServers: {},
    model: "claude-fixture",
    permissionMode: "bypassPermissions",
    persistSession: true,
    sessionId: SESSION_ID,
    settingSources: [],
    skills: [],
    strictMcpConfig: true,
    systemPrompt: { type: "preset", preset: "claude_code" },
    tools: { type: "preset", preset: "claude_code" }
  };
}

function userMessage(
  uuid: string,
  content: string,
  origin: Readonly<Record<string, unknown>> = { kind: "human" }
): Record<string, unknown> {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    origin,
    uuid
  };
}

async function listen(server: net.Server): Promise<string> {
  let directory: string | undefined;
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  };
  try {
    let path: string;
    if (process.platform === "win32") {
      path = `\\\\.\\pipe\\joko-remote-claude-${process.pid}-${randomUUID()}`;
    } else {
      // Darwin permits at most 103 pathname bytes. Its canonical temporary
      // directory is already long, so randomize a private directory, not a leaf.
      directory = await mkdtemp(join(tmpdir(), "jcm-"));
      await chmod(directory, 0o700);
      path = join(await realpath(directory), "s");
      if (Buffer.byteLength(path) > 103) throw new Error("The private manager socket pathname exceeds the Unix bound.");
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    // The server must actually close before its own private directory is removed.
    cleanups.push(close);
    return path;
  } catch (error) {
    await close();
    throw error;
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for manager state.");
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
