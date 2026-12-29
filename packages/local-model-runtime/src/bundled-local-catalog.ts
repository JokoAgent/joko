import type { LocalCatalogModel } from "./local-catalog-overrides.js";

/** Bundled model identities and packages shared by both managed runtimes. */
export const bundledLocalModels: readonly LocalCatalogModel[] = [
  {
    id: "qwen38-27b", name: "Qwen3.8 27B", modelRef: "qwen/qwen3.8-27b",
    aliases: ["qwen","qwen3.8","qwen3","tongyi","qwq","通义","通義","千问","千問"],
    variants: [
      { libraryName: "qwen3.8:27b-mxfp8", sizeBytes: 31655335990, minUnifiedMemoryGb: 64, appleSiliconOnly: true },
      { libraryName: "qwen3.8:27b-mlx", sizeBytes: 18174721596, minUnifiedMemoryGb: 32, appleSiliconOnly: true },
      { libraryName: "qwen3.8:27b", sizeBytes: 17741871939, minUnifiedMemoryGb: 32, appleSiliconOnly: false }
    ],
    llamacpp: [
      { repo: "ggml-org/Qwen3.8-27B-GGUF", file: "Qwen3.8-27B-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 18973870528, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Capability pick based on independent benchmarks; local quantization can affect results.",
      "zh-CN": "依据独立跑分保留的能力推荐，本地量化效果仍可能有差异。",
      "zh-TW": "依據獨立跑分保留的能力推薦，本機量化效果仍可能有差異。",
      "ja": "独立評価に基づく能力重視の推奨。ローカルの量子化で結果は変わり得ます。",
      "ko": "독립 벤치마크에 따른 성능 추천입니다. 로컬 양자화에 따라 결과가 달라질 수 있습니다."
    },
    runtimeProfile: "qwen-xhigh"
  },
  {
    id: "qwen35-4b", name: "Qwen3.5 4B", modelRef: "qwen/qwen3.5-4b",
    aliases: ["qwen","qwen3.5","通义","通義","千问","千問"],
    variants: [
      { libraryName: "qwen3.5:4b-mlx", sizeBytes: 3973304734, minUnifiedMemoryGb: 8, appleSiliconOnly: true },
      { libraryName: "qwen3.5:4b-q4_K_M", sizeBytes: 3389983260, minUnifiedMemoryGb: 8 }
    ],
    llamacpp: [
      { repo: "bartowski/Qwen_Qwen3.5-4B-GGUF", file: "Qwen_Qwen3.5-4B-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 3013027808, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Low-memory candidate; comparable speed and memory tests are pending.",
      "zh-CN": "低内存候选，待补齐同条件速度与内存实测。",
      "zh-TW": "低記憶體候選，待補齊相同條件的速度與記憶體實測。",
      "ja": "省メモリ候補。同条件での速度とメモリの実測待ち。",
      "ko": "저메모리 후보. 동일 조건의 속도와 메모리 실측이 필요합니다."
    }
  },
  {
    id: "qwen35-9b", name: "Qwen3.5 9B", modelRef: "qwen/qwen3.5-9b",
    aliases: ["qwen","qwen3.5","通义","通義","千问","千問"],
    variants: [
      { libraryName: "qwen3.5:9b-mlx", sizeBytes: 8903014479, minUnifiedMemoryGb: 16, appleSiliconOnly: true },
      { libraryName: "qwen3.5:9b-q4_K_M", sizeBytes: 6594474236, minUnifiedMemoryGb: 16 }
    ],
    llamacpp: [
      { repo: "bartowski/Qwen_Qwen3.5-9B-GGUF", file: "Qwen_Qwen3.5-9B-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 6169341984, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Low-memory candidate to compare with Gemma 4 12B.",
      "zh-CN": "低内存候选，待与 Gemma 4 12B 比较。",
      "zh-TW": "低記憶體候選，待與 Gemma 4 12B 比較。",
      "ja": "省メモリ候補。Gemma 4 12B との比較待ち。",
      "ko": "저메모리 후보. Gemma 4 12B와 비교가 필요합니다."
    }
  },
  {
    id: "gemma4-12b", name: "Gemma 4 12B", modelRef: "google/gemma-4-12b",
    aliases: ["gemma","gemma4","google","宝石","寶石"],
    variants: [
      { libraryName: "gemma4:12b-mlx", sizeBytes: 7714091072, minUnifiedMemoryGb: 16, appleSiliconOnly: true },
      { libraryName: "gemma4:12b-it-q4_K_M", sizeBytes: 7556507848, minUnifiedMemoryGb: 16 }
    ],
    llamacpp: [
      { repo: "bartowski/gemma-4-12B-it-GGUF", file: "gemma-4-12B-it-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 7662533088, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Low-memory candidate to compare with Qwen3.5 9B.",
      "zh-CN": "低内存候选，待与 Qwen3.5 9B 比较。",
      "zh-TW": "低記憶體候選，待與 Qwen3.5 9B 比較。",
      "ja": "省メモリ候補。Qwen3.5 9B との比較待ち。",
      "ko": "저메모리 후보. Qwen3.5 9B와 비교가 필요합니다."
    }
  },
  {
    id: "qwen36-35b", name: "Qwen3.6 35B A3B", modelRef: "qwen/qwen36-35b",
    aliases: ["qwen","qwen3.6","通义","通義","moe"],
    variants: [
      { libraryName: "qwen3.6:35b-mlx", sizeBytes: 23598465441, minUnifiedMemoryGb: 32, appleSiliconOnly: true },
      { libraryName: "qwen3.6:35b-a3b-q4_K_M", sizeBytes: 23938333115, minUnifiedMemoryGb: 32 }
    ],
    llamacpp: [
      { repo: "ggml-org/Qwen3.6-35B-A3B-GGUF", file: "Qwen3.6-35B-A3B-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 20419565568, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Speed candidate; a comparison with Nemotron is pending.",
      "zh-CN": "速度候选，待与 Nemotron 做同条件比较。",
      "zh-TW": "速度候選，待與 Nemotron 做相同條件比較。",
      "ja": "速度重視の候補。Nemotron との同条件比較待ち。",
      "ko": "속도 후보. Nemotron과 동일 조건 비교가 필요합니다."
    }
  },
  {
    id: "nemotron35-30b", name: "Nemotron 3.5 Lightning 30B", modelRef: "nvidia/nemotron-3.5-lightning",
    aliases: ["nemotron","nvidia","lightning","moe"],
    variants: [
      { libraryName: "nemotron-3.5-lightning:30b-mlx", sizeBytes: 22666641292, minUnifiedMemoryGb: 48, appleSiliconOnly: true },
      { libraryName: "nemotron-3.5-lightning:30b", sizeBytes: 25430749137, minUnifiedMemoryGb: 48 }
    ],
    llamacpp: [
      { repo: "bartowski/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF", file: "NVIDIA-Nemotron-3.5-Lightning-30B-A3B-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 25477403616, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Speed candidate; a comparison with Qwen3.6 is pending.",
      "zh-CN": "速度候选，待与 Qwen3.6 做同条件比较。",
      "zh-TW": "速度候選，待與 Qwen3.6 做相同條件比較。",
      "ja": "速度重視の候補。Qwen3.6 との同条件比較待ち。",
      "ko": "속도 후보. Qwen3.6과 동일 조건 비교가 필요합니다."
    }
  },
  {
    id: "qwen38-flash-next", name: "Qwen3.8 Flash-Next", modelRef: "qwen/qwen3.8-flash-next",
    aliases: ["qwen","flash-next","通义","通義","moe"],
    variants: [
      { libraryName: "qwen3.8-flash-next:125b-mlx", sizeBytes: 104852025885, minUnifiedMemoryGb: 192, appleSiliconOnly: true },
      { libraryName: "qwen3.8-flash-next:125b-a6b-q4_K_M", sizeBytes: 120058268208, minUnifiedMemoryGb: 192 }
    ],
    llamacpp: [
      { repo: "bartowski/Qwen3.8-Flash-Next-GGUF", file: "Qwen3.8-Flash-Next-Q4_K_M/Qwen3.8-Flash-Next-Q4_K_M-00001-of-00004.gguf",
        quantization: "Q4_K_M", sizeBytes: 119599030080, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Capability pick for high-memory computers (192 GB or more). Local speed and peak memory still need testing.",
      "zh-CN": "192 GB 及以上大内存电脑的能力主推，本机速度与峰值内存仍待实测。",
      "zh-TW": "192 GB 以上大記憶體電腦的能力主推，本機速度與峰值記憶體仍待實測。",
      "ja": "192 GB 以上の大容量メモリ向けの性能重視の推奨。ローカルの速度とピークメモリは要検証です。",
      "ko": "192 GB 이상 대용량 메모리 컴퓨터의 성능 추천. 로컬 속도와 최대 메모리는 추가 검증이 필요합니다."
    }
  },
  {
    id: "laguna-s21-118b", name: "Laguna S 2.1 118B A8B", modelRef: "poolside/laguna-s-2.1",
    aliases: ["laguna","poolside","laguna-s-2.1","118b","moe"],
    variants: [
      { libraryName: "laguna-s-2.1:nvfp4", sizeBytes: 66189691080, minUnifiedMemoryGb: 128, appleSiliconOnly: true },
      { libraryName: "laguna-s-2.1:q4_K_M", sizeBytes: 96031832391, minUnifiedMemoryGb: 192 }
    ],
    llamacpp: [
      { repo: "poolside/Laguna-S-2.1-GGUF", file: "laguna-s-2.1-Q4_K_M.gguf",
        quantization: "Q4_K_M", sizeBytes: 96031829760, verifiedAt: "2026-09-25" }
    ],
    descriptions: {
      "en": "Coding candidate with a smaller Mac download than Flash-Next. Memory thresholds are estimates; Ollama tool use, speed and peak memory are unverified.",
      "zh-CN": "Mac 下载体积小于 Flash-Next 的编程候选。内存门槛为估计，Ollama 工具调用、速度与峰值内存仍待验证。",
      "zh-TW": "Mac 下載體積小於 Flash-Next 的程式設計候選。記憶體門檻為估計，Ollama 工具呼叫、速度與峰值記憶體仍待驗證。",
      "ja": "Mac 用のダウンロードが Flash-Next より小さいコーディング候補。メモリ要件は推定値。Ollama のツール呼び出し、速度、ピークメモリは未検証です。",
      "ko": "Mac 다운로드 크기가 Flash-Next보다 작은 코딩 후보. 메모리 기준은 추정치이며 Ollama 도구 호출, 속도, 최대 메모리는 미검증입니다."
    }
  }
];

export const bundledFeaturedLocalModelIds: readonly string[] = ["qwen38-flash-next","qwen38-27b"];

/** A local override can reference an existing public identity without creating a model or Provider. */
export const bundledPublicModelIds: ReadonlySet<string> = new Set([
  "agnes/agnes-2.5-flash",
  "agnes/agnes-2.5-pro",
  "agnes/agnes-2.5-pro-beta",
  "agnes/agnes-3.0-flash",
  "agnes/agnes-3.0-pro",
  "agnes/agnes-image-2.0-flash",
  "agnes/agnes-image-2.1-flash",
  "agnes/agnes-image-2.5-flash",
  "agnes/agnes-video-2.5",
  "agnes/agnes-video-2.5-flash",
  "alibaba/cosyvoice-v2",
  "alibaba/cosyvoice-v3-flash",
  "alibaba/cosyvoice-v3-plus",
  "alibaba/cosyvoice-v3.5-flash",
  "alibaba/cosyvoice-v3.5-plus",
  "anthropic/claude-fable-5",
  "anthropic/claude-fable-5-1",
  "anthropic/claude-fable-5-2",
  "anthropic/claude-haiku-4-5",
  "anthropic/claude-haiku-5-5",
  "anthropic/claude-mythos-5",
  "anthropic/claude-mythos-5-1",
  "anthropic/claude-mythos-5-2",
  "anthropic/claude-opus-4-5",
  "anthropic/claude-opus-4-6",
  "anthropic/claude-opus-4-7",
  "anthropic/claude-opus-4-8",
  "anthropic/claude-opus-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-opus-5-6",
  "anthropic/claude-sonnet-4-5",
  "anthropic/claude-sonnet-4-6",
  "anthropic/claude-sonnet-5",
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-sonnet-5-6",
  "bytedance-seed/seed-2.1-pro",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4.1-flash",
  "elevenlabs/eleven_flash_v2",
  "elevenlabs/eleven_flash_v2_5",
  "elevenlabs/eleven_multilingual_v2",
  "elevenlabs/eleven_turbo_v2",
  "elevenlabs/eleven_turbo_v2_5",
  "elevenlabs/eleven_v3",
  "elevenlabs/eleven_v3_conversational",
  "elevenlabs/eleven_v4",
  "elevenlabs/eleven_v4_turbo",
  "gemini/gemini-3-pro-image",
  "gemini/gemini-3.1-flash-image",
  "google/antigravity-preview-09-2026",
  "google/deep-research-max-preview-04-2026",
  "google/deep-research-preview-04-2026",
  "google/gemini-2.5-flash",
  "google/gemini-2.5-flash-image",
  "google/gemini-2.5-flash-lite",
  "google/gemini-2.5-flash-native-audio-preview-12-2025",
  "google/gemini-2.5-flash-preview-tts",
  "google/gemini-2.5-pro",
  "google/gemini-2.5-pro-preview-tts",
  "google/gemini-3-flash-preview",
  "google/gemini-3-pro-image-preview",
  "google/gemini-3.1-flash-image-preview",
  "google/gemini-3.1-flash-lite",
  "google/gemini-3.1-flash-lite-image",
  "google/gemini-3.1-flash-live-preview",
  "google/gemini-3.1-flash-tts-preview",
  "google/gemini-3.1-pro-preview",
  "google/gemini-3.5-flash",
  "google/gemini-3.5-flash-lite",
  "google/gemini-3.5-live-translate-preview",
  "google/gemini-3.5-transcribe",
  "google/gemini-3.5-transcribe-live",
  "google/gemini-3.6-flash",
  "google/gemini-3.7-flash",
  "google/gemini-3.8-flash",
  "google/gemini-3.8-flash-lite-tts",
  "google/gemini-3.8-flash-tts",
  "google/gemini-3.8-live",
  "google/gemini-3.8-live-extended-thinking",
  "google/gemini-4-argon",
  "google/gemini-4-carbon",
  "google/gemini-4-hydrogen",
  "google/gemini-4-neon",
  "google/gemini-helium",
  "google/gemini-nano-banana-2.1",
  "google/gemini-omni-1.1-flash",
  "google/gemini-omni-1.2-flash",
  "google/gemini-omni-flash-preview",
  "google/gemma-4-12b",
  "google/lyria-3-clip-preview",
  "google/lyria-3-pro-preview",
  "google/lyria-3.5",
  "google/lyria-realtime-exp",
  "iflytek/spark-x2.6",
  "meta/muse-ember-1.0",
  "meta/muse-ember-1.1",
  "meta/muse-spark-1.2",
  "meta/muse-spark-1.3",
  "meta/muse-wonder-1.0",
  "minimax/minimax-m2",
  "minimax/minimax-m2.1",
  "minimax/minimax-m2.1-highspeed",
  "minimax/minimax-m2.5",
  "minimax/minimax-m2.5-highspeed",
  "minimax/minimax-m2.7",
  "minimax/minimax-m2.7-highspeed",
  "minimax/minimax-m3",
  "minimax/minimax-m3.1-flash",
  "minimax/minimax-m4",
  "minimax/minimax-m4-highspeed",
  "minimax/speech-01-hd",
  "minimax/speech-01-turbo",
  "minimax/speech-02-hd",
  "minimax/speech-02-turbo",
  "minimax/speech-2.6-hd",
  "minimax/speech-2.6-turbo",
  "minimax/speech-2.8-hd",
  "minimax/speech-2.8-turbo",
  "moonshotai/kimi-k2.6",
  "moonshotai/kimi-k2.7-code",
  "moonshotai/kimi-k2.7-code-highspeed",
  "moonshotai/kimi-k2.8-preview",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1-pro",
  "moonshotai/kimi-k3.1-pro-highspeed",
  "moonshotai/kimi-k3.2-flash",
  "nvidia/nemotron-3.5-lightning",
  "openai/gpt-4o-mini-tts",
  "openai/gpt-4o-mini-tts-2025-03-20",
  "openai/gpt-4o-mini-tts-2025-12-15",
  "openai/gpt-5.4",
  "openai/gpt-5.4-mini",
  "openai/gpt-5.4-nano",
  "openai/gpt-5.4-pro",
  "openai/gpt-5.5",
  "openai/gpt-5.5-auto",
  "openai/gpt-5.5-pro",
  "openai/gpt-5.6-cyber",
  "openai/gpt-5.6-luna",
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-terra",
  "openai/gpt-6-astra",
  "openai/gpt-6-cyber",
  "openai/gpt-6-luna",
  "openai/gpt-6-sol",
  "openai/gpt-6.1-sol",
  "openai/gpt-6.1-terra",
  "openai/gpt-6.2-astra",
  "openai/gpt-6.2-cyber",
  "openai/gpt-6.2-sol",
  "openai/gpt-6.3-astra",
  "openai/gpt-image-2",
  "openai/gpt-image-2.5-flare",
  "openai/gpt-image-2.5-sunburst",
  "openai/gpt-image-2.6-flare",
  "openai/gpt-image-2.6-sunburst",
  "openai/gpt-realtime",
  "openai/gpt-realtime-1.5",
  "openai/gpt-realtime-2",
  "openai/gpt-realtime-2.1",
  "openai/gpt-realtime-2.1-mini",
  "openai/gpt-realtime-mini",
  "openai/gpt-realtime-whisper",
  "openai/text-embedding-3-large",
  "openai/text-embedding-3-small",
  "openai/tts-1",
  "openai/tts-1-hd",
  "openai/whisper-1",
  "poolside/laguna-s-2.1",
  "qwen/qwen-audio-3.0-realtime-flash",
  "qwen/qwen-audio-3.0-realtime-plus",
  "qwen/qwen-audio-3.0-tts-flash",
  "qwen/qwen-audio-3.0-tts-plus",
  "qwen/qwen-audio-3.1-realtime-flash",
  "qwen/qwen-audio-3.1-realtime-plus",
  "qwen/qwen3-tts-flash",
  "qwen/qwen3-tts-flash-realtime",
  "qwen/qwen3.5-4b",
  "qwen/qwen3.5-9b",
  "qwen/qwen3.6-flash",
  "qwen/qwen3.6-plus",
  "qwen/qwen3.6-plus-api",
  "qwen/qwen3.7-flash",
  "qwen/qwen3.7-max",
  "qwen/qwen3.7-plus",
  "qwen/qwen3.8-27b",
  "qwen/qwen3.8-flash",
  "qwen/qwen3.8-flash-next",
  "qwen/qwen3.8-max",
  "qwen/qwen3.8-max-preview",
  "qwen/qwen36-35b",
  "qwen/qwen4-35b-a3b",
  "qwen/qwen4-max",
  "tencent/hy3",
  "tencent/hy4",
  "tencent/hy4.1-flash",
  "tencent/hy4-flash",
  "xai/grok-4.20",
  "xai/grok-4.20-0309-non-reasoning",
  "xai/grok-4.20-0309-reasoning",
  "xai/grok-4.20-multi-agent-0309",
  "xai/grok-4.3",
  "xai/grok-4.5",
  "xai/grok-4.6",
  "xai/grok-4.7",
  "xai/grok-4.7-build-fast",
  "xai/grok-build-0.1",
  "xai/grok-code-fast",
  "xai/grok-imagine-image",
  "xai/grok-imagine-image-quality",
  "xai/grok-imagine-video",
  "xai/grok-imagine-video-1.5",
  "xiaomi/mimo-v2.5-tts",
  "xiaomi/mimo-v2.5-tts-voiceclone",
  "xiaomi/mimo-v2.5-tts-voicedesign",
  "xiaomi/mimo-v2.6-flash",
  "xiaomi/mimo-v2.6-pro",
  "xiaomi/mimo-v2.6-pro-ultraspeed",
  "z-ai/glm-5.1",
  "z-ai/glm-5.2",
  "z-ai/glm-5.3",
  "z-ai/glm-5.3-flash"
]);
