import { z } from "zod";
import { TOKENHUB_MEDIA_ORIGIN, type TokenHubMediaModel, type TokenHubMediaPurpose } from "@joko/contracts";

const imageId = z.string().min(1).max(512).describe("Image blob ID attached to the active user message");
const prompt = (limit: number) => z.string().min(1).max(limit).regex(/\S/u);
const model = z.string().min(1);
const image = z.strictObject({
  model, prompt: prompt(32_000), image_blob_ids: z.array(imageId).min(1).max(16).optional(),
  size: z.string().regex(/^[1-9][0-9]{2,3}x[1-9][0-9]{2,3}$/u).optional().describe("Seedream and OpenAI image dimensions, default 1024x1024"),
  quality: z.enum(["low", "medium", "high"]).optional().describe("OpenAI image quality, default low"),
  output_format: z.enum(["png", "jpeg"]).optional().describe("OpenAI image output"),
  aspect_ratio: z.enum(["1:1", "16:9", "4:3", "3:2", "2:3", "3:4", "9:16", "21:9"]).optional().describe("MiniMax or Google image aspect ratio"),
  resolution: z.enum(["1K", "2K", "4K"]).optional().describe("MiniMax or Google image resolution, default 1K")
});
const video = z.strictObject({
  model, prompt: prompt(2000), first_frame_blob_id: imageId.optional(), last_frame_blob_id: imageId.optional(),
  reference_image_blob_ids: z.array(imageId).min(1).max(9).optional().describe("Use instead of frame images"),
  aspect_ratio: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"]).optional(),
  duration: z.int().min(4).max(30).optional().describe("Seconds, up to 15 for MiniMax (minimum 5) and Vega 1.0, up to 30 for Vega 1.5"),
  resolution: z.enum(["480P", "720P", "768P", "1080P", "2K", "4K"]).optional().describe("Omit for the model default. 2K and 4K require an explicit user request.")
});
const speech = z.strictObject({
  model, text: prompt(5000), voice_id: z.string().min(1).max(256).regex(/\S/u).describe("MiniMax voice, e.g. male-qn-qingse"),
  speed: z.number().min(0.5).max(2).optional(), volume: z.number().positive().max(10).optional(),
  pitch: z.int().min(-12).max(12).optional(), audio_format: z.enum(["mp3", "wav"]).optional(),
  sample_rate: z.literal([8000, 16000, 22050, 24000, 32000, 44100]).optional(),
  bitrate: z.literal([32000, 64000, 128000, 256000]).optional(), channel: z.literal([1, 2]).optional()
});

export const tokenHubTools = {
  image_generation: { name: "tokenhub_image", schema: image, description: "Generate one image. Seedream and MiniMax also accept images from this message for editing." },
  video_generation: { name: "tokenhub_video", schema: video, description: "Submit one video, optionally from attached images. Check tokenhub_status after 10 seconds with its receipt." },
  audio_speech: { name: "tokenhub_speech", schema: speech, description: "Synthesize speech using MiniMax. Use the user's exact text and selected voice." }
} as const;

export function tokenHubInputSchema(purpose: TokenHubMediaPurpose, keys: string[]) {
  const schema = tokenHubTools[purpose].schema.extend({ model: z.enum(keys) });
  return z.toJSONSchema(schema, { target: "draft-7", io: "input" });
}

const mib = 1024 * 1024;
const mediaHosts = {
  image: "aigc-output-image-1326893053.cos.ap-guangzhou.myqcloud.com",
  speech: "speech-1300828900.cos.accelerate.myqcloud.com",
  minimax: "aigc-output-video-1326893053.cos.ap-guangzhou.myqcloud.com",
  vega: "wandagentworker-1326893053.cos.ap-guangzhou.myqcloud.com",
  rtc: "platform-wand-aigc-vega-videogen-1326893053.cos.ap-guangzhou.myqcloud.com"
};
const base = TOKENHUB_MEDIA_ORIGIN + "/v1/wand/";
const badInput = () => new Error("Unsupported TokenHub media settings for the selected model.");
const badResponse = () => new Error("Invalid TokenHub media response.");

export interface TokenHubRequest {
  readonly url: URL;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maximumResponseBytes: number;
}

function request(path: string, model: string, params: object, timeoutMs = 60_000, requestLimit = 32 * mib, responseLimit = mib): TokenHubRequest {
  const body = JSON.stringify({ model, ...params });
  if (Buffer.byteLength(body) > requestLimit) throw badInput();
  return { url: new URL(base + path), body, timeoutMs, maximumResponseBytes: responseLimit };
}

function videoFamily(id: string) {
  if (id === "minimax-video-h3-max") return "minimax";
  if (id === "wand-vega-video-1.0-rtc") return "rtc";
  if (/^wand-vega-video-1\.[05]-(?:lite|pro)$/u.test(id)) return "vega";
  throw badInput();
}

export async function prepareTokenHubRequest(
  model: TokenHubMediaModel, args: Readonly<Record<string, unknown>>,
  load: (ids: string[]) => Promise<string[]>
): Promise<TokenHubRequest> {
  const id = model.id;
  if (model.purpose === "audio_speech") {
    const parsed = speech.safeParse(args);
    if (!parsed.success || id !== "minimax-speech-2.8-hd") throw badInput();
    const { text, voice_id, speed = 1, volume = 1, pitch = 0, audio_format = "mp3", sample_rate = 32000, bitrate = 128000, channel = 1 } = parsed.data;
    return request("minimax-tts/sync_tts", id, { text, stream: false, output_format: "url",
      voice_setting: { voice_id, speed, vol: volume, pitch }, audio_setting: { sample_rate, bitrate, format: audio_format, channel } });
  }
  if (model.purpose === "video_generation") {
    const parsed = video.safeParse(args);
    if (!parsed.success) throw badInput();
    const family = videoFamily(id);
    const { prompt, duration = family === "rtc" ? 4 : 5, first_frame_blob_id: first, last_frame_blob_id: last,
      reference_image_blob_ids: refs, aspect_ratio } = parsed.data;
    const choices = family === "minimax" ? ["480P", "768P"] : family === "rtc" ? ["480P", "720P", "1080P"]
      : id === "wand-vega-video-1.0-lite" ? ["768P", "1080P", "2K", "4K"] : ["720P", "480P", "1080P", "2K", "4K"];
    const resolution = parsed.data.resolution ?? choices[0];
    if (!resolution || !choices.includes(resolution) || (last && !first) || (first && refs)
      || (refs || first) && !model.supportsImages || (!id.startsWith("wand-vega-video-1.5-") && duration > 15)
      || family === "minimax" && (duration < 5 || aspect_ratio === "adaptive" || first && aspect_ratio)
      || aspect_ratio === "adaptive" && !first && !refs) throw badInput();
    const ids = refs ?? (first ? last ? [first, last] : [first] : []);
    const urls = ids.length ? await load(ids) : [];
    const content = [{ type: "text", text: prompt }, ...urls.map((url, i) => ({ type: "image_url", image_url: { url },
      role: refs ? "reference_image" : i ? "last_frame" : "first_frame" }))];
    const path = family === "minimax" ? "minimax-video-v2/generation" : family === "rtc" ? "vega-videos-rtc/generation/async" : "vega-videos/tasks";
    return request(path, id, { content, resolution, duration, ratio: aspect_ratio ?? (!first && family === "minimax" ? "16:9" : undefined) });
  }
  const parsed = image.safeParse(args);
  if (!parsed.success) throw badInput();
  const { prompt, image_blob_ids: ids, quality, output_format, size, aspect_ratio, resolution } = parsed.data;
  if (ids && !model.supportsImages) throw badInput();
  if (id === "custom-model-og-v2.6-s") {
    if (aspect_ratio || resolution || ids) throw badInput();
    return request("og-image/generation", id, { prompt, size: size ?? "1024x1024", quality: quality ?? "low", n: 1, output_format }, 300_000, mib);
  }
  if (quality || output_format) throw badInput();
  if (id === "custom-model-gn-v4" || id === "custom-model-gn-v3.0") {
    if (ids || size || prompt.length > 8000 || aspect_ratio && !["1:1", "16:9", "4:3", "3:4", "9:16"].includes(aspect_ratio)) throw badInput();
    return request("gn-image/generation", id, { contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ["IMAGE"], responseFormat: { image: { imageSize: resolution ?? "1K", aspectRatio: aspect_ratio ?? "1:1" } } } }, 300_000, mib);
  }
  if (prompt.length > 4000) throw badInput();
  if (id === "seedream-image-v5.5") {
    if (aspect_ratio || resolution || (ids?.length ?? 0) > 10) throw badInput();
    return request("si-image/generation", id, { prompt, images: ids ? await load(ids) : undefined, size: size ?? "1024x1024",
      response_format: "b64_json", n: 1 }, 180_000, 20_000_000, 32 * mib);
  }
  if (id !== "minimax-image-h3-highspeed" || size) throw badInput();
  const images = ids ? (await load(ids)).map(image_url => ({ image_url })) : undefined;
  return request(images ? "minimax-image/edits" : "minimax-image/generation", id, { prompt, images,
    aspect_ratio: aspect_ratio ?? "1:1", area: resolution ?? "1K", response_format: "b64_json", output_format: "jpeg" }, 180_000, 32 * mib, 32 * mib);
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/u.test(id);
}

export function tokenHubPollRequest(model: TokenHubMediaModel, taskId: string): TokenHubRequest {
  if (model.purpose !== "video_generation" || !validId(taskId)) throw badInput();
  const family = videoFamily(model.id);
  const path = family === "minimax" ? "minimax-video-v2" : family === "rtc" ? "vega-videos-rtc" : "vega-videos";
  return { url: new URL(base + path + "/tasks/" + taskId), timeoutMs: 30_000, maximumResponseBytes: mib };
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function tokens(usage: unknown): number | undefined {
  const value = field(usage, "total_tokens");
  const count = typeof value === "string" && /^\d{1,16}$/u.test(value) ? Number(value) : value;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export type TokenHubOutput = { readonly kind: "pending"; readonly taskId: string } | { readonly kind: "failed" } |
  { readonly kind: "complete"; readonly totalTokens: number | undefined;
    readonly content: { readonly bytes: Uint8Array } | { readonly url: string; readonly host: string } };

function remote(value: unknown, host: string, totalTokens: number | undefined): TokenHubOutput {
  if (typeof value !== "string" || value.length > 16_384 || !value.startsWith("https://" + host + "/")) throw badResponse();
  let url: URL;
  try { url = new URL(value); } catch { throw badResponse(); }
  if (url.origin !== "https://" + host || url.username || url.password || url.hash) throw badResponse();
  return { kind: "complete", content: { url: url.href, host }, totalTokens };
}

export function parseTokenHubResponse(model: TokenHubMediaModel, value: unknown, taskId?: string): TokenHubOutput {
  const total = tokens(field(value, "tokenhub_usage"));
  if (model.purpose === "video_generation") {
    const family = videoFamily(model.id);
    const id = field(value, family === "vega" ? "id" : "task_id");
    if (taskId === undefined) {
      if (!validId(id)) throw badResponse();
      return { kind: "pending", taskId: id };
    }
    if (id !== undefined && id !== taskId) throw badResponse();
    const task = family === "vega" ? value : field(value, "task");
    const status = field(task, "status");
    if (status === "failed" || status === "cancelled") return { kind: "failed" };
    if (typeof status !== "string" || !status) throw badResponse();
    if (status !== "succeeded") return { kind: "pending", taskId };
    return remote(field(field(task, "content"), family === "vega" ? "video_url" : "url"), mediaHosts[family],
      family === "rtc" ? tokens(field(task, "usage")) : total);
  }
  const data = field(value, "data");
  if (model.purpose === "audio_speech") {
    const code = field(field(value, "base_resp"), "status_code");
    if (code !== undefined && code !== 0) return { kind: "failed" };
    return remote(field(data, "audio"), mediaHosts.speech, tokens(field(value, "usage")));
  }
  if (model.id.startsWith("custom-model-gn-")) {
    for (const candidate of list(field(value, "candidates"))) {
      for (const part of list(field(field(candidate, "content"), "parts"))) {
        const url = field(field(part, "inlineData"), "data");
        if (url !== undefined) return remote(url, mediaHosts.image, total);
      }
    }
    throw badResponse();
  }
  const first = list(data)[0];
  if (model.id === "custom-model-og-v2.6-s") return remote(field(first, "url"), mediaHosts.image, total);
  const base64 = field(first, "b64_json");
  if (typeof base64 !== "string" || !base64.length || base64.length > 32 * mib) throw badResponse();
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) throw badResponse();
  return { kind: "complete", content: { bytes }, totalTokens: total };
}
