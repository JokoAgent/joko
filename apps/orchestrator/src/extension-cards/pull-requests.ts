import { parseCodeHostPullRequestReference } from "@joko/code-host";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";

const slots: Readonly<Record<string, readonly string[]>> = {
  "data-joko-pr-status": ["div"],
  "data-joko-pr-open-only": ["div", "span", "button"],
  "data-joko-pr-merge-ready": ["button"],
  "data-joko-task-archive": ["button"]
};

/** Project only declared review identities, never card text, links or actions. */
export function cardPullRequestUrl(tag: string, field: string, raw: string): string | undefined {
  if (!Object.hasOwn(slots, field) || !slots[field]!.includes(tag)) return undefined;
  const value = raw.trim();
  const short = /^([a-z0-9._-]{1,100})\/([a-z0-9._-]{1,100})#([1-9]\d{0,8})$/iu.exec(value);
  if (short) return parseCodeHostPullRequestReference("https://github.com/" + short[1] + "/" + short[2] + "/pull/" + short[3])?.webUrl;
  if (!value.includes("/-/merge_requests/")) return undefined;
  const reference = parseCodeHostPullRequestReference(value);
  return reference?.webUrl === value ? reference.webUrl : undefined;
}

export function cardPullRequestUrls(html: string): readonly string[] {
  if (!html.includes(" data-joko-pr-") && !html.includes(" data-joko-task-archive=")) return [];
  const result = new Set<string>();
  const pending: DefaultTreeAdapterTypes.Node[] = [parseFragment(html)];
  while (pending.length && result.size < 16) {
    const node = pending.pop()!;
    if ("tagName" in node) {
      for (const attr of node.attrs) {
        const url = cardPullRequestUrl(node.tagName, attr.name, attr.value);
        if (url && result.size < 16) result.add(url);
      }
    }
    if ("childNodes" in node) for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
  }
  return [...result];
}
