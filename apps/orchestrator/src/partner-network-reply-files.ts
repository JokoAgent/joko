import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { redactSecrets } from "@joko/core";
import type { ArtifactStore } from "./artifact-store.js";
import { isShareCredentialPath, textSpellsOutSecret } from "./hosted-agent-credentials.js";
import { workspaceMediaTypeForPath } from "./workspace-file-media.js";

const markdown = unified().use(remarkParse);
type Node = ReturnType<typeof markdown.parse>["children"][number];
const sourceCode = /\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kts?|swift|c(?:pp|c|xx|s)?|[hm](?:pp|m)?|rb|php|scala|lua|dart|vue|svelte|astro|css|scss|sass|less|sh|bash|zsh|fish|ps1|bat|cmd|sql|proto|graphql|gql|prisma|tf|hcl|gradle|cmake|exs?|erl|hrl|zig|nim|ml|mli|hs|clj|cljs|fs|pl|pm)$/iu;
const lineNumber = /(?:#L?\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?)$/iu;
const explicit = /^(?:sandbox|xdt-file):/iu;
const local = /^(?:file|xdt-file|sandbox):|^[a-z]:[\\/]/iu;
const scheme = /^[a-z][\w+.-]*:/iu;

function localLink(url: string) {
  const target = url.replace(lineNumber, "");
  return local.test(url) || !scheme.test(target) && !/^[#?]/u.test(target) && (/[\\/]/u.test(target) || /\.[a-z0-9]{1,12}$/iu.test(target));
}

/** Parse rendered links only. Examples in code and ordinary web URLs never
 * request file access. Strip local targets even when export is unavailable. */
export function networkReplyLinks(text: string) {
  const links: string[] = [], edits: { start: number; end: number; value: string; url?: string }[] = [];
  const labels: { start: number; end: number; url: string }[] = [];
  if (!text.includes("]")) return { text, links, labels };
  const nodes: Node[] = [], pending = [...markdown.parse(text).children].reverse() as Node[];
  while (pending.length) {
    const node = pending.pop()!;
    nodes.push(node);
    if ("children" in node) for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
  const definitions = new Map<string, string>();
  for (const node of nodes) if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  for (const node of nodes) {
    if (node.type !== "definition" && node.type !== "link" && node.type !== "image" && node.type !== "linkReference" && node.type !== "imageReference") continue;
    const url = "url" in node ? node.url : definitions.get(node.identifier);
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (!url || !localLink(url) || start === undefined || end === undefined) continue;
    const image = node.type === "image" || node.type === "imageReference";
    let value = "";
    if (node.type !== "definition") {
      value = image ? node.alt ?? "" : text.slice(node.children[0]?.position?.start.offset ?? end, node.children.at(-1)?.position?.end.offset ?? end);
      if (explicit.test(url) || !lineNumber.test(url) && !sourceCode.test(url.split(/[?#]/u, 1)[0]!)) {
        if (!image || /\.(?:png|webp|gif|jpe?g)$/iu.test(url)) links.push(url);
      }
    }
    edits.push({ start, end, value, url: image || !value.trim() || /[\r\n\[\]\\]/u.test(value) ? undefined : url });
  }
  let cursor = 0, stripped = "";
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    stripped += text.slice(cursor, edit.start) + edit.value;
    if (edit.url && labels.length < 100) labels.push({ url: edit.url, start: stripped.length - edit.value.length, end: stripped.length });
    cursor = edit.end;
  }
  return { text: stripped + text.slice(cursor), links: [...new Set(links)], labels };
}

function unavailable() { return new Error("input-unavailable"); }
export function networkReplyFileName(root: string, url: string): string {
  let name = url.replace(lineNumber, "");
  if (/%(?:2f|5c)/iu.test(name)) throw unavailable();
  if (/^(?:xdt-file|file):/iu.test(name)) {
    const parsed = new URL(name);
    if (parsed.username || parsed.password || parsed.port || parsed.hash) throw unavailable();
    if (parsed.protocol === "xdt-file:" && parsed.searchParams.has("path")) {
      if (!["", "open", "local"].includes(parsed.hostname) || [...parsed.searchParams.keys()].some(key => key !== "path")) throw unavailable();
      name = parsed.searchParams.get("path")!;
      if (!isAbsolute(name)) throw unavailable();
    } else {
      if (parsed.hostname || parsed.search) throw unavailable();
      name = fileURLToPath(name.replace(/^xdt-file:/iu, "file:"));
    }
  } else {
    name = decodeURIComponent(name.replace(/^sandbox:\/*(?=[a-z]:[\\/]|\/)/iu, ""));
  }
  if (/^[\\/]{2}|[\x00-\x1f?#]/u.test(name) || process.platform !== "win32" && name.includes("\\")
    || name.replace(/^[a-z]:[\\/]/iu, "").includes(":") || process.platform !== "win32" && /^[a-z]:/iu.test(name)) throw unavailable();
  const path = relative(root, resolve(root, name));
  if (!path || isAbsolute(path) || path.split(sep).some(part => part.startsWith(".") || /[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part))) throw unavailable();
  return path;
}

export const networkReplyBytes = 100 * 1024 * 1024;
export class NetworkReplyFileSizeError extends Error {
  constructor(readonly reason: "empty" | "oversized") { super("input-unavailable"); }
}
export function replyContainsSecret(content: Uint8Array) {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(content); } catch { return false; }
  return redactSecrets(text) !== text || textSpellsOutSecret(text);
}

export async function ingestNetworkReplyFile(root: string, name: string, artifacts: ArtifactStore, budget: number,
  signal: AbortSignal, assertCurrent: () => void,
  staging?: { readonly expiresAt: number; readonly expected: BigIntStats }) {
  const check = () => { signal.throwIfAborted(); assertCurrent(); };
  check();
  if (isAbsolute(name)) throw unavailable();
  const path = resolve(root, name), rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw unavailable();
  if (isShareCredentialPath(path) || rel.split(sep).some(part => part.startsWith("."))) return;
  if (await realpath(root) !== root || await realpath(path) !== path) throw unavailable();
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw unavailable();
  if (!info.size) throw new NetworkReplyFileSizeError("empty");
  if (info.size > BigInt(Math.min(artifacts.maximumBlobBytes, networkReplyBytes))) throw new NetworkReplyFileSizeError("oversized");
  if (info.size > BigInt(budget)) throw unavailable();
  const expected = staging?.expected;
  if (expected && (expected.dev !== info.dev || expected.ino !== info.ino || expected.size !== info.size ||
    expected.mtimeNs !== info.mtimeNs || expected.ctimeNs !== info.ctimeNs)) throw unavailable();
  check();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const recheck = async () => {
      check();
      const current = await handle.stat({ bigint: true }), entry = await lstat(path, { bigint: true });
      if ([current, entry].some(item => !item.isFile() || item.dev !== info.dev || item.ino !== info.ino || item.nlink !== 1n
        || item.size !== info.size || item.mtimeNs !== info.mtimeNs || item.ctimeNs !== info.ctimeNs) || await realpath(path) !== path) throw unavailable();
      check();
    };
    await recheck();
    const content = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, Math.min(256 * 1024, content.length - offset), offset);
      check(); if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    await recheck();
    if (replyContainsSecret(content)) return;
    const digest = createHash("sha256").update(content).digest("hex");
    const artifact = await artifacts.ingestFileHandle(handle, { expectedSize: content.length, fileName: basename(name),
      ...(staging ? { expiresAt: staging.expiresAt } : {}),
      mimeType: workspaceMediaTypeForPath(name), signal, beforeFinalize: async snapshot => {
        if (snapshot.sha256 !== digest) throw unavailable();
        await recheck();
      } });
    check();
    return { artifact, name: basename(name) };
  } finally { await handle.close(); }
}
