import { SessionHelperError } from "./session-helper-error.js";

export const SESSION_HELPER_TOOL_PROVIDER_ID = "joko_session_helper";

export interface RuntimeTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly runtimeName?: string;
  readonly requiresPermission?: boolean;
  readonly readOnly?: boolean;
  readonly category?: string;
  readonly entryTool?: string;
}

export interface RuntimeServer {
  readonly server: string;
  readonly source: "builtin" | "custom" | "extension";
  readonly status: "registered" | "unavailable";
  readonly tools: readonly RuntimeTool[];
  readonly nested?: () => readonly RuntimeTool[];
}

interface RuntimeQuery {
  readonly server?: string;
  readonly category?: string;
  readonly toolName?: string;
  readonly toolQuery?: string;
  readonly offset?: number;
}

const declaration = ({ server, source, status }: RuntimeServer) => ({
  server, source, status,
  ...(status === "unavailable" ? { reason: "runtime-unavailable" } : {})
});

function describe(tool: RuntimeTool, detail: boolean) {
  const { name, description, runtimeName, category, entryTool, readOnly, requiresPermission } = tool;
  return { name, description: detail || description.length <= 300 ? description : description.slice(0, 300) + "…",
    ...(runtimeName && { runtimeName }), ...(category && { category }), ...(entryTool && { entryTool }),
    ...(readOnly !== undefined && { read_only: readOnly }), ...(requiresPermission !== undefined && { requiresPermission }),
    ...(detail && { inputSchema: tool.inputSchema, schemaComplete: true }) };
}

/** The only tool source is the calling prompt's existing grant. Never boot a
 * server, invoke an upstream list_tools or manufacture a new grant to inspect it. */
export function readRuntimeCatalog(servers: readonly RuntimeServer[], query: RuntimeQuery) {
  const { server, toolName, category, toolQuery, offset } = query;
  const paging = offset !== undefined || toolQuery !== undefined;
  if ((!server && (paging || toolName || category)) || (toolName && (paging || category))) {
    throw new SessionHelperError("INVALID_ARGS", "Choose a server before filtering. Look up an exact tool name separately.");
  }
  if (!server) return {
    capabilities: servers.map(declaration),
    hint: "Choose a server to inspect the tools registered for this task. Each invocation still checks permissions. Native engine tools are separate."
  };
  const entry = servers.find(value => value.server === server);
  if (!entry) throw new SessionHelperError("UNKNOWN_CAPABILITY", "Choose a server from this task's runtime.",
    { available: servers.map(value => value.server) });
  const capability = declaration(entry);
  if (entry.status !== "registered") throw new SessionHelperError("HARNESS_MCP_NOT_READY",
    "The original server is no longer available to this task.", { capability });
  // An external MCP server can name a tool list_tools. Only a service-owned
  // provider may describe the nested catalog for its own granted entry point.
  const nested = entry.nested?.() ?? [];
  if (toolName) {
    const chosen = entry.tools.find(tool => tool.name === toolName) ?? nested.find(tool => tool.name === toolName);
    if (!chosen) throw new SessionHelperError("UNKNOWN_TOOL", "Choose a registered tool on this server.", { capability });
    if (!chosen.inputSchema) throw new SessionHelperError("TOOL_SCHEMA_DISCOVERY_UNAVAILABLE",
      "Read this tool's own discovery instructions.", { capability });
    return { capability, tool: describe(chosen, true) };
  }
  const categories = new Map<string, number>();
  for (const item of nested) if (item.category) categories.set(item.category, (categories.get(item.category) ?? 0) + 1);
  if (category && !categories.has(category)) {
    throw new SessionHelperError("UNKNOWN_CATEGORY", "Choose a category listed for this server.", { available: [...categories.keys()] });
  }
  const tools = category ? nested.filter(tool => tool.category === category) : entry.tools;
  const term = toolQuery?.trim().toLowerCase();
  const matches = term ? tools.filter(tool => (tool.name + "\n" + tool.description).toLowerCase().includes(term)) : tools;
  const start = offset ?? 0;
  const page = matches.slice(start, start + 50);
  return { capability, totalTools: tools.length, matchedTools: matches.length,
    ...(category ? { category } : categories.size ? { categories: [...categories].map(([name, tool_count]) => ({ name, tool_count })) } : {}),
    tools: page.map(tool => describe(tool, false)),
    nextOffset: start + page.length < matches.length ? start + page.length : null,
    hint: "Use toolName for one schema. For another page, keep the same server and filters and pass nextOffset as offset." };
}
