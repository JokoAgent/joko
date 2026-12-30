import { extensionCardShortcutIcon, extensionCardShortcutText, type ExtensionCardShortcutIcon } from "@joko/contracts";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { EXTENSION_CARD_ACTION_ID_RE } from "./protocol.js";

const incompatible = [
  "disabled", "data-joko-prompt", "data-joko-submit", "data-joko-link", "data-joko-session-link",
  "data-joko-model-select", "data-joko-toggle", "data-joko-disclosure", "data-joko-pr-merge-ready",
  "data-joko-pr-open-only", "data-joko-task-archive", "data-joko-copy-link"
];

export function shortcutHint(tag: string, attrs: Record<string, string>) {
  const icon = extensionCardShortcutIcon(attrs["data-joko-task-shortcut"]);
  if (!icon || tag !== "button" || !EXTENSION_CARD_ACTION_ID_RE.test((attrs["data-joko-action"] ?? "").trim())
    || incompatible.some(name => Object.hasOwn(attrs, name))) return;
  return { icon, title: extensionCardShortcutText(attrs["data-joko-task-shortcut-title"]) };
}

type Node = DefaultTreeAdapterTypes.Node;
function buttonText(node: Node): string {
  if ("tagName" in node && ["style", "script", "head"].includes(node.tagName)) return "";
  if ("value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(buttonText).join(" ") : "";
}

export interface TaskShortcut {
  readonly cardId: string;
  readonly actionId: string;
  readonly label: string;
  readonly title?: string;
  readonly icon: ExtensionCardShortcutIcon;
  readonly revision: string;
  readonly pending: boolean;
}

// Project from the persisted, sanitized card only. Scan every declaration
// before choosing one so a later duplicate cannot change the button's meaning.
export function readTaskShortcut(html: string): Pick<TaskShortcut, "actionId" | "label" | "icon" | "title"> | undefined {
  if (!html.includes('data-joko-task-shortcut="')) return;
  const seen = new Set<string>(), repeated = new Set<string>();
  const entries = [];
  const nodes: Node[] = [parseFragment(html)];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ("childNodes" in node) for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]!);
    if (!("tagName" in node)) continue;
    const attrs = Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));
    if (["data-joko-form", "data-joko-mail", "data-joko-host-authorization", "data-joko-pr-open-only",
      "data-joko-superseded-by"].some(name => Object.hasOwn(attrs, name))) return;
    const actionId = attrs["data-joko-action"];
    if (!actionId) continue;
    if (seen.has(actionId)) repeated.add(actionId);
    seen.add(actionId);
    const hint = shortcutHint(node.tagName, attrs);
    if (!hint) continue;
    const label = extensionCardShortcutText(attrs["aria-label"]) ?? extensionCardShortcutText(buttonText(node))
      ?? extensionCardShortcutText(actionId)!;
    entries.push({ actionId, icon: hint.icon, ...(hint.title && { title: hint.title }),
      label: hint.title && hint.title !== label ? label + " · " + hint.title : label });
  }
  return entries.find(entry => !repeated.has(entry.actionId));
}
