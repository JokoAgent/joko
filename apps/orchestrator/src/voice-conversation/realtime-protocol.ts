import type { PiManagedModel } from "@joko/adapter-pi";
import type { RealtimeProtocol } from "@joko/contracts";
import { handoffTaskFunction } from "./realtime-handoff.js";
export { isRealtimeProtocol, type RealtimeProtocol } from "@joko/contracts";

export const GLM_REALTIME_MODEL = "glm-realtime-flash";
export const GLM_API_BASE = "https://open.bigmodel.cn/api/paas/v4";
export function glmSessionUpdate(voice: string, instructions?: string, handoff = false) {
  return { type: "session.update", session: {
    model: GLM_REALTIME_MODEL, modalities: ["audio", "text"], voice, input_audio_format: "pcm16", output_audio_format: "pcm",
    beta_fields: { chat_mode: "audio", auto_search: false, greeting_config: { enable: false } },
    ...(instructions === undefined ? { turn_detection: { type: "client_vad" } } : {
      instructions, ...(handoff ? { tools: [{ type: "function", ...handoffTaskFunction }] } : {}),
      turn_detection: { type: "server_vad", create_response: false, interrupt_response: true }
    })
  } };
}

export function glmVoiceBase(base: string, preset?: string): boolean {
  const root = base.replace(/\/$/u, "");
  if (preset && preset !== "zhipu-glm-cn") return false;
  return root === GLM_API_BASE || preset === "zhipu-glm-cn" &&
    ["https://open.bigmodel.cn/api/anthropic", "https://open.bigmodel.cn/api/coding/paas/v4"].includes(root);
}
export function officialRealtimeProtocol(url: URL, model: string): RealtimeProtocol | undefined {
  if (url.protocol !== "https:" || url.port) return;
  if (url.hostname === "open.bigmodel.cn" && glmVoiceBase(url.href) && model === GLM_REALTIME_MODEL) return "glm-realtime";
  if (url.hostname === "api.openai.com") {
    if (/^gpt-realtime(?:-(?:mini|\d+(?:\.\d+)*(?:-mini)?))?(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
      || /^gpt-4o(?:-mini)?-realtime-preview(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return "openai-realtime";
    return;
  }
  if (!/^qwen-audio-3\.[01]-realtime-(plus|flash)$/.test(model)) return;
  if (url.hostname === "token-plan.cn-beijing.maas.aliyuncs.com") return model === "qwen-audio-3.0-realtime-plus" ? "qwen-audio-realtime" : undefined;
  if (["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"].includes(url.hostname)
    || /^(?!token-plan\.)[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(url.hostname)) return "qwen-audio-realtime";
}
export function realtimeModelAllowed(model: PiManagedModel, ownerBase: string, credentialOrigin: string, glm?: { preset?: string; verified: boolean }): boolean {
  const mode = model.mode ?? model.discoveredMetadata?.mode;
  if (mode !== "realtime" && mode !== "audio_realtime") return false;
  try {
    const owner = new URL(ownerBase);
    const url = new URL(model.baseUrl ?? ownerBase);
    if (owner.search || owner.hash || owner.username || owner.password
      || url.origin !== owner.origin || url.origin !== credentialOrigin || url.search || url.hash || url.username || url.password
      || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return false;
    const input = model.declaredInputModalities ?? model.discoveredMetadata?.inputModalities;
    const output = model.declaredOutputModalities ?? model.discoveredMetadata?.outputModalities;
    if (input && !input.includes("audio") || output && !output.includes("audio")) return false;
    if (url.hostname === "open.bigmodel.cn") {
      const evidence = model.discoveredMetadata;
      return model.id === GLM_REALTIME_MODEL && glm?.verified === true && glmVoiceBase(ownerBase, glm.preset)
        && glmVoiceBase(url.href, glm.preset) && evidence?.mode === "realtime"
        && evidence.inputModalities?.includes("audio") === true && evidence.outputModalities?.includes("audio") === true;
    }
    if (officialRealtimeProtocol(url, model.id)) return true;
    return url.hostname !== "api.openai.com" && !url.hostname.endsWith(".aliyuncs.com") && input?.includes("audio") === true && output?.includes("audio") === true;
  } catch { return false; }
}
