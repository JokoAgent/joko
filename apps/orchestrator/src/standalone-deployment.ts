import { z } from "zod";
import { standaloneAgentVersion, standaloneFeatures, standaloneSha256 } from "./standalone-catalog.js";
import { standaloneMcpServers } from "./standalone-mcp-config.js";
import { standaloneCompaction } from "./standalone-compaction.js";
import { deploymentDerivationFields } from "./standalone-profile-derivation.js";
import { standalonePiModelRoutes } from "./standalone-pi-model-routes.js";
import { standalonePermissionMode } from "./standalone-permission.js";
import { standaloneThroughputCap } from "./standalone-throughput.js";

export { standaloneBackendFeatures } from "./standalone-catalog.js";
export const defaultInputPolicy = { attachments: false, workspaceOnly: true, maxFiles: 16, maxFileBytes: 25 * 1024 * 1024 } as const;

const inputPolicy = z.strictObject({
  attachments: z.boolean(),
  workspaceOnly: z.literal(true),
  maxFiles: z.int().positive().default(defaultInputPolicy.maxFiles),
  maxFileBytes: z.int().positive().default(defaultInputPolicy.maxFileBytes)
});

export { standalonePermissionMode, type StandalonePermissionMode } from "./standalone-permission.js";
export { standaloneThroughputCap, type StandaloneThroughputCap } from "./standalone-throughput.js";

export const standaloneDeployment = z.strictObject({
  schemaVersion: z.literal(1),
  ...deploymentDerivationFields,
  piModelRoutes: standalonePiModelRoutes.optional(),
  provider: z.record(z.string(), z.json()),
  expectedAgentVersion: standaloneAgentVersion.optional(),
  expectedHostInstructionsDigest: standaloneSha256.optional(),
  systemPromptFile: z.string().min(1).optional(),
  expectedSystemPromptDigest: standaloneSha256.optional(),
  compaction: standaloneCompaction.optional(),
  throughputCap: standaloneThroughputCap.optional(),
  permissionMode: standalonePermissionMode.optional(),
  containerSandbox: z.boolean().optional(),
  unsafeAllowUnsandboxedBypass: z.boolean().optional(),
  planMode: z.boolean().optional(),
  makerMemory: z.boolean(),
  nativeMemory: z.boolean(),
  mcpServers: standaloneMcpServers.optional(),
  defaultModels: z.array(z.strictObject({ backendId: z.string().min(1), providerId: z.string().min(1), modelId: z.string().min(1) })).max(3).optional(),
  projectContext: z.boolean().default(false),
  piProjectSkills: z.boolean().optional(),
  piProjectSkillRoots: z.array(z.string().min(1)).optional(),
  inputPolicy: inputPolicy.default(defaultInputPolicy)
});

export type StandaloneFeatures = Pick<z.infer<typeof standaloneDeployment>, "inputPolicy" | "projectContext" | "piProjectSkills" | "piProjectSkillRoots" | "makerMemory" | "nativeMemory">;

export const defaultStandaloneFeatures: StandaloneFeatures = {
  projectContext: false, inputPolicy: defaultInputPolicy, makerMemory: false, nativeMemory: false
};

export function selectStandaloneFeatures(requested: string | undefined, previous: StandaloneFeatures): StandaloneFeatures {
  if (requested === undefined) return previous;
  const selected = requested === "" ? [] : requested.split(",").map(feature => feature.trim());
  if (selected.some(feature => !standaloneFeatures.some(supported => feature === supported)) || new Set(selected).size !== selected.length) {
    throw new Error("Choose distinct supported features: " + standaloneFeatures.join(", "));
  }
  return { projectContext: selected.includes("projectContext"), inputPolicy: { ...previous.inputPolicy, attachments: selected.includes("attachments") },
    makerMemory: selected.includes("makerMemory"), nativeMemory: selected.includes("nativeMemory"),
    ...(previous.piProjectSkillRoots !== undefined && { piProjectSkillRoots: previous.piProjectSkillRoots }),
    ...(selected.includes("piProjectSkills") ? { piProjectSkills: true } : {}) };
}
