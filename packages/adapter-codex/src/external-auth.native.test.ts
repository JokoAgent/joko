import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AdapterContext, TargetDescriptor } from "@joko/core";
import type { DurableProcessOwnerOptions } from "@joko/runtime-governance";
import { CodexBackendAdapter } from "./adapter.js";
import { AppServerHost } from "./host.js";
import { useCodexHistoryHome } from "./external-auth.js";
import type { JsonObject } from "./protocol.js";
import { StdioJsonRpcTransport } from "./transport.js";

const binary = process.env["JOKO_CODEX_HOSTED_TEST_BINARY"];
function token(revision = "initial", accountId = "owned-account", email = "owned@example.invalid") {
  return `test.${Buffer.from(JSON.stringify({ sub: "owned-user", email, revision, exp: 4102444800,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "enterprise" } })).toString("base64url")}.not-a-signature`;
}
function environment(home: string) {
  return useCodexHistoryHome({ PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "",
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home }, home);
}

describe.skipIf(!binary)("published native ephemeral account contract", () => {
  it("uses the original local account for summaries and preserves each thread's original compaction protocol across restarts", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-local-summary-")));
    const workspaceRoot = join(root, "project"), home = join(root, "profile");
    const account = "owned-account", credential = token(), routes: { path: string; owner: boolean }[] = [];
    const server = createServer(async (request, response) => {
      request.resume();
      const path = request.url?.split("?")[0] ?? "";
      if (path === "/backend-api/wham/accounts/check" || path === "/backend-api/wham/config/bundle") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(path.endsWith("bundle") ? {} : { accounts: [{ id: account,
          workspace_backend_origin: `https://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`,
          account_routing_override: "NO_CONSTRAINT" }] }));
        return;
      }
      if (path !== "/native/v1/responses" || request.method !== "POST") {
        response.writeHead(path === "/native/v1/responses" ? 426 : 404).end();
        return;
      }
      routes.push({ path, owner: request.headers.authorization === "Bearer " + credential && request.headers["chatgpt-account-id"] === account });
      const id = "turn-" + routes.length;
      const item = { type: "message", id: "answer-" + id, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Summary " + id, annotations: [] }] };
      const events = [
        { type: "response.created", response: { id, status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, status: "completed", output: [item],
          usage: { input_tokens: 80, output_tokens: 3, total_tokens: 83 } } }
      ];
      response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
      response.end(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
    });
    const wire: string[] = [];
    let adapter: CodexBackendAdapter | undefined, serverCompaction = false;
    try {
      await Promise.all([mkdir(home), mkdir(workspaceRoot)]);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
      const auth = JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
        tokens: { id_token: credential, access_token: credential, refresh_token: "private-fixture", account_id: account } });
      await writeFile(join(home, "auth.json"), auth);
      await writeFile(join(home, "config.toml"),
        `model_provider="openai"\nopenai_base_url="${endpoint}/native/v1"\nchatgpt_base_url="${endpoint}/backend-api/"\n`
        + 'cli_auth_credentials_store="file"\n[features]\nplugins=false\nremote_plugin=false\nenable_request_compression=false\napi_key_model_discovery=false\n');
      const create = () => new CodexBackendAdapter({ instanceGeneration: 1, profileDirectory: home, resolveServerCompaction: () => serverCompaction,
        appServer: { transport: { command: binary!, cwd: home, env: environment(home) }, transportFactory: options => {
          const transport = new StdioJsonRpcTransport({ ...options, command: binary!, requestTimeoutMs: 20_000 });
          const dispatch = transport.request.bind(transport);
          transport.request = (method, params, options) => {
            if (method === "thread/start" || method === "thread/resume") wire.push(method + "/" + String((params as JsonObject)["modelProvider"]));
            return dispatch(method, params, options);
          };
          return transport;
        } } });
      const target: TargetDescriptor = { id: "workspace", backendId: "codex", workspaceRoot, displayName: "Project", trusted: true, managed: false };
      const modelSelection = { providerId: "openai", modelId: "gpt-5.5" };
      const context: AdapterContext = { sessionId: "local", generation: 1, backendInstanceGeneration: 1, target, modelSelection,
        signal: new AbortController().signal, emit: async () => {}, requestInteraction: async () => ({ kind: "cancelled" }),
        artifactCapacityBytes: 1024, storeArtifact: async () => { throw new Error("No artifacts"); } };
      const input = { target, ...modelSelection, fastMode: false, permissionMode: "ask" as const };
      adapter = create();
      expect(await adapter.readAccount(false)).toMatchObject({ authMode: "chatgpt" });
      const binding = await adapter.createSession(input, context), active = { ...context, binding };
      expect(await adapter.requiresModelProviderHandoff("openai", active)).toBe(false);
      await adapter.send({ text: "Summarize this fixture.", images: [], files: [], mentions: [], disposition: "prompt" },
        { ...active, operationId: "local-turn" });
      await expect.poll(async () => (await adapter!.inspectSession(binding, active)).streaming, { timeout: 15_000 }).toBe(false);
      await expect(adapter.compact(undefined, active)).resolves.toBe("compacted");
      expect(routes).toEqual(Array(2).fill({ path: "/native/v1/responses", owner: true }));
      await adapter.dispose();
      serverCompaction = true;
      adapter = create();
      await adapter.readAccount(false);
      expect(await adapter.resumeSession(binding, active)).toMatchObject({ binding, providerId: "openai" });
      const serverContext = { ...context, sessionId: "server" };
      const original = await adapter.createSession(input, serverContext);
      expect(wire).toEqual(["thread/start/joko-native-summary", "thread/resume/joko-native-summary", "thread/start/openai"]);
      const serverActive = { ...serverContext, binding: original };
      await adapter.send({ text: "Keep the server protocol.", images: [], files: [], mentions: [], disposition: "prompt" },
        { ...serverActive, operationId: "server-turn" });
      await expect.poll(async () => (await adapter!.inspectSession(original, serverActive)).streaming, { timeout: 15_000 }).toBe(false);
      expect(routes).toHaveLength(3);
      await adapter.closeSession(original, serverActive);
      serverCompaction = false;
      expect(await adapter.resumeSession(original, serverActive)).toMatchObject({ providerId: "openai" });
      expect(wire.at(-1)).toBe("thread/resume/openai");
      await adapter.revokeProviderAuthentication("openai");
      await expect(adapter.compact(undefined, active)).rejects.toThrow();
      expect(routes).toHaveLength(3);
      expect(await readFile(join(home, "auth.json"), "utf8")).toBe(auth);
      expect(original.nativeSessionId).not.toBe(binding.nativeSessionId);
    } finally {
      await adapter?.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 90_000);

  it("pins reset control-plane auth and independent process leases to the current published SDK generation without quota or model requests", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-reset-identity-"))), auth = join(home, "auth.json");
    const first = { id: "first-workspace", email: "first@example.invalid" };
    const selected = { id: "selected-workspace", email: "selected@example.invalid" };
    const accounts = [first, selected];
    const accessToken = (account: typeof first) => token("fixture", account.id, account.email);
    const credentials = (account: typeof first) => JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
      last_refresh: new Date().toISOString(), tokens: {
      id_token: accessToken(account), access_token: accessToken(account), refresh_token: "private-original-refresh", account_id: account.id
    } });
    // Even refreshToken:false loads Enterprise requirements and discovers the
    // workspace. Serve the pinned SDK's two bootstrap reads on loopback.
    const requests: { route: "requirements" | "workspace" | "unexpected"; status: number; account: string | undefined }[] = [];
    const server = createServer((request, response) => {
      request.resume();
      const path = request.method === "GET" ? request.url?.split("?", 1)[0] : undefined;
      const route = path === "/backend-api/wham/config/bundle" ? "requirements"
        : path === "/backend-api/wham/accounts/check" ? "workspace" : "unexpected";
      const account = accounts.find(candidate => request.headers.authorization === `Bearer ${accessToken(candidate)}`)?.id;
      const status = route === "unexpected" ? 404 : 200;
      requests.push({ route, status, account });
      if (route === "unexpected") { response.writeHead(status).end(); return; }
      const body = route === "requirements" ? {} : { accounts: accounts.map(({ id }) => ({ id,
        workspace_backend_origin: `https://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`,
        account_routing_override: "NO_CONSTRAINT"
      })) };
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const processRoot = join(home, "processes"), processOwner: DurableProcessOwnerOptions = {
      rootDirectory: processRoot, instanceId: "native-reset-owner", generation: 1, recoverStale: false,
      supervisor: { capture: async pid => `owned-${pid}`, captureSync: pid => `owned-${pid}`,
        terminate: async (pid, expected) => {
          if (expected !== `owned-${pid}`) return "identity_mismatch";
          try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
          return "terminated";
        } }
    };
    const original = new AppServerHost({ transport: { command: binary!, cwd: home, env: environment(home),
      args: ["app-server", "--listen", "stdio://", "-c", 'cli_auth_credentials_store="file"'], processOwner } });
    const observations: unknown[] = [], transports: StdioJsonRpcTransport[] = [];
    let stage = "original host initialization";
    const request = StdioJsonRpcTransport.prototype.request;
    const observation = vi.spyOn(StdioJsonRpcTransport.prototype, "request").mockImplementation(async function (this: StdioJsonRpcTransport, method, params, options = {}) {
      if (method !== "account/rateLimits/read") return request.call(this, method, params, options);
      // Exercise the Adapter's production launch path and actual SDK auth.
      // Quota stays intercepted before any account HTTP or model request.
      options.beforeDispatch?.(); await options.beforeDispatchAsync?.(options.signal ?? new AbortController().signal); options.beforeDispatch?.();
      transports.push(this); expect(this.processOwner).toBe(original.processOwner);
      expect(await readdir(join(processRoot, "1"))).toHaveLength(2);
      stage = "isolated host account/read";
      observations.push(await request.call(this, "account/read", { refreshToken: false }));
      return { rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_900_000_000 } }, rateLimitResetCredits: { availableCount: 0, credits: [] } };
    });
    const owner = new CodexBackendAdapter({ host: original, profileDirectory: home, instanceGeneration: 1,
      appServer: { transport: { command: binary!, cwd: home, env: environment(home), processOwner } } });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing private account routing listener.");
      await writeFile(join(home, "config.toml"), `chatgpt_base_url = "http://127.0.0.1:${address.port}/backend-api/"\n[features]\nplugins = false\nremote_plugin = false\n`);
      const backendOrigin = `https://127.0.0.1:${address.port}`;
      await writeFile(auth, credentials(first));
      await original.ensureStarted();
      stage = "original host account/read";
      expect((await original.request("account/read", { refreshToken: false })).value).toMatchObject({
        account: { type: "chatgpt", email: first.email }, workspaceRouting: { chatgptAccountId: first.id, backendOrigin }
      });
      const replacement = credentials(selected); await writeFile(auth, replacement);
      stage = "isolated account reset host initialization";
      const facts = await owner.readAccountRateLimitResets({ providerId: "openai", assertCurrent() {} });
      stage = "account reset result and process retirement";
      expect(facts.accountLabel).toBe("…kspace"); expect(facts.credits?.availableCount).toBe(0);
      expect(observations).toEqual([expect.objectContaining({ account: expect.objectContaining({ type: "chatgpt", email: selected.email }),
        workspaceRouting: expect.objectContaining({ chatgptAccountId: selected.id, backendOrigin }) })]);
      expect(await readFile(auth, "utf8")).toBe(replacement);
      expect(original.isActiveGeneration(original.generation)).toBe(true); expect(transports).toHaveLength(1); expect(transports[0]!.running).toBe(false);
      expect(await readdir(join(processRoot, "1"))).toHaveLength(1);
      expect(new Set(requests.filter(request => request.route === "workspace").map(request => request.account))).toEqual(new Set([first.id, selected.id]));
      expect(requests.filter(request => request.route === "unexpected")).toEqual([]);
    } catch (cause) {
      throw new Error(`Native account fixture failed during ${stage}. Loopback receipts: ${JSON.stringify(requests.slice(-12))}`, { cause });
    } finally {
      try { await owner.dispose(); await original.shutdown(); }
      finally {
        observation.mockRestore();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    }
  }, 60_000);

  it("installs a private API key in memory and leaves the native history credential file untouched", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-ephemeral-key-"))), auth = join(home, "auth.json");
    const sentinel = "unrelated private history credential sentinel"; await writeFile(auth, sentinel);
    // Plugin sync starts Git in CODEX_HOME. Its children can outlive the app-server and hold this directory on Windows.
    const host = new AppServerHost({ requireEphemeralAuth: true, apiKeyAuth: async () => "private-fixture-api-key",
      transport: { command: binary!, cwd: tmpdir(), env: environment(home), args: ["app-server", "--listen", "stdio://",
        "--disable", "plugins", "--disable", "remote_plugin", "-c", 'cli_auth_credentials_store="ephemeral"'] } });
    try {
      await host.ensureStarted(); expect(host.initializeResult?.userAgent).toContain("0.177.0");
      expect((await host.request("config/read", { includeLayers: false })).value).toMatchObject({ config: { cli_auth_credentials_store: "ephemeral" } });
      expect((await host.request("account/read", { refreshToken: false })).value).toMatchObject({ account: { type: "apiKey" } });
      expect(await readFile(auth, "utf8")).toBe(sentinel);
    } finally { await host.shutdown(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  }, 30_000);

  it.each([false, true])("keeps owner refresh private after native 401 and an explicit retry (revoked=%s)", async revoked => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-native-account-"))), home = join(root, "private-history"), accountHome = join(root, "account");
    await Promise.all([mkdir(home), mkdir(accountHome)]);
    const ownerAuth = join(accountHome, "auth.json"), historyAuth = join(home, "auth.json"), sentinel = "history credentials never read or replaced";
    await writeFile(historyAuth, sentinel);
    await writeFile(ownerAuth, JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
      tokens: { id_token: token(), access_token: token(), refresh_token: "private-owner-refresh", account_id: "owned-account" } }));
    const wire: { authorization: string | undefined; account: string | string[] | undefined }[] = [], refreshes: unknown[] = [], routes: string[] = [];
    const server = createServer(async (request, response) => {
      routes.push(`${request.method} ${request.url}`);
      if (request.method === "POST" && request.url === "/oauth/token") {
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        refreshes.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(revoked ? 400 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify(revoked ? { error: { code: "refresh_token_invalidated", message: "Fixture credential revoked" } }
          : { id_token: token("refreshed"), access_token: token("refreshed"), refresh_token: "private-owner-refresh-new" })); return;
      }
      if (request.method === "POST" && request.url?.endsWith("/responses")) {
        request.resume(); wire.push({ authorization: request.headers.authorization, account: request.headers["chatgpt-account-id"] });
        if (request.headers.authorization !== `Bearer ${token("refreshed")}`) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "token_expired", message: "Provided authentication token is expired." } })); return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: {
          id: "private-native-response", object: "response", created_at: 1, status: "completed", model: "gpt-6-astra", output: [],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`); return;
      }
      if (request.url?.endsWith("/config/bundle")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ requirements_toml: { enterprise_managed: [{ id: "fixture-network", name: "Fixture network", contents: "[application.network]\nenabled = false\n" }] } })); return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(request.url?.endsWith("/accounts/check") ? { accounts: ["owned-account"].map(id => ({ id,
        workspace_backend_origin: `https://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`, account_routing_override: "NO_CONSTRAINT" })),
        default_account_id: "owned-account" } : { models: [] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing private model listener.");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const argumentsFor = (store: string) => ["app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "remote_plugin", "-c", `cli_auth_credentials_store=${JSON.stringify(store)}`,
      "-c", 'model_provider="probe"', "-c", 'model_providers.probe.name="Probe"', "-c", `model_providers.probe.base_url=${JSON.stringify(baseUrl)}`,
      "-c", 'model_providers.probe.wire_api="responses"', "-c", "model_providers.probe.requires_openai_auth=true",
      "-c", "model_providers.probe.stream_max_retries=0", "-c", "model_providers.probe.request_max_retries=0", "-c", `chatgpt_base_url=${JSON.stringify(baseUrl + "/backend-api/")}`];
    const owner = new CodexBackendAdapter({ instanceGeneration: 1, profileDirectory: accountHome, appServer: { transport: {
      command: binary!, cwd: root, args: argumentsFor("file"), env: { ...environment(accountHome), CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${baseUrl}/oauth/token` } } } });
    let host: AppServerHost | undefined;
    try {
      const authority = await owner.captureHostedAuthentication(); if (authority.kind !== "chatgpt") throw new Error("Missing original OAuth authority.");
      const reads: boolean[] = [];
      host = new AppServerHost({ requireEphemeralAuth: true, externalAuth: { readTokens: async (refresh, stale) => {
        reads.push(refresh); return authority.readTokens(refresh, stale);
      } }, transport: { command: binary!, cwd: root, args: argumentsFor("ephemeral"), env: environment(home), requestTimeoutMs: 20_000 } });
      await host.ensureStarted(); expect(host.initializeResult?.userAgent).toContain("0.177.0");
      expect((await host.request("account/read", { refreshToken: false })).value).toMatchObject({ account: { type: "chatgpt", email: "owned@example.invalid" } });
      const started = (await host.request("thread/start", { model: "gpt-6-astra", cwd: root, approvalPolicy: "never", sandbox: "read-only" })).value as JsonObject;
      const thread = started["thread"] as JsonObject, id = thread["id"] as string;
      let completed!: (value: unknown) => void; let completion = new Promise<unknown>(resolve => { completed = resolve; });
      await host.subscribe(id, host.generation, { onRequest: async () => undefined, onDisconnect: () => undefined,
        onNotification: (method, params) => { if (method === "turn/completed") completed(params); } });
      await host.request("turn/start", { threadId: id, input: [{ type: "text", text: "native authentication fixture" }] });
      let finished = await completion as { turn: { status: string; error?: unknown } };
      if (!revoked && finished.turn.status === "failed") {
        // The pinned SDK's first automatic retry can invalidate its network
        // policy. Preserve that observed failure; this explicit user retry is
        // only a contract check, never a production retry or policy bypass.
        expect(finished.turn.error).toMatchObject({ message: "Fatal error: application network policy is unavailable" });
        await host.request("account/read", { refreshToken: false });
        completion = new Promise<unknown>(resolve => { completed = resolve; });
        await host.request("turn/start", { threadId: id, input: [{ type: "text", text: "explicit retry after native account reload" }] });
        finished = await completion as typeof finished;
      }
      expect(finished.turn.status, JSON.stringify({ error: finished.turn.error, reads, refreshCount: refreshes.length, routes,
        wire: wire.map(value => ({ refreshed: value.authorization === `Bearer ${token("refreshed")}`, account: value.account })) }))
        .toBe(revoked ? "failed" : "completed");
      expect(reads).toEqual([false, true]); expect(refreshes).toHaveLength(1);
      expect(refreshes[0]).toMatchObject({ grant_type: "refresh_token", refresh_token: "private-owner-refresh" });
      expect(wire).toEqual([{ authorization: `Bearer ${token()}`, account: "owned-account" },
        ...(revoked ? [] : [{ authorization: `Bearer ${token("refreshed")}`, account: "owned-account" }])]);
      const credentials = JSON.parse(await readFile(ownerAuth, "utf8"));
      expect(credentials.tokens.refresh_token).toBe(revoked ? "private-owner-refresh" : "private-owner-refresh-new");
      expect(await readFile(historyAuth, "utf8")).toBe(sentinel);
    } finally {
      await host?.shutdown(); await owner.dispose(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 60_000);
});
