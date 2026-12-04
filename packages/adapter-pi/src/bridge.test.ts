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
import { createPiShellPolicy, MANAGED_SHELL_POLICY_RUNTIME_SOURCE } from "./managed-shell-policy.js";
import {
  MAXIMUM_PI_RUNTIME_TOOL_CATALOG_BYTES,
  PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES
} from "./runtime-tool-catalog.js";

describe("managed Pi bridge boundaries", () => {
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
    const start = MANAGED_BRIDGE_SOURCE.indexOf("function classifyTool("), end = MANAGED_BRIDGE_SOURCE.indexOf("function policyRisk(", start);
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
  });
});

function managedQuestionResponseParser(): (
  value: string | undefined
) => Readonly<Record<string, unknown>> | undefined {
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
  ) => Readonly<Record<string, unknown>> | undefined;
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
