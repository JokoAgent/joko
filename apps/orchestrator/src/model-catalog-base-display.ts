import { MODEL_REASONING_EFFORTS } from "@joko/contracts";
import { isPublicLocalModelReference } from "@joko/local-model-runtime";
import { z } from "zod";

export interface BaseModelDisplay { readonly name?: string; readonly description?: string }
export type BaseModelDisplayOverrides = Readonly<Record<string, BaseModelDisplay>>;

const text = (length: number) => z.string().max(length).refine(value => value.trim().length > 0);
const word = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u);
const modalities = z.array(word).max(16).refine(values => new Set(values).size === values.length);
const effort = z.enum(MODEL_REASONING_EFFORTS);
const capacity = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sourceEntry = z.object({
  name: text(256), description: text(2000), group: text(128),
  nativeApi: z.enum(["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai", "openai-images", "openai-videos",
    "xai-videos", "openai-audio-speech", "openai-audio-transcriptions", "openai-realtime", "openai-embeddings"]).nullable(),
  mode: word, modalities: z.object({ input: modalities, output: modalities }).strict(),
  officialDocs: z.string().max(2048).refine(value => {
    try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; }
    catch { return false; }
  }),
  contextWindow: capacity, contextWindowMax: capacity, maxOutputTokens: capacity,
  efforts: z.array(effort).refine(values => new Set(values).size === values.length), defaultEffort: effort.nullable(),
  supportsFastMode: z.boolean(), supportsImageInput: z.boolean(), supportsToolCalls: z.boolean(),
  supportsReasoning: z.boolean(), reasoningOffEffort: z.literal("none"), reasoningRequired: z.boolean()
}).partial().strict();

export function readBaseModelDisplay(raw: unknown): { readonly values?: BaseModelDisplayOverrides; readonly partial: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { partial: true };
  const entries = Object.entries(raw);
  let partial = entries.length > 1024;
  const values: Record<string, BaseModelDisplay> = {};
  for (const [id, input] of entries.slice(0, 1024)) {
    const row = sourceEntry.safeParse(input);
    if (!row.success || !isPublicLocalModelReference(id)) { partial = true; continue; }
    const keys = Object.keys(row.data), { name, description } = row.data;
    if (keys.some(key => key !== "name" && key !== "description")) partial = true;
    if (name !== undefined || description !== undefined || !keys.length) {
      values[id] = { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) };
    }
  }
  return entries.length && !Object.keys(values).length ? { partial: true } : { values, partial };
}
