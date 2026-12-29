import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import ts from "typescript";

import {
  DEFAULT_MANAGED_BASH_TIMEOUT_SECONDS,
  MANAGED_BRIDGE_SOURCE,
  MAXIMUM_MANAGED_BASH_TIMEOUT_SECONDS,
  MAXIMUM_MANAGED_MCP_BRIDGE_RESPONSE_BYTES,
  normalizeManagedBashTimeout
} from "./bridge.js";
import { DEFAULT_PI_JSONL_RECORD_BYTES } from "./jsonl.js";
import { fitPiToolRequest } from "./tool-request-window.js";
import { createPiShellPolicy, MANAGED_SHELL_POLICY_RUNTIME_SOURCE } from "./managed-shell-policy.js";
import {
  MAXIMUM_PI_RUNTIME_TOOL_CATALOG_BYTES,
  PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES
} from "./runtime-tool-catalog.js";

describe("managed Pi bridge boundaries", () => {
  it("adds only newly granted Pi tools without reactivating a user's other choices", () => {
    const start = MANAGED_BRIDGE_SOURCE.indexOf("if (!snapshotNames.size && !hostedExecutor && mcp && readControl().runtimePolicy");
    const end = MANAGED_BRIDGE_SOURCE.indexOf('if (hostedExecutor?.trust === "guest")', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2023 }
    }).outputText;
    const run = new Function("snapshotNames", "hostedExecutor", "mcp", "readControl", "pi", output);
    const updates: string[][] = [];
    let active = ["read", "selected"];
    const pi = { getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; updates.push(names); } };
    const mcp = { tools: [{ serverId: "old", name: "same" }, { serverId: "new", name: "same", activateOnGrant: true }] };
    const standard = () => ({ runtimePolicy: "standard" });
    run(new Set(["read"]), undefined, mcp, standard, pi);
    run(new Set(), { trust: "owner" }, mcp, standard, pi);
    run(new Set(), undefined, mcp, () => ({ runtimePolicy: "review_read_only" }), pi);
    run(new Set(), undefined, undefined, standard, pi);
    expect(updates).toEqual([]);
    run(new Set(), undefined, mcp, standard, pi);
    run(new Set(), undefined, mcp, standard, pi);
    expect(updates).toEqual([["read", "selected", "mcp__new__same"]]);
  });

  it("only cancels an automatic length retry that would summarize the sole user message", () => {
    const start = MANAGED_BRIDGE_SOURCE.indexOf("let compactionParent");
    const end = MANAGED_BRIDGE_SOURCE.indexOf('pi.on("session_compact_failed"', start);
    expect(start).toBeGreaterThan(0);
    const js = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2023 }
    }).outputText;
    let before!: (event: object, ctx: object) => unknown;
    new Function("pi", js)({ on(name: string, handler: typeof before) {
      expect(name).toBe("session_before_compact");
      before = handler;
    } });
    const context = { mode: "rpc", sessionManager: { getLeafId: () => "original" } };
    const prompt = { role: "user" };
    const partial = { type: "message", message: { role: "assistant", stopReason: "length" } };
    const branchEntries = [{ type: "message", message: { role: "system" } }, { type: "message", message: prompt },
      partial, { type: "context_edit", replacement: null }];
    const preparation = { messagesToSummarize: [], turnPrefixMessages: [prompt] };
    const request = { branchEntries, preparation, reason: "overflow", willRetry: true };
    expect(before(request, context)).toEqual({ cancel: true });
    for (const change of [{ reason: "manual" }, { reason: "threshold" }, { willRetry: false },
      { branchEntries: [branchEntries[1], { type: "message", message: { role: "assistant", stopReason: "error" } }] },
      { branchEntries: [partial, ...branchEntries] },
      { preparation: { ...preparation, messagesToSummarize: [prompt, partial.message] } },
      { preparation: { ...preparation, turnPrefixMessages: [prompt, partial.message] } },
      { preparation: { ...preparation, previousSummary: "Earlier work" } }]) {
      expect(before({ ...request, ...change }, context)).toBeUndefined();
    }
    expect(before(request, { mode: "interactive" })).toBeUndefined();
  });

  it("blocks shell desktop input in the serialized bridge before reading the Full Access policy", async () => {
    const fragment = (start: string, end: string) => {
      const i = MANAGED_BRIDGE_SOURCE.indexOf(start), j = MANAGED_BRIDGE_SOURCE.indexOf(end, i);
      expect(i).toBeGreaterThan(0);
      expect(j).toBeGreaterThan(i);
      return MANAGED_BRIDGE_SOURCE.slice(i, j);
    };
    const source = fragment("const __name =", "type ApprovedRoot") + fragment("function freezeToolInput", "type ToolRisk")
      + fragment('pi.on("tool_call"', 'pi.on("before_agent_start"');
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    let check!: (event: { toolName: string; input: { command: string } }) => Promise<unknown>;
    let reads = 0;
    new Function("exports", "pi", "readControl", "snapshotNames", code)({}, {
      on(_name: string, fn: typeof check) { check = fn; }
    }, () => { reads++; return { permissionMode: "bypassPermissions", runtimePolicy: "review_read_only" }; },
    new Set(["bash", "read"]));
    for (const toolName of ["bash", "powershell"]) {
      await expect(check({ toolName, input: { command: "xdotool click 1" } })).resolves.toMatchObject({
        block: true, reason: expect.stringContaining("SHELL_DESKTOP_INPUT_NOT_ALLOWED")
      });
    }
    expect(reads).toBe(0);
    await expect(check({ toolName: "bash", input: { command: "rg SendKeys src" } })).resolves.toBeUndefined();
    await expect(check({ toolName: "read", input: { command: "xdotool click 1" } })).resolves.toBeUndefined();
    expect(reads).toBe(2);
  });

  it("only lets the model load one active workbench schema without calling a tool or adding an inactive name", async () => {
    const start = MANAGED_BRIDGE_SOURCE.lastIndexOf("if (mcp) {", MANAGED_BRIDGE_SOURCE.indexOf("const catalog = new Set<string>()"));
    const end = MANAGED_BRIDGE_SOURCE.indexOf("let compactionParent", start);
    expect(start).toBeGreaterThan(0);
    const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText;
    type Loader = {
      name: string;
      execute(id: string, args: { name: string }): Promise<unknown>;
      prepareLoadout(loadout: { declared: { name: string }[] }): {
        descriptions: { joko_load_tool: string }; hiddenDeclarations: string[];
      };
    };
    const active = ["joko_load_tool", "schedule_list", "schedule_update", "mcp__mail__read"];
    let loader!: Loader;
    let ended!: (event: { willRetry: boolean }) => void;
    const pi = {
      registerTool(tool: Loader) { if (tool.name === "joko_load_tool") loader = tool; },
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => expect(names).toEqual(active),
      on(_name: string, handler: typeof ended) { ended = handler; }
    };
    const tools = ["schedule_list", "schedule_update", "schedule_delete"].map(name => ({
      serverId: "joko-scheduler", name, runtimeName: name
    }));
    new Function("pi", "mcp", "Type", output)(pi, { tools: [...tools, { serverId: "mail", name: "read" }] },
      { Object, String });
    const loadout = () => loader.prepareLoadout({ declared: active.map(name => ({ name })) });
    expect(loadout().descriptions.joko_load_tool).not.toContain("schedule_delete");
    expect(loadout().hiddenDeclarations).toEqual(["schedule_list", "schedule_update"]);
    for (const name of ["schedule_delete", "mcp__mail__read", "joko_load_tool"]) {
      await expect(loader.execute("attempt", { name })).rejects.toThrow("unavailable");
    }
    await loader.execute("first", { name: "schedule_list" });
    expect(loadout().hiddenDeclarations).toEqual(["schedule_update"]);
    await loader.execute("second", { name: "schedule_update" });
    ended({ willRetry: true });
    expect(loadout().hiddenDeclarations).toEqual(["schedule_list"]);
    ended({ willRetry: false });
    expect(loadout().hiddenDeclarations).toEqual(["schedule_list", "schedule_update"]);
    const routines = "mcp__joko_partner_routines__routine_save";
    const message = "mcp__joko_partners__send_private_message";
    active.push(routines, message);
    new Function("pi", "mcp", "Type", output)(pi, { tools: [
      { serverId: "joko_partner_routines", name: "routine_save" },
      { serverId: "joko_partners", name: "send_private_message" }
    ] }, { Object, String });
    expect(loadout().hiddenDeclarations).toEqual([routines]);
    expect(loadout().descriptions.joko_load_tool).toContain(routines);
    await loader.execute("partner", { name: routines });
    expect(loadout().hiddenDeclarations).toEqual([]);
    await expect(loader.execute("partner", { name: message })).rejects.toThrow("unavailable");
  });

  it("keeps the newest schema complete before trimming it alongside older tool results", () => {
    const schema = JSON.stringify({ ok: true, data: { tool: { name: "pin_sessions", description: "detail ".repeat(600),
      inputSchema: { required: ["session_ids"] } } } });
    const history = { messages: [
      { role: "user", content: "Inspect this schema" },
      { role: "tool", tool_call_id: "old", content: "previous ".repeat(900) },
      { role: "assistant", tool_calls: [{ id: "new", function: { name: "describe" } }] },
      { role: "tool", tool_call_id: "new", content: schema }
    ] };
    expect(fitPiToolRequest(history, 2048)).toMatchObject({ messages: [
      history.messages[0], { content: expect.stringContaining("Tool output shortened") }, history.messages[2], history.messages[3]
    ] });
  });

  it("keeps history message identities, page boundaries and cursors usable while shortening the text within a page", () => {
    const messages = Array.from({ length: 8 }, (_, index) => ({
      id: "message-" + index, sessionId: "computer::task", role: "user", content: [{ kind: "text", text: "😀note ".repeat(1600) }]
    }));
    const page = JSON.stringify({ ok: true, data: { messages, hasMore: true, nextCursor: "original-cursor" } });
    const request = { messages: [{ role: "tool", tool_call_id: "history", content: page }], max_completion_tokens: 1024 };
    const result = fitPiToolRequest(request, 4096) as typeof request;
    const projected = result.messages[0]!.content;
    expect(JSON.parse(projected)).toEqual({ ok: true, data: {
      messages: messages.map(message => ({ ...message, content: [{ kind: "text", text: expect.stringContaining("Tool output shortened") }] })),
      hasMore: true, nextCursor: "original-cursor"
    } });
    expect(projected).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(request.messages[0]!.content).toBe(page);
    expect(result.max_completion_tokens).toBeGreaterThanOrEqual(512);
    const tiny = fitPiToolRequest(request, 300) as typeof request;
    expect(tiny.messages[0]).toEqual({ role: "tool", tool_call_id: "history",
      content: "[Tool output shortened to fit context. Request a smaller range if needed.]" });
  });

  it("fits Chat, Responses, Messages and Gemini tool text without changing calls, images or original results", () => {
    const text = "😀中文".repeat(4_000);
    const user = { role: "user", content: "unchanged" };
    const image = { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(50_000) };
    const shorter = expect.stringContaining("Tool output shortened");
    const signal = new AbortController().signal;
    const requests = [
      { messages: [user, { role: "tool", tool_call_id: "chat", content: text }], max_completion_tokens: 8000 },
      { input: [user, { type: "function_call_output", call_id: "response", output: [{ type: "input_text", text }, image] }], max_output_tokens: 8000 },
      { messages: [{ role: "user", content: [{ type: "text", text: "keep me" },
        { type: "tool_result", tool_use_id: "msg", content: [{ type: "text", text }] }] }], max_tokens: 8000 },
      { contents: [{ parts: [{ functionResponse: { name: "lookup", response: { output: text, result: 3, error: text } } }] }],
        config: { maxOutputTokens: 8000, abortSignal: signal } }
    ];
    const snapshot = JSON.stringify(requests);
    const results = requests.map(request => fitPiToolRequest(request, 4096));
    expect(results).toMatchObject([
      { messages: [user, { tool_call_id: "chat", content: shorter }] },
      { input: [user, { call_id: "response", output: [{ type: "input_text", text: shorter }, image] }] },
      { messages: [{ content: [{ text: "keep me" }, { tool_use_id: "msg", content: [{ text: shorter }] }] }] },
      { contents: [{ parts: [{ functionResponse: { name: "lookup", response: { output: shorter, result: 3, error: shorter } } }] }] }
    ]);
    for (const result of results as typeof requests) {
      const max = result.config?.maxOutputTokens ?? result.max_output_tokens ?? result.max_tokens ?? result.max_completion_tokens;
      expect(max).toBeGreaterThanOrEqual(512);
      expect(max).toBeLessThan(4096);
      expect(JSON.stringify(result)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
    }
    expect((results[3] as typeof requests[number]).config?.abortSignal).toBe(signal);
    expect(JSON.stringify(requests)).toBe(snapshot);
  });

  it("reserves thinking space, schemas, images and instructions only for a valid window with tool output", () => {
    const history = { messages: [{ role: "user", content: "keep" }], max_tokens: 4096 };
    const request = { ...history, messages: [...history.messages, { role: "tool", content: "ok" }] };
    expect(fitPiToolRequest(history, 1000)).toBe(history);
    expect(fitPiToolRequest(request, undefined)).toBe(request);
    expect(fitPiToolRequest(request, 8192)).toBe(request);
    expect(fitPiToolRequest(request, 1000)).toMatchObject({ messages: request.messages, max_tokens: expect.any(Number) });
    expect(fitPiToolRequest({ ...request, thinking: { type: "enabled", budget_tokens: 990 } }, 1000)).toBeNull();
    expect(fitPiToolRequest({ ...request, instructions: "输入".repeat(1000) }, 1000)).toBeNull();
    expect(fitPiToolRequest({ ...request, tools: [{ description: "x".repeat(5000) }] }, 1000)).toBeNull();
    expect(fitPiToolRequest({ ...request, messages: [...request.messages, { type: "image", data: "" }] }, 1000)).toBeNull();
  });

  it("reports only a fitted image tool request for window scheduling", () => {
    const observations: number[][] = [];
    const observe = (tokens: number, window: number) => { observations.push([tokens, window]); };
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
    const user = { role: "user", content: [image] };
    const tool = { role: "tool", content: "output ".repeat(6000) };
    const request = { messages: [user, tool], max_tokens: 4096 };
    expect(fitPiToolRequest({ messages: [user] }, 4096, observe)).toEqual({ messages: [user] });
    expect(fitPiToolRequest({ messages: [tool] }, 4096, observe)).toBeTruthy();
    expect(fitPiToolRequest(request, 1000, observe)).toBeNull();
    expect(observations).toEqual([]);
    const fitted = fitPiToolRequest(request, 4096, observe) as typeof request;
    expect(fitted.messages[0]).toBe(user);
    expect(fitted.max_tokens).toBeGreaterThanOrEqual(512);
    expect(observations).toEqual([[4096 - fitted.max_tokens, 4096]]);
    expect(observations[0]![0]).toBeGreaterThan(1200);
  });

  it("uses Fast Mode only for the exact authorized Provider and model", () => {
    const start = MANAGED_BRIDGE_SOURCE.indexOf("function fastModeForModel(");
    const end = MANAGED_BRIDGE_SOURCE.indexOf("\n\nfunction transientPromptImage", start);
    const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const enabled = new Function(`${output}; return fastModeForModel;`)() as
      (control: unknown, model: { provider: string; id: string }, child: boolean) => boolean;
    const original = { provider: "openai", id: "gpt-6-astra" };
    const control = { fastMode: true, fastModeRoute: { providerId: original.provider, modelId: original.id } };
    expect(enabled(control, original, true)).toBe(true);
    expect(enabled(control, { ...original, provider: "custom" }, true)).toBe(false);
    expect(enabled(control, { ...original, id: "unrelated-model" }, true)).toBe(false);
    expect(enabled({ fastMode: true }, original, true)).toBe(false);
    expect(enabled({ fastMode: true }, original, false)).toBe(true);
  });

  it("keeps executable Git converters out of the real Plan-mode read-only classifier", () => {
    const start = MANAGED_BRIDGE_SOURCE.indexOf("function managedTool("), end = MANAGED_BRIDGE_SOURCE.indexOf("function policyRisk(", start);
    const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const classify = new Function("mcp", "credentialPath", "dangerousCommand", "shellMeta", `${output}; return classifyTool;`)(undefined, /credential/u, /NEVER_MATCH/u, /[|;<>`]/u) as (name: string, input: unknown, control: unknown) => string;
    for (const command of ["git diff", "git show", "git diff --stat", "git show --no-ext-diff", "git diff --no-textconv", "git diff --no-ext-diff --no-textconv --output=patch"]) {
      expect(classify("bash", { command }, {}), command).toBe("ambiguous");
    }
    for (const command of ["git diff --no-ext-diff --no-textconv", "git show --no-textconv --stat --no-ext-diff"]) {
      expect(classify("bash", { command }, {}), command).toBe("safe_command");
    }
  });
  it("normalizes the public bash deadline without widening its upper bound", () => {
    expect(DEFAULT_MANAGED_BASH_TIMEOUT_SECONDS).toBe(300);
    expect(MAXIMUM_MANAGED_BASH_TIMEOUT_SECONDS).toBe(1_800);
    expect(normalizeManagedBashTimeout(undefined)).toBe(300);
    expect(normalizeManagedBashTimeout(0.001)).toBe(0.001);
    expect(normalizeManagedBashTimeout(1_800)).toBe(1_800);

    for (const value of [null, "300", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 1_800.001]) {
      expect(() => normalizeManagedBashTimeout(value)).toThrowError(
        "Invalid bash timeout: expected a finite number of seconds in (0, 1800]"
      );
    }
  });

  it("uses the same typed timeout and environment rules in the provisioned runtime", async () => {
    const runtime = await import(
      `data:text/javascript;base64,${Buffer.from(MANAGED_SHELL_POLICY_RUNTIME_SOURCE).toString("base64")}`
    ) as { createPiShellPolicy: typeof createPiShellPolicy };
    const policy = runtime.createPiShellPolicy(["http_proxy"]);
    for (const value of [undefined, 0.001, 300, 1_800]) {
      expect(policy.timeout(value)).toBe(normalizeManagedBashTimeout(value));
    }
    for (const value of [null, "300", Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1_800.001]) {
      expect(() => policy.timeout(value)).toThrow("Invalid bash timeout");
    }
    expect(policy.sanitizeEnvironment({ HTTP_PROXY: "synthetic proxy", JOKO_PI_MCP_TOKEN: "synthetic internal", PATH: "/bin" }))
      .toEqual({ PATH: "/bin" });
  });

  it("keeps managed MCP previews bounded independently of complete artifacts", () => {
    expect(MAXIMUM_MANAGED_MCP_BRIDGE_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
  });

  it("accepts only a current object output schema in the frozen MCP descriptor", () => {
    const read = managedMcpDescriptorReader();
    const base = {
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      generation: 7,
      sessionId: "session-7",
      targetId: "target-7",
      tools: [{
        serverId: "fixture",
        name: "structured",
        description: "Structured output",
        inputSchema: { type: "object" },
        outputSchema: { type: "object", properties: { value: { type: "string" } } },
        requiresPermission: false
      }]
    };
    expect(read(base)?.tools[0]).toMatchObject({ outputSchema: { type: "object" } });
    expect(() => read({
      ...base,
      tools: [{ ...base.tools[0], outputSchema: [] }]
    })).toThrow(/invalid tool/u);
    expect(() => read({
      ...base,
      tools: [{ ...base.tools[0], outputSchema: { type: "array" } }]
    })).toThrow(/invalid tool/u);
  });

  it("removes credentialed proxy names from model and direct-user Bash environments", () => {
    const { sanitizeEnvironment } = createPiShellPolicy(["HTTP_PROXY"]);
    expect(sanitizeEnvironment({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://proxy-user:proxy-passphrase@127.0.0.1:8080",
      HTTPS_PROXY: "http://127.0.0.1:8081",
      NO_PROXY: "127.0.0.1"
    })).toEqual({
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:8081",
      NO_PROXY: "127.0.0.1"
    });
  });

  it("fits the largest runtime-tool catalog chunk inside one Pi JSONL record", () => {
    const payload = Buffer.alloc(PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES, 0xff).toString("base64url");
    const statusText = JSON.stringify({
      format: 1,
      catalogId: "f".repeat(64),
      index: 999_999,
      count: 1_000_000,
      byteLength: MAXIMUM_PI_RUNTIME_TOOL_CATALOG_BYTES,
      sha256: "f".repeat(64),
      payload
    });
    const wireRecord = JSON.stringify({
      type: "extension_ui_request",
      id: "runtime-tool-catalog",
      method: "setStatus",
      statusKey: "joko-runtime-tool-catalog/v1",
      statusText
    });
    expect(Buffer.byteLength(wireRecord, "utf8") + 1).toBeLessThan(DEFAULT_PI_JSONL_RECORD_BYTES);
  });

  it("parses only the current typed question response and preserves explicit Other branches", () => {
    const parse = managedQuestionResponseParser();
    const response = JSON.stringify({ answers: {
      q1: { kind: "single", selection: { kind: "other", text: "q1-option-1" } },
      q2: { kind: "multiple", choiceIds: ["q2-option-1"], otherText: "q2-option-2" },
      q3: { kind: "boolean", value: false }
    } });
    expect(parse(response)).toEqual({
      q1: { kind: "single", selection: { kind: "other", text: "q1-option-1" } },
      q2: { kind: "multiple", choiceIds: ["q2-option-1"], otherText: "q2-option-2" },
      q3: { kind: "boolean", value: false }
    });
    expect(parse(JSON.stringify({ answers: { q1: "q1-option-1" } }))).toBeUndefined();
    expect(parse(JSON.stringify({ answers: {}, legacy: true }))).toBeUndefined();
    expect(parse(JSON.stringify({ questionDenial: "Relay to Lead" }))).toBe("Relay to Lead");
    expect(parse(JSON.stringify({ questionDenial: "Relay to Lead", answers: {} }))).toBeUndefined();
  });

  it("sanitizes incomplete Chat tool_calls by occurrence and deterministically bounds > 64-char tool IDs", () => {
    const sanitize = managedChatToolHistorySanitizer();
    const model = { api: "openai-completions", compat: { maxToolCallIdLength: 64 } };
    const call = (id: unknown, name: unknown) => ({ id, type: "function", function: { name, arguments: "{}" } });
    for (const [id, name] of [["", ""], ["call_bad", ""], ["", "read"], [undefined, "read"], ["call_bad", undefined], ["  ", "read"]] as const) {
      const valid = call("call_good", "read");
      const messages = [
        { role: "user", content: "preserve user text" },
        { role: "assistant", content: "preserve assistant text", tool_calls: [call(id, name), valid] },
        { role: "tool", tool_call_id: id, content: "invalid identity result" },
        { role: "tool", tool_call_id: "call_good", content: "successful result" },
        { role: "assistant", content: null, tool_calls: [call("call_bad", "read")] },
        { role: "tool", tool_call_id: "call_bad", content: "later valid reuse" }
      ];
      const request = { messages, tools: [{ type: "function", function: { name: "read" } }] };
      const before = JSON.stringify(request);
      const result = sanitize(request, model) as { messages: unknown[]; tools: unknown };
      expect(result.messages).toEqual([
        messages[0],
        { ...messages[1], tool_calls: [valid] },
        messages[3],
        messages[4],
        messages[5]
      ]);
      expect(result.tools).toBe(request.tools);
      expect(JSON.stringify(request)).toBe(before);
      expect(sanitize(request, { api: "openai-responses" })).toBe(request);
    }

    // Duplicate sibling IDs with one malformed and one valid call pair by occurrence in either order.
    for (const invalidFirst of [true, false]) {
      const calls = [call("same", ""), call("same", "read")];
      const results = [
        { role: "tool", tool_call_id: "same", content: "invalid call error" },
        { role: "tool", tool_call_id: "same", content: "valid sibling result" }
      ];
      const validResult = results[1];
      if (!invalidFirst) {
        calls.reverse();
        results.reverse();
      }
      const duplicate = { messages: [{ role: "assistant", tool_calls: calls }, ...results] };
      expect((sanitize(duplicate, model) as { messages: unknown[] }).messages).toEqual([
        { role: "assistant", tool_calls: [call("same", "read")] },
        validResult
      ]);
    }

    // > 64-char tool IDs are deterministically bounded to <= 64 chars without colliding with reserved short IDs.
    const longId = "call_thought_sig_" + "g".repeat(120);
    const collidingShort = "call_" + createHash("sha256").update(longId).digest("hex").slice(0, 48);
    const longPayload = {
      messages: [
        { role: "assistant", content: null, tool_calls: [call(collidingShort, "read"), call(longId, "grep")] },
        { role: "tool", tool_call_id: collidingShort, content: "short result" },
        { role: "tool", tool_call_id: longId, content: "long result" }
      ]
    };
    const bounded = sanitize(longPayload, model) as { messages: Array<Record<string, any>> };
    const rewrittenId = bounded.messages[0]!.tool_calls[1].id as string;
    expect(rewrittenId.length).toBeLessThanOrEqual(64);
    expect(rewrittenId).not.toBe(collidingShort);
    expect(bounded.messages[0]!.tool_calls[0].id).toBe(collidingShort);
    expect(bounded.messages[2]!.tool_call_id).toBe(rewrittenId);
    expect((sanitize(longPayload, model) as { messages: Array<Record<string, any>> }).messages[2]!.tool_call_id).toBe(rewrittenId);
    expect(sanitize(longPayload, { api: "openai-completions" })).toBe(longPayload);
    expect(sanitize(longPayload, { ...model, compat: { maxToolCallIdLength: null } })).toBe(longPayload);
    expect(sanitize(longPayload, { ...model, api: "openai-responses" })).toBe(longPayload);
  });
});

type ChatToolHistoryModel = { api?: string; compat?: Readonly<Record<string, unknown>> };

function managedChatToolHistorySanitizer(): (payload: unknown, model: ChatToolHistoryModel | undefined) => unknown {
  const start = MANAGED_BRIDGE_SOURCE.indexOf("function completeChatToolHistory(");
  const end = MANAGED_BRIDGE_SOURCE.indexOf("\n\nfunction readMcpDescriptor(", start);
  if (start < 0 || end < 0) throw new Error("Managed Chat tool history sanitizer source is unavailable");
  const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true
  });
  const syntaxErrors = output.diagnostics?.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
  if (syntaxErrors.length > 0) throw new Error("Managed Chat tool history sanitizer is invalid TypeScript");
  return Function("createHash", `${output.outputText}\nreturn sanitizeChatToolHistory;`)(createHash) as (
    payload: unknown,
    model: ChatToolHistoryModel | undefined
  ) => unknown;
}

function managedQuestionResponseParser(): (
  value: string | undefined
) => Readonly<Record<string, unknown>> | string | undefined {
  const start = MANAGED_BRIDGE_SOURCE.indexOf("type QuestionResponseAnswer =");
  const end = MANAGED_BRIDGE_SOURCE.indexOf("\n\nfunction freezeToolInput", start);
  if (start < 0 || end < 0) throw new Error("Managed question response parser source is unavailable");
  const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true
  });
  const syntaxErrors = output.diagnostics?.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
  if (syntaxErrors.length > 0) throw new Error("Managed question response parser is invalid TypeScript");
  return Function(`${output.outputText}\nreturn questionResponse;`)() as (
    value: string | undefined
  ) => Readonly<Record<string, unknown>> | string | undefined;
}

function managedMcpDescriptorReader(): (
  value: unknown
) => { readonly tools: readonly Readonly<Record<string, unknown>>[] } | undefined {
  const start = MANAGED_BRIDGE_SOURCE.indexOf("function readMcpDescriptor(");
  const end = MANAGED_BRIDGE_SOURCE.indexOf("\n\n// Read once for the process generation", start);
  if (start < 0 || end < 0) throw new Error("Managed MCP descriptor reader source is unavailable");
  const output = ts.transpileModule(MANAGED_BRIDGE_SOURCE.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true
  });
  const syntaxErrors = output.diagnostics?.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
  if (syntaxErrors.length > 0) throw new Error("Managed MCP descriptor reader is invalid TypeScript");
  const factory = Function(
    "readFileSync",
    "mcpDescriptorPath",
    "mcpToken",
    "runtimeGeneration",
    `${output.outputText}\nreturn readMcpDescriptor;`
  ) as (
    read: () => string,
    path: string,
    token: string,
    generation: number
  ) => () => { readonly tools: readonly Readonly<Record<string, unknown>>[] } | undefined;
  return (value) => factory(
    () => JSON.stringify(value),
    "mcp.json",
    "private-token",
    7
  )();
}
