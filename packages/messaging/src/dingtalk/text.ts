export const DINGTALK_TEXT_LIMIT = 3_500;

export function dingTalkMarkdownTitle(text: string): string {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/u.test(trimmed)) continue;
    const title = trimmed.replace(/^(?:#{1,6}|>|[-+*]|\d+\.)\s+/u, "")
      .replace(/!?\[([^\[\]]*)\]\([^)]+\)/gu, "$1")
      .replace(/^(\*\*|__|`)(.+)\1$/u, "$2").trim();
    if (!title || /^[-*_#\s]+$/u.test(title)) continue;
    const characters = Array.from(title);
    return characters.length > 64 ? `${characters.slice(0, 63).join("")}…` : title;
  }
  return "Joko";
}

export function hasDingTalkMarkdown(text: string): boolean {
  if (/!\[|<(?:[\w-]+:)?(?:img|image)\b/iu.test(text)) return false;
  return (
    /^[ \t]{0,3}(?:#{1,6}|>|[-+*]|\d+\.)[ \t]+\S/mu.test(text) ||
    /^[ \t]{0,3}(?:`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?\r?\n[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?:\r?\n|$)/mu.test(text) ||
    /(\*\*|__)(?=\S).+?\1/u.test(text) ||
    /(?:^|\s)(?:\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_)/u.test(text) ||
    /(?<![!\\])\[[^[\]\r\n]{1,512}\]\(https?:\/\/[^\s)]{1,2048}\)/u.test(text)
  );
}

// Only a completed Markdown answer with one unambiguous trailing code block
// can be re-framed. Other sends retain their original text boundaries.
export function splitDingTalkCompletedText(source: string): readonly string[] {
  const text = source.trim();
  if (text.length <= DINGTALK_TEXT_LIMIT || /!\[|<\S/u.test(text)) return splitDingTalkText(text);
  const match = /^(?:`{3}|~{3})[\w.+#-]{0,64}\r?\n/mu.exec(text);
  if (!match) return splitDingTalkText(text);

  const opener = match[0];
  const closer = (opener.endsWith("\r\n") ? "\r\n" : "\n") + opener.slice(0, 3);
  const prefix = text.slice(0, match.index);
  const code = text.slice(match.index + opener.length, -closer.length);
  const capacity = DINGTALK_TEXT_LIMIT - opener.length - closer.length;
  if (capacity - prefix.length < 2 || !text.endsWith(closer) || !code ||
      /`{3}|~{3}/u.test(prefix) || /`{3}|~{3}/u.test(code) || !hasDingTalkMarkdown(prefix)) {
    return splitDingTalkText(text);
  }

  const parts: string[] = [];
  const maxParts = Math.ceil(text.length / DINGTALK_TEXT_LIMIT) * 2;
  for (let start = 0; start < code.length;) {
    if (parts.length >= maxParts) return splitDingTalkText(text);
    const heading = start === 0 ? prefix : "";
    let end = Math.min(start + capacity - heading.length, code.length);
    if (end < code.length && (
      (isHighSurrogate(code.charCodeAt(end - 1)) && isLowSurrogate(code.charCodeAt(end))) ||
      (code[end - 1] === "\r" && code[end] === "\n")
    )) end -= 1;
    parts.push(heading + opener + code.slice(start, end) + closer);
    start = end;
  }
  return parts;
}

export function splitDingTalkText(source: string): readonly string[] {
  const normalized = source.trim() || "(Empty response)";
  const parts: string[] = [];
  let remaining = normalized;
  while (remaining.length > DINGTALK_TEXT_LIMIT) {
    let splitAt = remaining.lastIndexOf("\n", DINGTALK_TEXT_LIMIT);
    if (splitAt < Math.floor(DINGTALK_TEXT_LIMIT / 2)) splitAt = DINGTALK_TEXT_LIMIT;
    if (splitAt > 0 && isHighSurrogate(remaining.charCodeAt(splitAt - 1)) && isLowSurrogate(remaining.charCodeAt(splitAt))) {
      splitAt -= 1;
    }
    parts.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/u, "");
  }
  if (remaining.length > 0) parts.push(remaining);
  return parts;
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}
