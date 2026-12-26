import { invokeProjectSnapshotTool, projectSnapshotTools, type AdapterContext } from "@joko/core";

export const PROJECT_SNAPSHOT_PREFIX = "joko:project-snapshot/v1/";
const maxEnvelope = 160 * 1024;

export async function snapshotToolReply(
  title: string, context: AdapterContext, isCurrent: () => boolean
): Promise<string | undefined> {
  const encoded = title.slice(PROJECT_SNAPSHOT_PREFIX.length);
  if (!title.startsWith(PROJECT_SNAPSHOT_PREFIX) || encoded.length > maxEnvelope || !isCurrent()) return undefined;
  try {
    const data = Buffer.from(encoded, "base64url");
    if (data.toString("base64url") !== encoded) return undefined;
    const request = JSON.parse(data.toString("utf8"));
    if (!request || Object.keys(request).sort().join(",") !== "callId,input,name") return undefined;
    const result = await invokeProjectSnapshotTool(context, request.name, request.callId, request.input);
    return isCurrent() ? result : undefined;
  } catch {
    return undefined;
  }
}

// Included in the final managed extension. No HTTP listener, bearer or
// filesystem access is needed to read the pinned tree.
export const PROJECT_SNAPSHOT_REGISTRATION = String.raw`
  const snapshotTools = process.env.JOKO_PI_PROJECT_SNAPSHOT === "1" ? ${JSON.stringify(projectSnapshotTools())} : [];
  const snapshotNames = new Set(snapshotTools.map(tool => tool.name));
  if (snapshotNames.size && (readControl().runtimePolicy !== "review_read_only" || hostedExecutor || mcp)) {
    throw new Error("Invalid project snapshot runtime");
  }
  for (const tool of snapshotTools) {
    pi.registerTool({
      name: tool.name, label: tool.name, description: tool.description,
      parameters: tool.inputSchema as any,
      async execute(callId, input, signal, _update, ctx) {
        if (!ctx.hasUI || signal?.aborted) throw new Error("The project turn is inactive");
        const encoded = Buffer.from(JSON.stringify({ name: tool.name, callId, input }), "utf8").toString("base64url");
        if (encoded.length > ${maxEnvelope}) throw new Error("Project request too large");
        const text = await ctx.ui.input("${PROJECT_SNAPSHOT_PREFIX}" + encoded, "");
        if (typeof text !== "string" || signal?.aborted) throw new Error("Project request unavailable");
        return { content: [{ type: "text", text }], details: {} };
      }
    });
  }
`;
