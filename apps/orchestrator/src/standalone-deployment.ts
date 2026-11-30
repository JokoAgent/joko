import { z } from "zod";

export const standaloneFeatures = ["attachments", "projectContext"] as const;
export const defaultInputPolicy = { attachments: false, workspaceOnly: true, maxFiles: 16, maxFileBytes: 25 * 1024 * 1024 } as const;

const inputPolicy = z.strictObject({
  attachments: z.boolean(),
  workspaceOnly: z.literal(true),
  maxFiles: z.int().positive().default(defaultInputPolicy.maxFiles),
  maxFileBytes: z.int().positive().default(defaultInputPolicy.maxFileBytes)
});

export const standaloneDeployment = z.strictObject({
  schemaVersion: z.literal(1),
  provider: z.record(z.string(), z.json()),
  projectContext: z.boolean().default(false),
  inputPolicy: inputPolicy.default(defaultInputPolicy)
});

export type StandaloneFeatures = Pick<z.infer<typeof standaloneDeployment>, "inputPolicy" | "projectContext">;

export function selectStandaloneFeatures(requested: string | undefined, previous: StandaloneFeatures): StandaloneFeatures {
  if (requested === undefined) return previous;
  const selected = requested === "" ? [] : requested.split(",").map(feature => feature.trim());
  if (selected.some(feature => !standaloneFeatures.some(supported => feature === supported)) || new Set(selected).size !== selected.length) {
    throw new Error("Choose distinct supported features: " + standaloneFeatures.join(", "));
  }
  return { projectContext: selected.includes("projectContext"), inputPolicy: { ...previous.inputPolicy, attachments: selected.includes("attachments") } };
}
