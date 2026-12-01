import { readFile } from "node:fs/promises";
import { z } from "zod";

export const standaloneVersion = z.string().max(80).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u);
export const standaloneCliIdentity = z.object({ name: z.literal("@joko/orchestrator"), version: standaloneVersion });

export async function readStandaloneCliIdentity() {
  const raw = await readFile(new URL("../package.json", import.meta.url), "utf8");
  return standaloneCliIdentity.parse(JSON.parse(raw));
}
