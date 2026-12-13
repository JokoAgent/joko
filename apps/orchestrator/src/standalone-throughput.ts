import { z } from "zod";

// The evaluator reads frozen deployment data without loading any Backend.
export const standaloneThroughputCap = z.strictObject({
  outputTokensPerSecond: z.number().finite().positive(),
  enforcement: z.literal("external-proxy")
});
export type StandaloneThroughputCap = z.infer<typeof standaloneThroughputCap>;
