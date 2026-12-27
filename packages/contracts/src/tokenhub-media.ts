/** Supplemental Pi routes. These IDs must not be added to saved chat models or
 * inferred from a compatible wire protocol or an upstream /models response. */
export const TOKENHUB_MEDIA_CAPABILITY = "provider.tokenhub_media";
export const TOKENHUB_MEDIA_ORIGIN = "https://tokenhub.tencentmaas.com";
export type TokenHubMediaPurpose = "image_generation" | "video_generation" | "audio_speech";
export interface TokenHubMediaModel {
  readonly id: string;
  readonly name: string;
  readonly nameZh?: string;
  readonly purpose: TokenHubMediaPurpose;
  readonly supportsImages: boolean;
}

export const TOKENHUB_MEDIA_MODELS: readonly TokenHubMediaModel[] = [
  { id: "seedream-image-v5.5", name: "Seedream-Image-v5.5", purpose: "image_generation", supportsImages: true },
  { id: "minimax-image-h3-highspeed", name: "Minimax-Image-H3-Highspeed", purpose: "image_generation", supportsImages: true },
  { id: "custom-model-gn-v4", name: "Google Image v4", nameZh: "Google 生图 v4", purpose: "image_generation", supportsImages: false },
  { id: "custom-model-gn-v3.0", name: "Google Image v3.0", nameZh: "Google 生图 v3.0", purpose: "image_generation", supportsImages: false },
  { id: "custom-model-og-v2.6-s", name: "OpenAI Image v2.6", nameZh: "OpenAI 生图 v2.6", purpose: "image_generation", supportsImages: false },
  { id: "minimax-video-h3-max", name: "MiniMax-Video-H3-Max", purpose: "video_generation", supportsImages: true },
  { id: "wand-vega-video-1.0-lite", name: "WAND-Vega-Video-1.0-Lite", purpose: "video_generation", supportsImages: true },
  { id: "wand-vega-video-1.5-lite", name: "WAND-Vega-Video-1.5-Lite", purpose: "video_generation", supportsImages: true },
  { id: "wand-vega-video-1.0-pro", name: "WAND-Vega-Video-1.0-Pro", purpose: "video_generation", supportsImages: true },
  { id: "wand-vega-video-1.5-pro", name: "WAND-Vega-Video-1.5-Pro", purpose: "video_generation", supportsImages: true },
  { id: "wand-vega-video-1.0-rtc", name: "WAND-Vega-Video-1.0-RTC", purpose: "video_generation", supportsImages: true },
  { id: "minimax-speech-2.8-hd", name: "MiniMax-Speech-2.8-HD", purpose: "audio_speech", supportsImages: false }
];

export function tokenHubMediaDirectory(configuredModelIds: readonly string[]): readonly TokenHubMediaModel[] {
  const configured = new Set(configuredModelIds);
  return TOKENHUB_MEDIA_MODELS.filter(model => !configured.has(model.id));
}
