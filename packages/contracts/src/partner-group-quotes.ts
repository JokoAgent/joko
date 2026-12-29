/** Portable group excerpts ride in v1 message text. They never imply a reply recipient. */
export interface GroupQuote {
  readonly author: string;
  readonly text: string;
}

export const groupSelectionLimit = 4000;
const separator = ": \uFEFF";

export function clipGroupSelection(selection: string): string {
  const text = selection.replace(/\r\n?/gu, "\n").replace(/^\n+|\n+$/gu, "");
  if (text.length <= groupSelectionLimit) return text;
  const last = text.charCodeAt(groupSelectionLimit - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? groupSelectionLimit - 1 : groupSelectionLimit;
  return text.slice(0, end) + "…";
}

export function formatGroupQuotes(quotes: readonly GroupQuote[], body: string): string {
  if (!quotes.length) return body;
  const blocks = quotes.map(({ author, text }) => {
    const header = author.replace(/\s+/gu, " ").trim() + separator;
    // The guard also protects older authorities which re-scan unstructured text for broadcasts.
    return (header + clipGroupSelection(text)).replace(/@\uFEFF?/gu, "@\uFEFF")
      .split("\n").map(line => line ? "> " + line : ">").join("\n");
  });
  const reply = body.trim();
  if (reply) blocks.push(reply);
  return blocks.join("\n\n");
}

function readable(text: string): string {
  return text.replaceAll("@\uFEFF", "@");
}

/** Decode only leading, explicitly marked excerpts. Plain Markdown block quotes stay in the body. */
export function parseGroupQuotes(text: string): { quotes: GroupQuote[]; body: string } {
  const quotes: GroupQuote[] = [];
  if (!text.startsWith("> ") || !text.includes(separator)) return { quotes, body: text };
  const lines = text.split("\n");
  let i = 0;
  while (lines[i]?.startsWith("> ")) {
    const first = lines[i]!;
    const split = first.indexOf(separator, 2);
    if (split < 0 || first.includes("\r")) break;
    const excerpt = [first.slice(split + separator.length)];
    i++;
    while (lines[i]?.startsWith(">")) excerpt.push(lines[i++]!.replace(/^> ?/u, ""));
    quotes.push({ author: readable(first.slice(2, split)), text: readable(excerpt.join("\n")) });
    while (lines[i] === "") i++;
  }
  return { quotes, body: quotes.length ? lines.slice(i).join("\n") : text };
}

export function groupOwnWords(text: string): string {
  const { quotes, body } = parseGroupQuotes(text);
  return body.trim() || !quotes.length ? body : quotes.map(quote => quote.author + ": " + quote.text).join("\n");
}

/** Only human authors encode selections. Keep the attribution and body in the clipboard. */
export function groupMessageCopyText(text: string, human: boolean): string {
  if (!human) return text;
  const { quotes, body } = parseGroupQuotes(text);
  if (!quotes.length) return text;
  return [...quotes.map(quote => quote.author + ": " + quote.text), body].filter(Boolean).join("\n\n");
}

export function groupQuoteCopy(locale: string) {
  return locale === "zh-CN"
    ? { add: "引用选段", remove: "移除引文", me: "我", limit: "引文和正文合计不能超过 8000 个字符",
        copy: "复制消息", copied: "已复制", copyFailed: "无法复制消息" }
    : { add: "Quote selection", remove: "Remove quote", me: "Me", limit: "Quotes and message must fit within 8,000 characters",
        copy: "Copy message", copied: "Copied", copyFailed: "Could not copy message" };
}
