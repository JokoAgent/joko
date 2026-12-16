import { createHash } from "node:crypto";
import { validateMcpEndpoint } from "@joko/adapter-pi";
import { z } from "zod";

const runtimePaths = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SHELL", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "TEMP", "TMP", "TMPDIR", "ELECTRON_RUN_AS_NODE", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
  "MCP_TIMEOUT", "MCP_TOOL_TIMEOUT"]);
const variable = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/u).refine(name => !runtimePaths.has(name));
const deadline = z.int().positive().max(2_147_483_647);
const serviceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
  .refine(name => !/^(?:joko(?:$|[_-])|constructor$|prototype$)/iu.test(name));
const endpoint = z.string().max(4096).refine(value => {
  try { validateMcpEndpoint(value); return true; } catch { return false; }
});
const header = z.string().min(1).max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u)
  .refine(name => !["host", "content-length", "connection", "transfer-encoding", "mcp-session-id", "constructor", "__proto__", "prototype"].includes(name.toLowerCase()));
const server = z.strictObject({
  id: serviceId, transport: z.literal("http"), url: endpoint,
  bearerTokenEnvVar: variable.optional(), headerEnvVars: z.record(header, variable).optional(),
  startupTimeoutMs: deadline.optional(), requestTimeoutMs: deadline.optional()
}).refine(value => {
  const headers = Object.keys(value.headerEnvVars ?? {}).map(name => name.toLowerCase());
  if (headers.length > 32 || new Set(headers).size !== headers.length) return false;
  if (value.bearerTokenEnvVar !== undefined && headers.includes("authorization")) return false;
  return true;
});

export const standaloneMcpServers = z.array(server).max(32).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
export type StandaloneMcpServer = z.infer<typeof server>;

export function readStandaloneMcpServers(value: unknown, _backendId: string): StandaloneMcpServer[] {
  const result = standaloneMcpServers.safeParse(value);
  if (!result.success) throw new Error("Choose distinct Streamable HTTP MCP services with safe URLs and environment-bound headers.");
  return result.data;
}

export function standaloneMcpBindings(servers: readonly StandaloneMcpServer[], environment: NodeJS.ProcessEnv) {
  return servers.map(server => {
    const declared = Object.entries(server.headerEnvVars ?? {}).map(([header, name]) => ({ header, name, bearer: false }));
    if (server.bearerTokenEnvVar && !declared.some(binding => binding.header.toLowerCase() === "authorization")) {
      declared.push({ header: "Authorization", name: server.bearerTokenEnvVar, bearer: true });
    }
    const headers = declared.map(({ header, name, bearer }) => {
      const raw = environment[name];
      if (!raw?.trim() || Buffer.byteLength(raw) > 4096 || /[\0\r\n]/u.test(raw)) {
        throw new Error("A configured MCP credential environment value is missing or invalid.");
      }
      return { header, variable: name, raw, value: bearer ? "Bearer " + raw : raw };
    });
    return { server, headers };
  });
}

/** Node omits undefined overrides when spawning a child. The private Router already owns the resolved values. */
export function standaloneMcpChildEnvironment(
  bindings: ReturnType<typeof standaloneMcpBindings>,
  backendId?: string
): Record<string, string | undefined> | undefined {
  const entries: Array<readonly [string, string | undefined]> = [];
  if (backendId === "claude-code") {
    const startupDeadlines = bindings
      .map(({ server }) => server.startupTimeoutMs)
      .filter((value): value is number => value !== undefined);
    const requestDeadlines = bindings
      .map(({ server }) => server.requestTimeoutMs)
      .filter((value): value is number => value !== undefined);
    if (startupDeadlines.length > 0) entries.push(["MCP_TIMEOUT", String(Math.max(...startupDeadlines))]);
    if (requestDeadlines.length > 0) entries.push(["MCP_TOOL_TIMEOUT", String(Math.max(...requestDeadlines))]);
  }
  for (const { headers } of bindings) {
    for (const binding of headers) entries.push([binding.variable, undefined]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function standaloneMcpProfileEvidence(servers: readonly StandaloneMcpServer[]) {
  return servers.map(server => ({ id: server.id, transport: "streamable-http",
    endpointSha256: createHash("sha256").update(new URL(server.url).href).digest("hex"),
    ...(server.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: server.startupTimeoutMs }),
    ...(server.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: server.requestTimeoutMs }) }));
}
