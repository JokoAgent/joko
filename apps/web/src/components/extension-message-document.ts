import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ExtensionMessageBlockSchema, ExtensionMessageInputSchema, splitRichAnswer } from "@joko/contracts";
import remarkParse from "remark-parse";
import { unified, type Plugin } from "unified";
import { sha256Hex } from "../web-crypto.js";
import { TIMELINE_REMARK_PLUGINS } from "./timeline-markdown.js";
import { normalizeTimelineMathDelimiters } from "./timeline-markdown-math.js";

interface Markdown {
  type: string;
  children?: Markdown[];
  value?: string;
  alt?: string | null;
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}
type Cell = { table: number; row: number; column: number };
type Body = { id: string; kind: string; node: Markdown; cell?: Cell };
const parser = unified().use(remarkParse).use(TIMELINE_REMARK_PLUGINS);
const protectedTypes = new Map([["link", "link"], ["linkReference", "link"], ["image", "image"],
  ["imageReference", "image"], ["inlineCode", "code"], ["inlineMath", "math"]]);

/** Use a single block order for both the click snapshot and slot placement.
 * Rich UI instructions, destinations and hidden Markdown definitions stay local. */
function visitMessage(root: Markdown, part: number, render: (body: Body) => Markdown[]) {
  let index = 0, table = 0;
  const block = (node: Markdown, kind = node.type, cell?: Cell) =>
    render({ node, kind, id: part + "." + index++, cell });
  const visit = (node: Markdown, context: string): Markdown[] => {
    switch (node.type) {
      case "paragraph": return block(node, context);
      case "code": case "math": case "heading": return block(node);
      case "table":
        node.children?.forEach((line, row) => line.children?.forEach((cell, column) => {
          block(cell, "tableCell", { table, row, column });
        }));
        table++;
        break;
      case "root": case "list": case "listItem": case "blockquote":
        if (node.children) node.children = node.children.flatMap(child =>
          visit(child, node.type === "listItem" ? "listItem" : node.type === "blockquote" ? "quote" : context));
        break;
    }
    return [node];
  };
  visit(root, "paragraph");
}

function visibleText(node: Markdown): string {
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break") return "\n";
  if (node.type === "text" || node.type === "inlineCode" || node.type === "inlineMath") return node.value ?? "";
  return node.children?.map(visibleText).join("") ?? "";
}

export async function collectExtensionMessage(eventId: string, clientId: string, source: string, displayed: string) {
  const target = { eventId, clientId, sourceSha256: await sha256Hex(new TextEncoder().encode(source).buffer) };
  let size = 0, count = 0;
  const input: MessageInitShape<typeof ExtensionMessageBlockSchema>[] = [];
  for (const part of splitRichAnswer(displayed)) {
    if (part.kind !== "markdown") continue;
    const tree = parser.runSync(parser.parse(normalizeTimelineMathDelimiters(part.source)));
    visitMessage(tree, part.key, ({ id, kind, node, cell }) => {
      const spans: { kind: string; start: number; end: number }[] = [];
      let text = node.value ?? "";
      const collect = (child: Markdown) => {
        const protectedKind = protectedTypes.get(child.type);
        if (!protectedKind && child.children) return child.children.forEach(collect);
        const start = text.length;
        text += visibleText(child);
        if (protectedKind) spans.push({ kind: protectedKind, start, end: text.length });
      };
      node.children?.forEach(collect);
      if (input.length >= 8192 || (count += spans.length) > 32768 || (size += text.length) > 1024 * 1024)
        throw new Error("The displayed reply exceeds the plugin limit.");
      input.push({ id, kind, text, spans, ...cell });
      return [node];
    });
  }
  return create(ExtensionMessageInputSchema, { target, blocks: input });
}

export type MessageLayout = ReadonlyMap<string, ReadonlySet<string | number>>;
function slot(id: string, position: string | number): Markdown {
  return { type: "emphasis", children: [], data: { hName: "span", hProperties: { "data-joko-message": id + "/" + position } } };
}

function insertOffsets(id: string, node: Markdown, sorted: number[]) {
  let absolute = 0, cursor = 0;
  const place = (child: Markdown): Markdown[] => {
    if (!protectedTypes.has(child.type) && child.children) {
      child.children = child.children.flatMap(place);
      return [child];
    }
    const text = visibleText(child);
    const start = absolute;
    absolute += text.length;
    const parts: Markdown[] = [];
    let prior = 0;
    while (cursor < sorted.length && sorted[cursor]! <= absolute) {
      const offset = sorted[cursor++]!;
      const end = offset - start;
      if (end > 0 && end < text.length && (child.type !== "text" || /[\uD800-\uDBFF]/u.test(text.charAt(end - 1)))) continue;
      if (end > prior) parts.push(child.type === "text" ? { type: "text", value: text.slice(prior, end) } : child);
      parts.push(slot(id, offset));
      prior = end;
    }
    if (!prior) parts.push(child);
    else if (prior < text.length) parts.push({ type: "text", value: text.slice(prior) });
    return parts;
  };
  if (node.children?.length) node.children = node.children.flatMap(place);
  else if (sorted[0] === 0) node.children = [slot(id, 0)];
}

export const remarkExtensionMessages: Plugin<[number, MessageLayout]> = (part, layout) => root => {
  visitMessage(root, part, ({ node, id, cell }) => {
    const positions = layout.get(id);
    if (!positions?.size) return [node];
    const before = positions.has("before") ? [slot(id, "before")] : [];
    const after = positions.has("after") ? [slot(id, "after")] : [];
    if (!node.children) return [...before, positions.has("replace") ? slot(id, "replace") : node, ...after];
    if (cell) {
      node.data ??= {};
      node.data.hProperties = { ...node.data.hProperties, "data-joko-original": visibleText(node) };
    }
    if (positions.has("replace")) node.children = [slot(id, "replace")];
    else insertOffsets(id, node, [...positions].filter(position => typeof position === "number").sort((a, b) => a - b));
    node.children = [...before, ...node.children, ...after];
    return [node];
  });
};
