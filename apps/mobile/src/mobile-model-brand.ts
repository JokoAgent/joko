// Display groups for a local catalog. A brand is never a route, a capability,
// or a lookup key for a saved setting.
const publishers = new Map<string, string>([
  ["anthropic", "Anthropic"], ["anthropic-claude", "Anthropic"],
  ["openai", "OpenAI"], ["openai-codex", "OpenAI"], ["chatgpt", "OpenAI"], ["codex", "OpenAI"],
  ["google", "Google"], ["gemini", "Google"], ["deepseek", "DeepSeek"], ["deepseek-ai", "DeepSeek"],
  ["qwen", "Qwen"], ["moonshot", "Moonshot"], ["moonshotai", "Moonshot"], ["moonshot-kimi", "Moonshot"], ["kimi", "Moonshot"],
  ["z-ai", "Z.ai"], ["zai", "Z.ai"], ["zai-org", "Z.ai"], ["zhipu", "Z.ai"], ["thudm", "Z.ai"],
  ["tencent", "Tencent"], ["meta", "Meta"], ["meta-llama", "Meta"], ["meta-models", "Meta"],
  ["xai", "xAI"], ["x-ai", "xAI"], ["x-ai-grok", "xAI"], ["spacexai", "xAI"],
  ["minimax", "MiniMax"], ["minimaxai", "MiniMax"], ["bytedance", "ByteDance"], ["bytedance-seed", "ByteDance"],
  ["alibaba", "Alibaba"], ["xiaomi", "Xiaomi"], ["xiaomimimo", "Xiaomi"],
  ["stepfun", "StepFun"], ["stepfun-ai", "StepFun"], ["elevenlabs", "ElevenLabs"], ["voyage", "Voyage"]
]);

const gateways = new Set([
  "agnes", "aliyun-bailian-coding", "aliyun-bailian-token-plan", "aliyun-bailian-token-plan-cn",
  "aliyun-bailian-token-plan-team-cn", "aliyun-model-studio-cn", "aliyun-model-studio-global",
  "antigravity", "command-code", "google-gemini-api", "hinoki", "iflytek-maas", "magpie",
  "minimax-cn", "minimax-global", "moonshot-kimi-cn", "moonshot-kimi-code", "moonshot-kimi-global",
  "ollama-cloud", "open-design", "openhubs", "openrouter", "siliconflow-cn", "siliconflow-global",
  "stepfun-plan-cn", "tencent-tokenhub", "tokenrhythm", "volcengine-agent-plan", "volcengine-api",
  "xiaomi-mimo-api-cn", "xiaomi-mimo-token-plan-cn", "zai-coding-plan-global",
  "zhipu-coding-plan-cn", "zhipu-glm-cn", "zhipu-glm-global"
]);

const families: readonly (readonly [string, RegExp])[] = [
  ["Anthropic", /\b(?:claude|opus|sonnet|haiku|fable|mythos)\b/u],
  ["OpenAI", /\b(?:gpt|chatgpt|codex|o\d{1,2}|text-embedding)\b/u],
  ["Google", /\b(?:gemini|gemma|antigravity|lyria|deep-research)\b/u],
  ["DeepSeek", /deepseek/u], ["xAI", /\bgrok\b/u], ["Qwen", /\bqwen/u],
  ["Z.ai", /^(?:zhipu)|\bglm\b/u], ["MiniMax", /\bx?minimax(?:\b|m\d)/u],
  ["Moonshot", /\b(?:kimi|k[23])\b/u], ["ByteDance", /\b(?:doubao|seed-\d|ark-code|seedream|seedance)/u],
  ["Tencent", /hunyuan|\bhy-?mt\d|\b(?:hy[34]|tc-code)\b/u],
  ["Xiaomi", /\bmimo\b/u], ["Meta", /\b(?:meta\.llama[34]|llama|muse)\b/u], ["StepFun", /\bstep-(?:\d|audio)/u]
];

export function mobileModelBrand(modelId: string): string | undefined {
  const slash = modelId.indexOf("/");
  const namespace = slash > 0 ? modelId.slice(0, slash) : undefined;
  const id = namespace ? modelId.slice(slash + 1) : modelId;
  const key = namespace?.toLowerCase();
  // A private namespace owns its entire suffix, even if it looks like a
  // familiar public ID. The models/ prefix is also used by Google's API.
  if (key && !publishers.has(key) && !gateways.has(key)) {
    if (key === "models" && !id.includes("/") && /^(?:gemini|gemma|lyria|deep-research)\b/iu.test(id)) return "Google";
    return namespace;
  }
  const normalized = id.toLowerCase().replaceAll("_", "-");
  return families.find(([, pattern]) => pattern.test(normalized))?.[0] ?? (key ? publishers.get(key) ?? namespace : undefined);
}
