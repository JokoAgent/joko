import { useMemo } from "react";
import type { MobileMarkdownColors } from "./mobile-markdown-rich-html";

// A new theme object alone must not replace the live page or reset the reader's zoom.
export function useMobileRichDocumentColors({
  background, surface, ink, muted, accent, border, negative, dark
}: MobileMarkdownColors): MobileMarkdownColors {
  return useMemo(() => ({
    background, surface, ink, muted, accent, border, negative, ...(dark === undefined ? {} : { dark })
  }), [background, surface, ink, muted, accent, border, negative, dark]);
}
