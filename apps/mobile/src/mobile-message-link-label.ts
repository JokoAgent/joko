import { richAnswerText } from "@joko/contracts";
import { mobileMarkdownTableToTsv, parseMobileMarkdown } from "./mobile-markdown";
import type { TimelineRow } from "./timeline";

function labelText(row: TimelineRow): string {
  const body = row.messageLinkBody ?? row.copySource?.body ?? row.sourceText ?? row.text;
  const text = row.kind === "assistant" ? richAnswerText(body) : body;
  if (!text.trim()) {
    const names = row.copySource?.attachmentNames ?? [...row.images ?? [], ...row.artifacts ?? []].map(item => item.title);
    return names.filter(Boolean).join(" · ");
  }
  // Finish the current line so that the end of a long image or link is parsed with its label.
  const newline = text.indexOf("\n", 2_000);
  return parseMobileMarkdown(newline < 0 ? text : text.slice(0, newline)).map(block => {
    if (block.type === "table") return mobileMarkdownTableToTsv(block);
    if ("inlines" in block) return block.inlines.map(inline => inline.type === "image" ? inline.alt : inline.text).join("");
    return block.text;
  }).join(" ");
}

const continuation = /^[\p{M}\u200D\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]$/u;
const flagLetter = /^[\u{1F1E6}-\u{1F1FF}]$/u;

/** Count display characters, including emoji sequences, on Hermes. */
export function mobileMessageLinkLabel(row: TimelineRow): string {
  const compact = labelText(row)
    .replace(/!\[([^\]\n]*)\]\([^)\n]*\)/gu, "$1")
    .replace(/<img\b[^>\n]*>?|\bjoko-media:\/\/\S*|!\[/giu, "")
    .replace(/\s+/gu, " ").trim();
  let count = 0, end = 0, offset = 0;
  let joined = false, firstFlagLetter = false;
  for (const point of compact) {
    const regional = flagLetter.test(point);
    if (!joined && !continuation.test(point) && !(regional && firstFlagLetter)) {
      if (++count === 24) end = offset;
      if (count > 24) return compact.slice(0, end).trimEnd() + "…";
    }
    joined = point === "\u200D";
    firstFlagLetter = regional && !firstFlagLetter;
    offset += point.length;
  }
  return compact;
}
