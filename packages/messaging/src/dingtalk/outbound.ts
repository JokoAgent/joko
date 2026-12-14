export const DINGTALK_MAX_OUTBOUND_IMAGES = 4;

export interface DingTalkRemoteMarkdownImage {
  readonly alt: string;
  readonly url: string;
}

const REMOTE_MARKDOWN_IMAGE = /!\[([^\]\r\n]{0,512})\]\((https:\/\/[^)\s]{1,2048})\)/gu;

export function isSafePublicDingTalkImageUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && !url.username && !url.password && url.hostname.length > 0;
}

export function collectDingTalkRemoteMarkdownImages(
  text: string,
  limit = DINGTALK_MAX_OUTBOUND_IMAGES
): readonly DingTalkRemoteMarkdownImage[] {
  const max = Math.max(0, Math.min(limit, DINGTALK_MAX_OUTBOUND_IMAGES));
  if (max === 0 || !text.includes("![")) return [];
  const images = new Map<string, DingTalkRemoteMarkdownImage>();
  for (const match of text.matchAll(REMOTE_MARKDOWN_IMAGE)) {
    const url = match[2]!;
    if (!isSafePublicDingTalkImageUrl(url) || images.has(url)) continue;
    images.set(url, { alt: match[1]!.trim(), url });
    if (images.size >= max) break;
  }
  return Array.from(images.values());
}

export function replaceUploadedDingTalkRemoteImages(
  text: string,
  uploadedUrls: ReadonlySet<string>,
  fallbackAlt = "Image"
): string {
  if (uploadedUrls.size === 0 || !text.includes("![")) return text;
  const fallback = fallbackAlt.trim() || "Image";
  return text.replace(REMOTE_MARKDOWN_IMAGE, (raw, alt: string, url: string) =>
    uploadedUrls.has(url) ? alt.trim() || fallback : raw
  );
}
