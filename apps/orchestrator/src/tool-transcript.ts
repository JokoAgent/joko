export function stripTranscriptNul(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

/** Elide media before a display limit can split a structured tool payload. */
export function toolTranscript(value: unknown, mode: "input" | "result" | "acp-output"): string {
  const omitImages = (text: string) => stripTranscriptNul(text).replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/giu, "[image omitted]");
  const original = typeof value === "string" && mode !== "input" ? stripTranscriptNul(value) : undefined;
  if (original !== undefined) {
    if (!/^\s*[{\[]/u.test(original)) return omitImages(original);
    try { value = JSON.parse(original); } catch { return omitImages(original); }
  }
  let changed = false;
  try {
    const text = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string") {
        const sanitized = omitImages(item);
        if (item !== sanitized) changed = true;
        return sanitized;
      }
      if (item && typeof item === "object") {
        const block = item as Record<string, unknown>;
        if (block.type === "image" || block.type === "input_image" || block.type === "image_url"
          || (typeof block.mimeType === "string" && block.mimeType.startsWith("image/"))) {
          changed = true;
          return "[image omitted]";
        }
        if (mode === "acp-output" && block.type === "audio" && typeof block.data === "string"
          && typeof block.mimeType === "string" && block.mimeType.startsWith("audio/")) {
          changed = true;
          return { ...block, data: "[audio omitted]" };
        }
      }
      return item;
    });
    return original !== undefined && !changed ? original : text ?? "";
  } catch { return "(result could not be summarized)"; }
}
