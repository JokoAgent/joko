import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AdapterContext, ProviderModel } from "@joko/core";
import { atomicWriteJson, type PiMcpToolDescriptor } from "./config.js";
import { PI_ON_DEMAND_COLLABORATION, PI_ON_DEMAND_SERVERS } from "./tool-request-window.js";
import { piError } from "./errors.js";

// The host owns threshold decisions while Pi uses its native reserve for
// summaries and overflow recovery.
export const PI_WORKING_CONTEXT_GUARD_SOURCE = `
export default function guardWorkingContextThreshold(pi) {
  pi.on("session_before_compact", (event, context) => {
    if (context.mode === "rpc" && event.reason === "threshold") return { cancel: true };
  });
}
`;

export function readPiWorkingContext(context: AdapterContext, providerId: string | undefined, modelId: string | undefined): number | undefined {
  if (providerId === undefined || modelId === undefined || context.resolveModelWorkingContext === undefined) return undefined;
  const tokens = context.resolveModelWorkingContext({ providerId, modelId });
  if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 1_000 || tokens > 100_000_000)) {
    throw piError("PI_WORKING_CONTEXT_INVALID", "The committed model working context is invalid", "provision");
  }
  return tokens;
}

// A retained user entry includes every image in it. For image/tool requests
// the mounted prompt and declarations must fit alongside the retained tail.
// Hidden tools contribute only their names until selected.
function mountedTokens(prompt: string, tools: readonly PiMcpToolDescriptor[]) {
  if (!tools.length) return 0;
  const declarations = tools.map(tool => {
    const name = tool.runtimeName ?? "mcp__" + tool.serverId + "__" + tool.name;
    if (PI_ON_DEMAND_SERVERS.includes(tool.serverId)
      || (tool.serverId === "joko_collaboration" && PI_ON_DEMAND_COLLABORATION.includes(tool.name))) return name;
    return { name, description: tool.description, parameters: tool.inputSchema };
  });
  return Math.ceil((prompt.length + JSON.stringify(declarations).length) / 4);
}

// Pi 1.5.2 otherwise tries to keep 20,000 recent tokens even when the
// entire working window is smaller. Pi owns the cut point and summary.
export async function writePiCompactionBudgets(
  agentHome: string, models: readonly ProviderModel[],
  selection: { providerId?: string; modelId?: string; budget?: number; imageInput?: boolean; thresholdPercent: number },
  defaultPercent: number, prompt: string, tools: readonly PiMcpToolDescriptor[]
) {
  const overrides: Record<string, { keepRecentTokens: number }> = {};
  const mounted = mountedTokens(prompt, tools);
  for (const model of models) {
    const selected = model.providerId === selection.providerId && model.modelId === selection.modelId;
    const budget = selected ? selection.budget : undefined;
    if (!budget && model.contextWindowDisplayOnly) continue;
    const threshold = Math.floor((budget ?? model.contextWindow) * (selected ? selection.thresholdPercent : defaultPercent) / 100);
    if (!Number.isSafeInteger(threshold) || threshold <= 0 || threshold > 20_000) continue;
    const images = selected ? selection.imageInput ?? model.supportsImages : model.supportsImages;
    // At saturation the minimum still retains the last native message.
    // Pi summarizes the preceding turn prefix instead of slicing its images.
    const keepRecentTokens = Math.max(1, Math.floor(threshold / 2) - (images ? mounted : 0));
    overrides[model.providerId + "/" + model.modelId] = { keepRecentTokens };
  }
  if (!Object.keys(overrides).length) return;
  const path = join(agentHome, "settings.json");
  const settings = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const compaction = settings["compaction"];
  if (compaction && typeof compaction === "object" && "keepRecentTokens" in compaction) return;
  settings["compaction"] = { ...(compaction && typeof compaction === "object" ? compaction : {}), modelOverrides: overrides };
  await atomicWriteJson(path, settings);
}

/** Only the exact process-private model/configuration is changed. Public capacity stays in the catalog. */
export async function writePiWorkingContext(agentHome: string, selection: { providerId: string; modelId: string }, budget: number,
  capacity: number, thresholdPercent: number): Promise<number> {
  const nativeWindow = Math.max(capacity, budget);
  const models = JSON.parse(await readFile(join(agentHome, "models.json"), "utf8")) as {
    providers: Record<string, { models?: Record<string, unknown>[]; modelOverrides?: Record<string, Record<string, unknown>> }>;
  };
  const provider = models.providers[selection.providerId] ?? {};
  models.providers[selection.providerId] = provider;
  const model = provider.models?.find((candidate) => candidate["id"] === selection.modelId);
  if (model !== undefined) model["contextWindow"] = nativeWindow;
  else provider.modelOverrides = {
    ...provider.modelOverrides,
    [selection.modelId]: { ...provider.modelOverrides?.[selection.modelId], contextWindow: nativeWindow }
  };
  const settings = JSON.parse(await readFile(join(agentHome, "settings.json"), "utf8")) as Record<string, unknown>;
  const previous = settings["compaction"];
  settings["compaction"] = {
    ...(previous !== null && typeof previous === "object" && !Array.isArray(previous) ? previous : {}),
    reserveTokens: Math.max(0, nativeWindow - Math.floor(budget * thresholdPercent / 100))
  };
  await atomicWriteJson(join(agentHome, "models.json"), models);
  await atomicWriteJson(join(agentHome, "settings.json"), settings);
  return nativeWindow;
}

/** Project an explicit capability into this session's native registry. The original managed generation stays intact. */
export async function writePiModelImageInput(agentHome: string, providerId: string, modelId: string, enabled: boolean) {
  const path = join(agentHome, "models.json");
  const models = JSON.parse(await readFile(path, "utf8")) as {
    providers: Record<string, { models?: Record<string, unknown>[]; modelOverrides?: Record<string, Record<string, unknown>> }>;
  };
  const provider = models.providers[providerId] ??= {};
  const model = provider.models?.find(row => row["id"] === modelId);
  const input = enabled ? ["text", "image"] : ["text"];
  if (model) model["input"] = input;
  else provider.modelOverrides = { ...provider.modelOverrides, [modelId]: { ...provider.modelOverrides?.[modelId], input } };
  await atomicWriteJson(path, models);
}
