import { z } from "zod";

const label = z.string().refine(value => value.trim().length > 0);
const dimensions = z.array(label);
export const deploymentDerivationFields = { parentProfile: label.optional(), changedDimensions: dimensions.optional() };
export const standaloneProfileDerivation = z.object({ source: z.literal("operator-declared"), parentProfile: label, changedDimensions: dimensions.min(1) });
export type StandaloneProfileDerivation = z.infer<typeof standaloneProfileDerivation>;

export function readProfileDerivation(parentProfile: string | undefined, changedDimensions: string[] | undefined): StandaloneProfileDerivation | undefined {
  if (parentProfile === undefined && !changedDimensions?.length) return undefined;
  if (parentProfile === undefined || !changedDimensions?.length) throw new Error("A derived profile requires parentProfile and at least one changedDimensions entry.");
  return { source: "operator-declared", parentProfile, changedDimensions };
}

export function publicProfileDerivation(declared: StandaloneProfileDerivation | undefined, redact: (text: string) => string) {
  return declared && { ...declared, parentProfile: redact(declared.parentProfile), changedDimensions: declared.changedDimensions.map(redact) };
}
